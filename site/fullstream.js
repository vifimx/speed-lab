"use strict";
window.createFullstreamSettings = function(groupFor, api) {
  const block = groupFor("TCP 发包策略");
  block.id = "fullstream";
  const queue = groupFor("窗口与排队");
  const queueValue = node("small","正在读取 fq 容量","tuning-summary-value");
  queue.querySelector("summary").append(queueValue);
  const headline = node("small","等待读取运行值","tuning-summary-value");
  headline.dataset.summary = "";
  block.querySelector("summary").append(headline);
  const info = node("p","","tuning-note");
  info.dataset.info = "";
  const base = node("div");
  const traffic=node("p","","tuning-note");
  traffic.id="fullstream-traffic";
  const strategy=document.createElement("select");
  strategy.id="fullstream-strategy"; strategy.disabled=true;
  const strategyLabel=node("label","选择发包方式");strategyLabel.htmlFor=strategy.id;
  for(const [value,title] of [["one","手动 1 份 · 不发数据副本"],["two","手动 2 份 · 每个数据包一份副本"],
    ["live","实时自动 · 普通包和重传包各自测试 1～2 份"],["original","仅复制首段"],["custom","自定义策略"]])
    strategy.add(new Option(title,value));
  const gate=node("div");gate.id="fullstream-gate";
  const daemonFields=node("div");daemonFields.id="fullstream-daemon";
  block.append(info,gate,strategyLabel,strategy,traffic,base);
  const advanced=group("自定义倍率、间隔与调节门槛");
  const inner=node("div");advanced.append(inner);
  strategy.onchange=()=>{
    if(!latest)return;
    const plan={one:{mode:"fixed",factor:1,retrans_factor:0},two:{mode:"fixed",factor:2,retrans_factor:0},
      live:{mode:"auto",minimum:rememberLive().minimum,factor:rememberLive().factor,retrans_factor:rememberLive().retrans_factor,probe:2},original:{mode:"original"}}[strategy.value];
    if(plan) for(const [id,value] of Object.entries(plan))inputs.get(id).el.value=String(value);
    else advanced.open=true;
    updateForm();
    strategy.dispatchEvent(new Event("input",{bubbles:true}));
  };
  const inputs = new Map();
  const modes = {original:"原版首段", fixed:"全程固定", auto:"按连接自动升降"};
  const endpoint = "/settings-api/skyline?view=multicopy";
  let latest, revision, conflict = false, stale = false;
  function node(tag, text, cls) {
    const item = document.createElement(tag);
    if (text) item.textContent = text;
    if (cls) item.className = cls;
    return item;
  }
  function group(name, parent=base) {
    const box = node("details", "", "tuning-group");
    box.append(node("summary", name));
    parent.append(box);
    return box;
  }
  function field(box, id, title, hint, fallback, scale = 1) {
    const row = node("div", "", "tuning-row");
    const left = node("div"), right = node("div");
    const label = node("label", title);
    const help = node("p", [hint,fallback].filter(Boolean).join(" "), "tuning-help");
    const el = node(id === "mode" || id === "probe" ? "select" : "input");
    el.id = "fullstream-" + id;
    el.disabled = true;
    label.htmlFor = el.id;
    help.id = el.id + "-help";
    el.setAttribute("aria-describedby", help.id + " " + el.id + "-values");
    if (id === "mode") {
      for (const [value, text] of Object.entries(modes)) el.add(new Option(text,value));
    } else if (id === "probe") {
      el.add(new Option("实时 · 独立调倍率和间隔，计入流量成本","2"));
      el.add(new Option("兼容 · 按重传比例升降","0"));
      el.add(new Option("兼容 · 探测相邻倍率的确认吞吐","1"));
    } else {
      el.type = "number"; el.min = "0"; el.step = String(1 / scale);
      el.required = true;
      if (["factor","minimum","channels","fq_limit"].includes(id)) el.min = "1";
    }
    const meta = node("small", "", "tuning-meta");
    meta.id = el.id + "-values";
    left.append(label, node("code", id), help);
    right.append(el, meta);
    row.append(left,right);
    box.append(row);
    inputs.set(id, {el,meta,scale,read:id==="probe"?()=>Number(el.value):undefined});
  }
  field(inner,"mode","冗余模式","首段沿用 Skyline 设置。固定模式作用于符合条件的整条 TCP 数据流。自动模式按连接观察重传及 RTT。","");
  field(inner,"factor","总倍数（含原包）","固定模式指定倍数，自动模式指定上限。1 表示数据包只发一份。","建议先比较 1 份和 2 份。");
  field(inner,"minimum","自动模式的最低倍数","新连接从这里起步。可与上限相同。遇到排队、样本太少或本地副本失败，保护机制仍可降到一倍。","建议从 1 份起步。");
  field(inner,"retrans_factor","重传包份数或自动上限","固定模式填 0 跟随普通包。实时自动填 0 时共用普通包的上限，实际重传份数仍独立试探。填 1 可关闭重传副本。","先用 0 建立基线，再单独提高一档比较。");
  field(queue,"channels","网卡收发队列对数","网卡支持的 combined channels。在 mq 布局下影响可用的发送队列，单条流通常仍固定在一个队列。改变队列数可能短暂影响现有传输。","以设备当前值为基线。");
  field(queue,"fq_limit","fq 单流队列容量（包）","每个 fq 叶队列允许单条流等待的 skb 数，包含延时副本。过小可能使副本入队失败，过大可增加排队。网卡 txqueuelen 管理接口队列，守护设置中的 qdisc 开关负责检查队列类型。","可从 512 开始。");
  const queueInfo = node("p","","tuning-help");
  inputs.get("fq_limit").meta.after(queueInfo);
  advanced.after(daemonFields);
  const profiles = group("手动发送间隔",inner);
  const schedule = window.createCopySchedule(profiles,node,n=>{
    const legacy=inputs.get("gap"+n+"_us");
    return legacy?.read() ?? inheritedUs(latest?.reference_us ?? 0,n);
  });
  inputs.set("schedules",schedule);
  const gaps=node("div");
  profiles.insertBefore(gaps,profiles.children[2]);
  schedule.el.addEventListener("input",updateForm);
  for(const id of ["factor","retrans_factor"])
    inputs.get(id).el.addEventListener("change",e=>{if(e.target.valueAsNumber>=1)schedule.choose(e.target.valueAsNumber);updateForm();});
  const gapIntro = node("p", "正在读取参考延时…", "tuning-note");
  gaps.append(gapIntro);
  for (const factor of [2,3,4]) addGapEditor(factor);

  function addGapEditor(factor) {
    const id = "gap"+factor+"_us";
    const row = node("div", "", "tuning-row gap-row");
    const left = node("div"), right = node("div");
    const label = node("label", factor+" 倍 · 原包 + "+(factor-1)+" 个副本");
    const usage = node("small","","gap-usage");
    const select = node("select");
    select.id = "fullstream-"+id;
    select.disabled = true;
    label.htmlFor = select.id;
    const inherit = new Option("跟随参考延时", "inherit");
    select.add(inherit);
    select.add(new Option("立即发送（0 ms）","immediate"));
    select.add(new Option("自定义间隔","custom"));
    const custom = node("label","相邻两次发送间隔（毫秒）","gap-custom");
    const number = node("input");
    number.type="number"; number.min="0.001"; number.step="0.001";
    number.max=String(Math.floor(0xffffffff/3)/1000);
    number.inputMode="decimal";
    custom.append(number); custom.hidden=true; number.disabled=true;
    const meta = node("small","","tuning-meta");
    meta.id=select.id+"-values";
    select.setAttribute("aria-describedby",meta.id);
    const preview=node("div","","gap-preview");
    const caption=node("small","本档发送预览","tuning-help");
    const times=node("ol","","gap-timeline");
    times.setAttribute("aria-label","各包相对原包的计划发送时间");
    preview.append(caption,times);
    left.append(label,usage);
    right.append(select,custom,preview,meta);
    row.append(left,right); gaps.append(row);

    function read() {
      if(select.value==="inherit") return null;
      if(select.value==="immediate") return 0;
      return number.validity.valid ? Math.round(number.valueAsNumber*1000) : NaN;
    }
    function display(value) {
      select.value=value == null ? "inherit" : value===0 ? "immediate" : "custom";
      number.value=value>0 ? value/1000 : "";
    }
    function previewTimes() {
      if(!latest)return;
      const active=select.value==="custom";
      custom.hidden=!active; number.disabled=!active; number.required=active;
      const v=read();
      const us=v===null ? inheritedUs(latest.reference_us,factor) : v;
      const valid=Number.isFinite(us);
      schedule.preview();
      caption.textContent=valid ? "基础间隔预览 · 逐包覆盖和 RTT 叠加前" : "请输入大于 0 的间隔，最小步长 0.001 ms。";
      const signature=valid ? String(us) : "invalid";
      if(times.dataset.gap===signature)return;
      times.dataset.gap=signature;
      times.replaceChildren();
      if(valid) for(let index=0; index<factor; index++){
        const step=node("li");
        step.append(node("small",index ? "副本 "+index : "原包"),node("strong",(index*us/1000)+" ms"));
        times.append(step);
      }
    }
    function refreshGap(data) {
      const {mode,factor:limit}=data.live;
      const current=data.enabled && mode==="fixed" && limit===factor;
      usage.textContent=current ? "当前使用" : data.enabled && mode==="auto" && limit>=factor ?
        "自动模式升到此档时使用" : "备用档";
      usage.classList.toggle("gap-current",current);
      inherit.textContent="跟随参考延时（"+inheritedUs(data.reference_us,factor)/1000+" ms）";
      previewTimes();
    }
    select.addEventListener("input",()=>{
      if(select.value==="custom" && number.value==="" && latest)
        number.value=Math.max(1,inheritedUs(latest.reference_us,factor))/1000;
      previewTimes();
    });
    number.addEventListener("input",previewTimes);
    inputs.set(id,{el:select,meta,scale:1000,read,display,refreshGap});
  }
  const auto = group("自动调节与保护条件",inner);
  const autoState = node("small", "", "tuning-summary-value");
  auto.querySelector("summary").append(autoState);
  field(auto,"probe","自动调节算法","实时模式一次只改变普通包或重传包的一档。确认吞吐的增益要覆盖额外流量成本；排队、稀疏发送或本地复制失败时退回一份。","可用固定倍数作对照。");
  for (const [id,title,hint,def,scale] of [
    ["low_bp","回落至一倍的重传比例（%）","重传很少时尝试减少副本。","默认 1%。",100],
    ["two_bp","开始试加副本的重传比例（%）","达到此比例时，实时模式才考虑试加一份。","默认 2%。",100],
    ["three_bp","较高重传门槛（%）","实时模式会加宽副本间隔。按比例升降模式以此作为三份门槛。","默认 8%。",100],
    ["four_bp","高重传门槛（%）","实时模式会进一步加宽副本间隔。按比例升降模式以此作为四份门槛。","默认 16%。",100],
    ["sample_ms","最短评估间隔（ms）","每条连接有数据发出时评估。时间和段数都满足才更新。","默认 1000 ms。"],
    ["sparse_ms","稀疏流复核间隔（ms）","到期仍不满足最少段数，直接回落至一倍。","默认 4000 ms。"],
    ["min_segments","最少发送段数","每个评估窗口内至少观察多少个 TCP 数据段。","默认 16 段。"],
    ["down_windows","试探冷却窗口数","实时模式完成比较后等待多少个观察窗口再试。按比例升降模式用此值延迟降档。","默认 3 个。"],
    ["rtt_percent","RTT 排队门槛（最低 RTT 的 %）","平滑 RTT 大于最低 RTT × 此比例 + 以下余量时，直接回落至一倍。","默认 150%。"],
    ["slack_us","RTT 额外余量（ms）","加在相对门槛上的绝对时间，给自然波动留空间。","默认 20 ms。",1000],
    ["backoff_ms","本地副本失败退避（ms）","副本提交失败后，这条连接在冷却期间只发送原包。","默认 10000 ms。"]
  ]) field(auto,id,title,hint,def,scale);

  function gapUs(data, factor) {
    const override = data.live["gap"+factor+"_us"];
    if (override != null) return override;
    return inheritedUs(data.reference_us, factor);
  }
  function inheritedUs(reference, factor) {
    if (factor < 2) return 0;
    if (factor === 2) return reference;
    const gap = Math.floor(reference / (factor*(factor-1)/2));
    return gap >= 1000 ? Math.floor(gap / 1000) * 1000 : gap;
  }
  function format(id, value, scale) {
    if (id === "mode") return modes[value] ?? "未知";
    if (id === "probe") return ["按重传比例","探测确认吞吐","实时按速度与流量调节"][value] ?? "未知";
    if (id === "retrans_factor" && value === 0) return "使用普通包设置";
    if (value == null) return id.startsWith("gap") ? "跟随参考延时" : "未设置";
    const unit = ["factor","minimum","retrans_factor"].includes(id) ? " 倍" : id === "channels" ? " 对" : id === "fq_limit" ? " 包" :
      id.endsWith("_us") || id.endsWith("_ms") ? " ms" :
      id.endsWith("_bp") || id === "rtt_percent" ? "%" :
      id === "min_segments" ? " 段" : id === "down_windows" ? " 个窗口" : "";
    return value / scale + unit;
  }
  function isRealtime(mode,probe,state=latest) {
    return mode==="auto" && (probe===2 || (state?.routes_auto??state?.routes_enabled));
  }
  function rememberLive(){
    const p=latest?.live;
    return p && isRealtime(p.mode,p.probe)?p:{minimum:1,factor:2,retrans_factor:0};
  }
  function updateForm() {
    if(!latest)return;
    const mode=inputs.get("mode").el.value, factor=Number(inputs.get("factor").el.value);
    const retry=Number(inputs.get("retrans_factor").el.value), probe=Number(inputs.get("probe").el.value);
    const live=isRealtime(mode,probe), copying=mode!=="original";
    auto.hidden=mode!=="auto";
    profiles.hidden=!copying || live || (mode==="fixed" && Math.max(factor,retry)<=1);
    const chosen=Number(schedule.el.value);
    for(const n of [2,3,4]) inputs.get("gap"+n+"_us").el.closest(".tuning-row").hidden=n!==chosen;
    for(const id of ["factor","minimum","retrans_factor"]){
      const row=inputs.get(id).el.closest(".tuning-row");
      row.hidden=!copying || (id==="minimum" && mode!=="auto");
    }
    const first=document.getElementById("tune-redundancy-first_kib");
    if(first)first.closest(".tuning-row").hidden=mode!=="original";
    for(const input of base.querySelectorAll("input,select")){
      if(input.closest("[hidden]"))input.disabled=true;
      else input.disabled=false;
    }
    const option=Array.from(strategy.options).find(o=>o.value==="live");
    option.disabled=!latest.realtime_supported;
    const p=rememberLive();
    option.textContent="实时自动 · 普通 "+p.minimum+"～"+p.factor+" 份，重传最多 "+(p.retrans_factor||p.factor)+" 份";
    inputs.get("factor").el.closest(".tuning-row").querySelector("label").textContent=mode==="auto"?"普通包份数上限":"普通包固定发送份数";
    inputs.get("retrans_factor").el.closest(".tuning-row").querySelector("label").textContent=live?"重传包份数上限（0 共用普通包上限）":"重传包固定份数（0 跟随普通包）";
    if(live && (latest.routes_auto??latest.routes_enabled))autoState.textContent="线路规则启用时使用实时调节";
  }
  inner.addEventListener("input",()=>{strategy.value="custom";updateForm();});
  function values() {
    const result = {};
    for (const [id,{el,scale,read}] of inputs)
      result[id] = read ? read() : id === "mode" ? el.value : el.value === "" ? null : Math.round(el.valueAsNumber * scale);
    if(latest){
      if(profiles.hidden){
        result.schedules=latest.live.schedules;
        for(const n of [2,3,4])result["gap"+n+"_us"]=latest.live["gap"+n+"_us"];
      }
      for(const [id,r] of inputs){
        if(r.el.disabled && (Number.isNaN(result[id]) || result[id]===null && !id.startsWith("gap")))
          result[id]=latest.live[id];
      }
    }
    return result;
  }
  function changed() {
    if (!latest) return [];
    const draft = values();
    return Array.from(inputs).filter(([id,r]) => (!r.el.disabled && r.el.validity.badInput) || (r.equals ? !r.equals(draft[id],r.base) : draft[id] !== r.base));
  }
  function summary(data) {
    const {mode,factor,minimum} = data.live;
    const policy = !data.enabled ? "冗余关闭" : mode === "fixed" ? "固定 "+factor+" 倍" :
      mode === "auto" ? "自动 · "+minimum+"～"+factor+" 倍" : "首段冗余";
    return policy;
  }

  function render(data, reset) {
    const keep = latest && changed().length && !reset;
    if (!keep) { revision = data.revision; conflict = false; }
    else if (revision !== data.revision) conflict = true;
    showLevels(data,latest);
    latest = data;
    stale = false;
    for (const [id,r] of inputs) {
      const value = data.live[id];
      if (id === "schedules") {
        if (!keep) r.base=value;
        continue;
      }
      if (!keep) {
        r.base = value;
        if (r.display) r.display(value);
        else r.el.value = value == null ? "" : id === "mode" ? value : value/r.scale;
      }
      if (id === "fq_limit") r.el.max = String(data.fq_max);
      if (["factor","minimum","retrans_factor"].includes(id)) r.el.max=String(data.max_factor);
      if (id==="channels" && data.max_channels) r.el.max=String(data.max_channels);
      if (r.refreshGap) r.refreshGap(data);
      let live = format(id,value,r.scale);
      if (id.startsWith("gap") && value == null) live += "（"+gapUs(data,Number(id[3]))/1000+" ms）";
      r.meta.textContent = "运行值　"+live+"\n已保存　"+format(id,data.saved[id],r.scale);
    }
    const {mode,factor} = data.live;
    schedule.sync(data,!keep);
    gapIntro.textContent = "当前参考延时 "+data.reference_us/1000+" ms。下方显示所选档位的设置。";
    autoState.textContent = data.enabled && mode === "auto" ? "当前已启用" : "切换到自动模式并开启冗余后生效";
    const details = ["参考延时 "+data.reference_us/1000+" ms"];
    if (!data.enabled) details.unshift("总开关已关，冗余策略暂停");
    else if (isRealtime(mode,data.live.probe)) details.unshift("普通包与重传包分别试探，按确认速度和流量调整");
    else if (mode === "auto") details.unshift("兼容自动模式 · 重传"+(data.live.retrans_factor?"固定 "+data.live.retrans_factor+" 份":"随普通包"));
    else if (mode === "fixed") {
      details.unshift("普通数据发 "+factor+" 份，重传"+(data.live.retrans_factor?"发 "+data.live.retrans_factor+" 份":"跟随普通数据"));
    }
    const scoped=mode==="fixed"?(data.routes_fixed??data.routes_enabled):mode==="auto"&&(data.routes_auto??data.routes_enabled);
    if(scoped) details.push("线路规则可覆盖每条连接的起点");
    headline.textContent = summary(data)+(scoped?" · 默认":"");
    info.textContent = details.join(" · ")+" · "+new Date().toLocaleTimeString()+" 读取";
    queueValue.textContent = "fq 单流 "+data.live.fq_limit+" 包";
    queueInfo.textContent = data.queues+" 个配置的 fq 叶队列，每队列总容量 "+data.fq_max+" 包。网卡"+(data.max_channels?"当前 "+data.live.channels+" 对，最多 "+data.max_channels+" 对。":"未报告可调队列数。");
    for (const {el} of inputs.values()) el.disabled=false;
    inputs.get("channels").el.disabled=!data.max_channels;
    strategy.disabled=false;
    if(!keep){
      const {retrans_factor:retry,probe}=data.live;
      strategy.value=mode==="original"?"original":mode==="fixed"&&(retry===0||retry===factor)&&[1,2].includes(factor)?(factor===1?"one":"two"):
        isRealtime(mode,probe)?"live":"custom";
    }
    updateForm();
  }

  function showLevels(data,previous) {
    const counts=data.level_bytes;
    traffic.hidden=!counts;
    if(!counts)return;
    const delta=previous?.level_bytes && previous.program===data.program &&
      data.level_clock>previous.level_clock;
    const rows=Object.entries(counts).map(([factor,bytes])=>
      [factor,Math.max(0,bytes-(delta ? previous.level_bytes[factor]||0 : 0))]).filter(([,bytes])=>bytes);
    const total=rows.reduce((sum,[,bytes])=>sum+bytes,0);
    const span=delta?"最近 "+Math.round(data.level_clock-previous.level_clock)+" 秒":"本次程序加载以来";
    const distribution=rows.map(([factor,bytes])=>factor+" 倍 "+(100*bytes/total).toFixed(1)+"%").join("，");
    traffic.textContent=span+(total?"实际使用　"+distribution+"。按全机符合条件的 TCP 发送字节计，含重传，副本另计。":"没有符合条件的 TCP 数据。");
    traffic.textContent+=describeRealtime(data,previous);
  }

  function describeRealtime(data,previous){
    const all=data.rt_totals;
    if(!all || !isRealtime(data.live.mode,data.live.probe,data) || !data.enabled)return "";
    const old=data.program===previous?.program?previous.rt_totals:{};
    const delta=k=>Math.max(0,(all[k]||0)-(old?.[k]||0));
    const describe=(prefix,name)=>{
      const bytes=delta(prefix+"_bytes"), count=delta(prefix+"_copies");
      if(!bytes)return name+"暂无样本";
      return name+"平均 "+(1+delta(prefix+"_copy_bytes")/bytes).toFixed(2)+" 份"+
        (count?"，副本计划间隔 "+(delta(prefix+"_gap_sum")/count/1000).toFixed(2)+" ms":"，未发副本");
    };
    const total=delta("data_bytes")+delta("retry_bytes");
    const parallel=total && "parallel_bytes" in all ? " 同一对端有多条活跃传输的字节占 "+(100*delta("parallel_bytes")/total).toFixed(0)+"%。":"";
    return " "+[describe("data","普通包"),describe("retry","重传包")].join("，")+"。"+parallel;
  }
  async function refresh(reset) {
    try {
      const data=await api(endpoint);
      if(!data.max_factor) throw Error("请先升级服务器的全程冗余控制器，读取到的版本尚未提供逐包配置。");
      render(data,reset);
    } catch(err) {
      stale=true;
      headline.textContent=latest ? "上次读取："+summary(latest) : "运行值读取失败";
      queueValue.textContent=latest ? "上次读取：fq 单流 "+latest.live.fq_limit+" 包" : "fq 容量读取失败";
      info.textContent=err.message;
      throw err;
    }
  }
  async function apply(key) {
    if (!changed().length) return;
    try {
      const draft=values();
      if(!profiles.hidden && !schedule.valid()) throw Error("请检查各倍率的间隔和 RTT 比例，包含其他倍率中尚未保存的修改。");
      if(draft.mode==="auto" && draft.minimum>draft.factor) throw Error("自动最低倍数不能超过总倍数上限。");
      if(Object.values(draft).some(Number.isNaN))throw Error("请检查自定义发送间隔。");
      const response=await api(endpoint,{method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":key},body:JSON.stringify({revision,values:draft})});
      render(response,true);
    } catch(err) {
      if (err.status===409) conflict=true;
      throw err;
    }
  }
  return {refresh,apply,changed,updateForm,current:()=>latest,blocked:()=>changed().length && (conflict||stale)};
};
