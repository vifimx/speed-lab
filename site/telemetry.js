"use strict";

const serverMonitor = (() => {
  const archiveKey = "speedlab-monitor-history-v1";
  const metrics = {
    client: ["浏览器有效吞吐", "Mbps"], tx: ["网卡发送", "Mbps"], rx: ["网卡接收", "Mbps"],
    cpu: ["CPU 忙碌（含软中断，扣除被宿主机占用的时间）", "%"], irq: ["软中断 CPU", "%"],
    steal: ["宿主机占用 CPU", "%"], mem: ["可用内存", "MiB"], retrans: ["整机 TCP 重传", "段/s"],
    nicDrops: ["网卡收发丢弃", "包/s"], backlog: ["内核接收积压丢弃", "包/s"],
    udpRx: ["整机 UDP 接收缓冲错误", "次/s"], udpTx: ["整机 UDP 发送缓冲错误", "次/s"],
    queue: ["出口队列积压", "KiB"], queueDrops: ["出口队列丢弃", "包/s"], timeouts: ["整机 TCP 超时", "次/s"],
    flowRetrans: ["测速 TCP 重传字节占比", "%"], rtt: ["测速 TCP 平滑 RTT（最大发送连接）", "ms"],
    cwnd: ["该连接拥塞窗口", "包"], rwnd: ["该连接对端接收窗口", "KiB"],
    rwndLimit: ["测速 TCP 受接收窗口限制时间", "%"], sndLimit: ["测速 TCP 受发送缓冲限制时间", "%"]
  };
  const snapshotFields = new Set(["rtt", "cwnd", "rwnd"]);
  const intervalFields = new Set(["flowRetrans", "rwndLimit", "sndLimit"]);
  let latest, shown, history = [];
  const fmt = x => Number.isFinite(x) ? x.toFixed(1) : "—";
  function interval(a,b,key) {
    return Number.isFinite(a?.[key]) && Number.isFinite(b?.[key]) && b[key]>=a[key] ? b[key]-a[key] : null;
  }
  const scaled = (n,d,f=1) => n===null || !(d>0) ? null : n/d*f;
  function point(previous, raw, t, phase, r, previousSocketId) {
    const dt=interval(previous,raw,"clock"), ticks=interval(previous,raw,"cpu_total");
    const idle=interval(previous,raw,"cpu_idle"), steal=interval(previous,raw,"steal");
    const rxDrop=interval(previous,raw,"rx_drop"), txDrop=interval(previous,raw,"tx_drop");
    const p={t,phase,mem:raw.mem_mib,memTotal:raw.mem_total_mib,
      cpu:scaled(idle===null || steal===null ? null : ticks-idle-steal,ticks,100),
      irq:scaled(interval(previous,raw,"softirq"),ticks,100),steal:scaled(steal,ticks,100),
      tx:scaled(interval(previous,raw,"tx"),dt,8e-6),rx:scaled(interval(previous,raw,"rx"),dt,8e-6),
      retrans:scaled(interval(previous,raw,"retrans_segs"),dt),
      udpRx:scaled(interval(previous,raw,"RcvbufErrors"),dt),udpTx:scaled(interval(previous,raw,"SndbufErrors"),dt),
      queue:Number.isFinite(raw.queue_bytes)?raw.queue_bytes/1024:null,
      queueDrops:scaled(interval(previous,raw,"queue_drops"),dt),timeouts:scaled(interval(previous,raw,"timeouts"),dt),
      nicDrops:scaled(rxDrop===null || txDrop===null ? null : rxDrop+txDrop,dt),
      backlog:scaled(interval(previous,raw,"backlog_drops"),dt),socketCount:raw.sockets.length,
      client:null,flowRetrans:null,rtt:null,cwnd:null,rwnd:null,rwndLimit:null,sndLimit:null,
      tcpSocketId:null,tcpSentDelta:null,quic:r.negotiated==="h3"};
    const near=r.speeds.filter(s=>s.phase===phase && Math.abs(t-s.t)<1600).sort((a,b)=>Math.abs(t-a.t)-Math.abs(t-b.t))[0];
    if(near) p.client=near.mbps;
    if(p.quic) return p;
    let sent=0,retrans=0,busy=0,recvLimited=0,sendLimited=0,largest=0;
    let representative;
    for(const s of raw.sockets) {
      const old=previous?.sockets.find(item=>item.id===s.id);
      if(!old) continue;
      const bytes=interval(old,s,"bytes_sent");
      if(!(bytes>0)) continue;
      sent+=bytes;
      // ss omits zero-valued optional counters.
      retrans+=Math.max(0,(s.bytes_retrans||0)-(old.bytes_retrans||0));
      busy+=interval(old,s,"busy") || 0;
      recvLimited+=Math.max(0,(s.rwnd_limited||0)-(old.rwnd_limited||0));
      sendLimited+=Math.max(0,(s.sndbuf_limited||0)-(old.sndbuf_limited||0));
      if(bytes>largest) {
        largest=bytes;
        representative=s;
      }
    }
    // A first or idle sample still contains real socket gauges. Reuse the
    // same representative during a stall when that socket is still present.
    representative ??= raw.sockets.find(s=>s.id===previousSocketId);
    representative ??= raw.sockets.reduce((best,s)=>
      !best || (s.bytes_sent??0)>(best.bytes_sent??0) ? s : best, null);
    if(representative) {
      const old=previous?.sockets.find(s=>s.id===representative.id);
      p.tcpSocketId=representative.id;
      p.tcpSentDelta=interval(old,representative,"bytes_sent");
      p.rtt=representative.rtt??null;
      p.cwnd=representative.cwnd??null;
      p.rwnd=Number.isFinite(representative.snd_wnd)?representative.snd_wnd/1024:null;
    }
    p.tcpRetransObserved=sent>0?retrans:null;
    p.flowRetrans=scaled(retrans,sent,100);p.rwndLimit=scaled(recvLimited,busy,100);p.sndLimit=scaled(sendLimited,busy,100);
    return p;
  }
  async function config(signal) {
    const options={cache:"no-store",signal:AbortSignal.any([signal,AbortSignal.timeout(6000)])};
    async function read(view){
      const res=await fetch("/settings-api/skyline?view="+view,options);
      if(!res.ok)throw Error("读取配置失败");
      return res.json();
    }
    const [main,policy]=await Promise.all([read("monitor"),read("multicopy").catch(()=>null)]);
    const {kernel,hook,time}=main, live={...main.live};
    if(policy){
      for(const [k,v] of Object.entries(policy.live))if(k!=="schedules")live["fullstream."+k]=v;
      live["fullstream.schedules"]=JSON.stringify(policy.live.schedules);
      live["线路规则适用于当前策略"]=policy.routes_current??null;
    }
    return {revision:main.revision,policyRevision:policy?.revision,routeGeneration:policy?.routes_generation,
      live,kernel,hook,time,copyId:policy?.copy_counter_id,copyBytes:policy?.copy_bytes_total,txBytes:policy?.interface_tx_bytes};
  }
  async function collect(r, signal, token) {
    const m=r.server.monitor;
    let previous=null, previousPhase=null;
    let fallback=false;
    while(!signal.aborted) {
      const ws=fallback?null:new MeasurementSocket("latency");
      try {
        if(ws) await ws.opened(AbortSignal.any([signal,AbortSignal.timeout(4500)]));
        while(!signal.aborted) {
          const start=performance.now(), phase=r.phase;
          const deadline=AbortSignal.any([signal,AbortSignal.timeout(6500)]);
          let raw;
          if(ws) {
            ws.send("sample:"+(token()||""));
            raw=JSON.parse(await ws.read(deadline));
          } else {
            raw=await (await request("status?view=monitor",{signal:deadline,headers:{"X-Speed-Run":token()||""}})).json();
          }
          const now=performance.now(), t=(now+start)/2-r.start;
          const p=point(previous,raw,t,phase,r,m.samples.at(-1)?.tcpSocketId);
          p.transport=ws?"WebSocket":"HTTP";
          p.spanMs=previous ? (raw.clock-previous.clock)*1000 : null;
          p.clean=previousPhase===phase && phase===r.phase && now-start<2000 && p.spanMs>0 && p.spanMs<5000;
          p.socketError=Boolean(raw.socket_error);
          m.samples.push(p);
          previous=raw;previousPhase=phase;
          if(shown===m) display(m);
          await wait(Math.max(1100,2000-(now-start)),signal);
        }
      } catch(e) {
        if(!signal.aborted) {m.interruptions++;fallback=true;previous=null;previousPhase=null;await wait(1500,signal).catch(()=>{});}
      } finally {ws?.close();}
    }
  }
  function diagnose(r,m) {
    const down=m.samples.filter(p=>p.phase==="down"&&p.clean);
    const rules=[];
    const add=(text,key)=>rules.push({text,key});
    if(r.error) add("本轮提前结束（"+r.error+"），以下只依据已完成的采样。");
    if(m.changed) {add("测试前后配置版本不同，请在固定一组参数后复测。");return rules;}
    if(!m.config) add("本轮未读到起始配置，无法给出基于当前值的目标值。");
    if(m.policyUnchecked) add("本轮有一次未读到发包策略或线路规则，只核对了两次都能读取的配置。");
    if(!m.endRevision) add("未能核对结束时配置，复测时请确认参数一致。");
    if(m.interruptions) add("监控连接中断过 "+m.interruptions+" 次，缺口不参与判断。");
    if(m.samples.some(p=>p.transport==="HTTP")) add("本轮监控使用过备用 HTTP 请求，HTTP/1.1 满并发时采样可能排队。");
    if(r.settings.mode==="stability") {add("本轮只测空载，记录可用于对照下载时的 CPU、内存及延迟。分析发包增益与缓冲区需要下载流量。");return rules;}
    if(down.length<3) {add("下载阶段有 "+down.length+" 个完整采样区间。至少需要 3 个才生成调参建议，可延长下载后再看。");return rules;}
    const v=m.config?.live||{};
    const median=k=>percent(down.map(p=>p[k]).filter(Number.isFinite),.5);
    const count=(key,min)=>down.filter(p=>Number.isFinite(p[key])&&p[key]>=min).length;
    if(count("queueDrops",0.01)>=2) {
      const key="adaptive_cwnd.cruise_pacing_gain";
      const canTune=r.negotiated!=="h3"&&v[key]>1&&v.enabled_modules?.includes("pacing");
      add("出口队列在多个采样区间发生丢弃。这项计数含其他业务，先在空闲时段复测，并对照出口积压与负载延迟。"+(canTune?"若仍同步升高，可将巡航发包增益从 "+v[key]+" 降至 "+Math.max(1,Math.round((v[key]-.1)*100)/100)+" 对照。":""),canTune?key:undefined);
    }
    if(down.filter(p=>p.memTotal>0&&p.mem/p.memTotal<0.1).length>=2)
      add("多个区间整机可用内存不足 10%。先降低并发并观察可用内存，再决定是否增加 TCP 缓冲区。");
    if(count("backlog",0.01)>=2) {
      const k="linux.net.core.netdev_max_backlog", n=v[k];
      add("至少两个区间出现内核接收积压丢弃。"+(n?"可单独对照 "+n+" → "+Math.round(n*1.5)+" 包，":"可小幅调高接收积压上限，")+"观察丢弃是否消失及负载延迟是否上升。",k);
    }
    if(count("cpu",85)>=2 || count("steal",10)>=2) {
      const k=["nic.tso","nic.gso"].find(key=>v[key]===false);
      add("CPU 忙碌或宿主机抢占在多个区间偏高。"+(k?"可先开启 "+k+"，观察软中断占比与持续吞吐。":"优先对照同一时段的业务负载和宿主机抢占，再调整传输增益。"),k);
    }
    if(r.negotiated==="h3") {
      add("HTTP/3 数据走 QUIC。可用相同流量和并发复测 HTTP/2，单独比较 TCP 的窗口与重传。");
      for(const [metric,key,direction] of [["udpRx","linux.net.core.rmem_max","接收"],["udpTx","linux.net.core.wmem_max","发送"]]) {
        if(count(metric,0.01)>=2) add("至少两个区间出现整机 UDP "+direction+"缓冲错误。先核对其他 UDP 流量和 QUIC 套接字实际缓冲；若已触及 "+(v[key]??"系统")+" 字节上限，可提高该上限并复测错误数。",key);
      }
    }
    else {
      if(count("rwndLimit",30)>=2) add("至少两个区间有 ≥30% 的发送忙碌时间受对端接收窗口限制。优先换客户端或对照独立 TCP 连接数，服务器发送窗口保持原值。");
      if(count("sndLimit",20)>=2) {
        const k="linux.net.ipv4.tcp_wmem", triple=v[k];
        add("至少两个区间有 ≥20% 的发送忙碌时间受本机发送缓冲限制。核对应用是否固定了 SO_SNDBUF。"+(Array.isArray(triple)?"若由 TCP 自动调节，可保持前两项，只将最大值从 "+triple[2]+" 字节提高约 25% 做对照。":""),k);
      }
      const idle=r.pings.filter(x=>x.phase==="idle"&&x.rtt!==null), loaded=r.pings.filter(x=>x.phase==="down"&&x.rtt!==null);
      const excess=percent(loaded.map(x=>x.rtt),.95)-percent(idle.map(x=>x.rtt),.5);
      const k="adaptive_cwnd.cruise_pacing_gain", bw=v[k];
      if(idle.length>=3&&loaded.length>=5&&excess>150&&count("flowRetrans",2)>=2&&bw>1&&v.enabled_modules?.includes("pacing")) {
        add("下载延迟 P95 比空载中位数高 "+Math.round(excess)+" ms，同时多个区间的测速 TCP 重传字节占比 ≥2%。先将巡航发包增益 "+bw+" 与 "+Math.max(1,Math.round((bw-.1)*100)/100)+" 做单项对照，比较延迟与末段吞吐。",k);
      }
      const lossKey="loss_classifier.loss_inflation_max_ratio", cap=v[lossKey];
      if(idle.length>=3 && loaded.length>=5 && excess<75 && median("flowRetrans")>=3 &&
         down.filter(p=>p.flowRetrans!==null).length>=3 && median("rwndLimit")!==null && median("rwndLimit")<10 &&
         median("sndLimit")!==null && median("sndLimit")<10 && v.enabled_modules?.includes("loss-classifier") &&
         cap>=0 && cap<0.5 && median("flowRetrans")>=cap*100) {
        add("测速连接重传字节占比中位数为 "+fmt(median("flowRetrans"))+"%，延迟增量低于 75 ms，两端窗口受限时间较少。可单独对照丢包补偿上限 "+cap+" → "+Math.min(.5,Math.round((cap+.05)*100)/100)+"；重传占比仅作筛选，实际是否触及分类器上限需对照末段吞吐。",lossKey);
      }
      if(count("flowRetrans",0)<2) add("测速连接的 TCP 差分样本不足。短连接可能在两次采样之间结束，建议用单请求长下载复测。");
    }
    if(!rules.length) add("本轮完整下载区间 "+down.length+" 个，CPU 忙碌中位数 "+fmt(median("cpu"))+"%。目前没有指标达到调参条件，保留这组设置作为对照。");
    return rules;
  }
  function draw(m) {
    if(!$("monitor-plot-section").open) return;
    const key=$("monitor-metric").value;
    const tcpSnapshot=snapshotFields.has(key);
    const tcpMetric=tcpSnapshot||intervalFields.has(key);
    plot("monitor-plot",m.samples,key,metrics[key][1],{
      seriesKey:tcpSnapshot?"tcpSocketId":undefined, maxGapMs:5000,
      missing:p=>{
        if(!tcpMetric) return "当前区间缺少采样数据";
        if(p.quic||m.protocol==="HTTP/3") return "HTTP/3 使用 QUIC，此项为 TCP 指标";
        if(p.socketError) return "服务端 TCP 采样失败";
        if(p.socketCount===0) return "采样时未找到本轮已登记的 TCP 连接";
        if(p.tcpSocketId===undefined) return "历史记录未保存此采样值";
        return tcpSnapshot?"内核未返回此 TCP 指标":"当前区间无可计算的 TCP 差分";
      },
      note:p=>{
        if(!tcpSnapshot||p.tcpSocketId==null) return "";
        return "TCP 连接 #"+p.tcpSocketId+(p.tcpSentDelta===0?" · 本区间无新增发送字节":"");
      }
    });
    $("monitor-plot").setAttribute("aria-label",metrics[key].join(" · ")+" 随测速时间变化");
  }
  function display(m) {
    shown=m;
    const last=m.samples.at(-1);
    $("monitor-summary").textContent=(m.done?"已记录":"采集中")+" · "+m.samples.length+" 个样本"+(m.done&&m.test?" · "+m.protocol+" · 下载 "+fmt(m.test.mib)+" MiB · 平均 "+fmt(m.test.mbps)+" Mbps":last?" · "+labels[last.phase]+" · CPU "+fmt(last.cpu)+"% · 网卡发送 "+fmt(last.tx)+" Mbps":"");
    const note=$("monitor-traffic");
    if(note){
      const before=m.config,after=m.endCounters;
      const tx=interval(before,after,"txBytes");
      const copies=before?.copyId!=null&&before.copyId===after?.copyId?interval(before,after,"copyBytes"):null;
      const tcp=m.samples.map(p=>p.tcpRetransObserved).filter(Number.isFinite);
      note.hidden=!m.done || (tx===null&&copies===null&&!tcp.length);
      if(!note.hidden){
        const parts=[];
        if(tx!==null)parts.push("整机网卡出口 "+fmt(tx/1048576)+" MiB");
        if(copies!==null)parts.push("整机已提交的主动副本 "+fmt(copies/1048576)+" MiB");
        if(tcp.length)parts.push("匹配连接采样到的 TCP 重传 "+fmt(tcp.reduce((x,y)=>x+y,0)/1048576)+" MiB");
        note.textContent=parts.join(" · ")+"。网卡覆盖本轮起止间的所有出口流量。TCP 重传只累计相邻样本能匹配的连接。各项口径不同，请分别比较。";
      }
    }
    $("monitor-download").disabled=!m.done;
    if($("monitor-config-section").open && $("monitor-config").dataset.version!==m.startedAt+String(m.done)+String(!!m.config)) {
      const values=m.config?.live||{};
      table("monitor-config",["参数","测速开始时","结束时"],Object.entries(values).map(([k,v])=>[k,String(v),
        (k.startsWith("fullstream.")||k==="线路规则适用于当前策略")&&m.policyUnchecked?"未核对":m.changed?String(m.endConfig.live[k]??"—"):m.endRevision?"相同":"未核对"]));
      $("monitor-config").dataset.version=m.startedAt+String(m.done)+String(!!m.config);
    }
    draw(m);
    if($("monitor-data-section").open) table("monitor-data",["秒","阶段","有效 Mbps","网卡发 / 收 Mbps","CPU %","可用 MiB","整机重传 段/s","测速重传 %","RTT ms","窗口 包 / 对端 KiB","接收窗 / 发送缓冲受限 %"],m.samples.slice().reverse().map(p=>[fmt(p.t/1000),labels[p.phase],fmt(p.client),fmt(p.tx)+" / "+fmt(p.rx),fmt(p.cpu),fmt(p.mem),fmt(p.retrans),fmt(p.flowRetrans),fmt(p.rtt),fmt(p.cwnd)+" / "+fmt(p.rwnd),fmt(p.rwndLimit)+" / "+fmt(p.sndLimit)]));
    const box=$("monitor-advice");box.replaceChildren();
    for(const rule of m.advice||[]) {
      const line=document.createElement("p");line.textContent=rule.text;
      if(rule.key) {
        const jump=document.createElement("button");jump.type="button";jump.textContent="查看对应设置";
        jump.onclick=()=>locate(rule.key);line.append(" ",jump);
      }
      box.append(line);
    }
  }
  async function locate(key) {
    $("server-tuning").open=true;
    const id="tune-"+key.replaceAll(".","-");
    for(let i=0;i<60&&!$(id);i++) await new Promise(resolve=>setTimeout(resolve,100));
    const input=$(id);
    if(input) {input.closest("details").open=true;input.focus();input.scrollIntoView({block:"center"});}
    else $("server-tuning").scrollIntoView({block:"start"});
  }
  function choices() {
    const select=$("monitor-history");
    select.replaceChildren(new Option(latest?"当前测速":"选择测速记录",""));
    history.filter(h=>h.startedAt!==latest?.startedAt).forEach(h=>select.add(new Option(new Date(h.startedAt).toLocaleString()+" · "+h.protocol,h.startedAt)));
  }
  function begin(r) {
    latest=r.server.monitor={startedAt:r.startedAt,samples:[],interruptions:0,advice:[],done:false};
    choices();display(latest);
  }
  function finish(r) {
    const m=r.server.monitor;m.done=true;m.protocol=protocolLabel(r.negotiated)||"—";
    m.test={mode:r.settings.mode,workers:r.settings.effectiveWorkers??0,mib:(r.phases.down?.bytes??0)/MiB,
      mbps:r.phases.down?.mbps??null,startedAt:r.startedAt,settings:r.settings};
    for(const p of m.samples) {
      const near=r.speeds.filter(s=>s.phase===p.phase && Math.abs(p.t-s.t)<1600).sort((a,b)=>Math.abs(p.t-a.t)-Math.abs(p.t-b.t))[0];
      p.client=near?.mbps??null;
    }
    m.advice=diagnose(r,m);
    history=[m,...history.filter(h=>h.startedAt!==m.startedAt)].slice(0,5);
    let saved=false;
    while(history.length&&!saved) {
      try {localStorage.setItem(archiveKey,JSON.stringify(history));saved=true;}
      catch(e) {history.pop();}
    }
    if(!saved) m.advice.push({text:"浏览器存储空间不足或不可用，本轮可导出 JSON 留存。"});
    choices();display(m);
  }
  function init() {
    try {const data=JSON.parse(localStorage.getItem(archiveKey));if(Array.isArray(data)) history=data.filter(h=>h&&Array.isArray(h.samples)&&Array.isArray(h.advice)).slice(0,5);} catch(e) {}
    choices();
    for(const [key,[label,unit]] of Object.entries(metrics)) $("monitor-metric").add(new Option(label+" · "+unit,key));
    $("monitor-metric").value="tx";
    $("monitor-history").onchange=e=>{
      const m=history.find(h=>h.startedAt===e.target.value)||latest;
      if(m) display(m);
    };
    if(history.length){$("monitor-history").value=history[0].startedAt;display(history[0]);}
    for(const id of ["monitor-plot-section","monitor-data-section","monitor-config-section"]) $(id).ontoggle=()=>{if(shown)display(shown);};
    $("monitor-download").onclick=()=>{
      if(!shown?.done)return;
      const href=URL.createObjectURL(new Blob([JSON.stringify(shown,null,2)],{type:"application/json"}));
      const a=document.createElement("a");a.href=href;a.download="monitor-"+shown.startedAt.replace(/[:.]/g,"-")+".json";
      a.click();setTimeout(()=>URL.revokeObjectURL(href),1000);
    };
    $("monitor-metric").onchange=()=>{if(shown)draw(shown);};
    window.addEventListener("resize",()=>{if(shown)draw(shown);});
  }
  return {begin,collect,config,finish,init};
})();
