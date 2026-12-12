"use strict";

const $ = id => document.getElementById(id);
const MiB = 1048576;
const labels = {idle:"空载", down:"下载", up:"上传", recovery:"恢复"};
const modeNames={parallel:"并发下载",single:"单请求",timed:"定时持续",stability:"空载稳定性"};
const protocolNames={auto:"HTTP/2 或 1.1（自动）",h2:"HTTP/2",h3:"HTTP/3","http/1.1":"HTTP/1.1",ws:"WebSocket"};
const protocolHelp={
  auto:"普通 HTTPS 测速。优先使用 HTTP/2，浏览器也可协商到 HTTP/1.1；两者都走 TCP。",
  h2:"使用 TCP，一条连接可以同时承载多条请求。适合对照普通网页和图片加载。",
  h3:"使用 QUIC（UDP）。需浏览器和线路都支持，协商不到会在传输前提示。",
  ws:"每路建立独立 WebSocket。适合比较多条 TCP 连接的总吞吐。",
};
function protocolLabel(version) {
  const wsPrefix="WebSocket / ";
  if (version?.startsWith(wsPrefix)) {
    const handshake=version.slice(wsPrefix.length);
    return "WebSocket（"+(protocolNames[handshake]||handshake)+" 握手）";
  }
  return protocolNames[version] || version || "—";
}
const colors = {idle:"#73839a", down:"#3689ec", up:"#2bab90", recovery:"#a26bdf"};
const ms = n => Number.isFinite(n) ? n.toFixed(1) : "—";
let results = null;
let running = null;
let pageBusy = false;
let policy = {max_mib_per_direction:4096,max_workers:32,max_duration_seconds:600,max_upload_chunk_mib:64};
let currentPage = navTiming(window);

function navTiming(win) {
  const nav = win.performance.getEntriesByType("navigation")[0];
  if (!nav) return null;
  const assets = win.performance.getEntriesByType("resource");
  return {
    protocol: nav.nextHopProtocol, dns: nav.domainLookupEnd - nav.domainLookupStart,
    tcp: Math.max(0, (nav.secureConnectionStart || nav.connectEnd) - nav.connectStart),
    tls: nav.secureConnectionStart ? nav.connectEnd - nav.secureConnectionStart : 0,
    ttfb: nav.responseStart, dom: nav.domContentLoadedEventEnd, load: nav.loadEventEnd,
    transferred: nav.transferSize + assets.reduce((n, item) => n + item.transferSize, 0),
    resources: assets.map(item => ({path: new URL(item.name).pathname, protocol:item.nextHopProtocol,
      bytes:item.transferSize, start:item.startTime, duration:item.duration, ttfb:item.responseStart-item.startTime}))
  };
}

function table(id, columns, rows) {
  const head = document.createElement("thead");
  const body = document.createElement("tbody");
  const row = (values, tag) => {
    const tr = document.createElement("tr");
    for (const value of values) {
      const cell = document.createElement(tag);
      cell.textContent = value;
      tr.append(cell);
    }
    return tr;
  };
  head.append(row(columns, "th"));
  for (const values of rows) body.append(row(values, "td"));
  const t = document.createElement("table");
  t.append(head, body);
  $(id).replaceChildren(t);
}

function showPages(sample) {
  const rows = [["当前测速页", currentPage], ["网页样本", sample]].filter(([, p]) => p);
  table("page-info", ["页面","协议","DNS ms","TCP ms","TLS ms","首字节 ms","DOM 就绪 ms","加载完成 ms","传输 KiB"],
    rows.map(([name,p]) => [name,protocolLabel(p.protocol),...[p.dns,p.tcp,p.tls,p.ttfb,p.dom,p.load,p.transferred/1024].map(ms)]));
}

async function webpage(signal) {
  const frame = document.createElement("iframe");
  frame.title = "网页加载样本";
  await new Promise((resolve,reject) => {
    const timer = setTimeout(() => { cleanup(); reject(Error("网页样本加载超时")); }, 15000);
    const cancel = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      frame.onload = null;
    };
    frame.onload = () => { cleanup(); resolve(); };
    signal.addEventListener("abort", cancel, {once:true});
    frame.src = "/measure/page.html?" + Date.now();
    $("frame").replaceChildren(frame);
  }).catch(error => { frame.remove(); throw error; });
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (frame.contentDocument.documentElement.dataset.sample !== "ready" ||
        !frame.contentDocument.querySelector("img")?.naturalWidth) throw Error("网页样本资源加载不完整");
    return navTiming(frame.contentWindow);
  } finally { frame.remove(); }
}

async function request(path, options = {}) {
  const response = await fetch("/measure/" + path, {cache:"no-store", ...options});
  if (!response.ok) throw Error("HTTP " + response.status);
  return response;
}

async function snapshot(signal, overSocket=false) {
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(5500)]);
  if (overSocket) {
    const ws=new MeasurementSocket("latency");
    try {
      await ws.opened(deadline);
      ws.send("status");
      return JSON.parse(await ws.read(deadline));
    } finally { ws.close(); }
  }
  return (await request("status",{signal:deadline})).json();
}

function showServer(a,b) {
  const x = b || a;
  if (!x) return;
  const delta = name => a && b ? b.tcp_counters[name] - a.tcp_counters[name] : "—";
  table("server", ["内核","拥塞控制","逻辑 CPU","1 分钟负载","可用 / 总内存 MiB","正在传输的测试","期间 TCP 发送段","期间 TCP 重传段"],
    [[x.kernel,x.tcp,x.cores,x.load1,x.memory_available_mib+" / "+x.memory_total_mib,x.active_tests,delta("OutSegs"),delta("RetransSegs")]]);
}

function percent(values,p) {
  const sorted = values.slice().sort((a,b) => a-b);
  return sorted.length ? sorted[Math.ceil(sorted.length * p)-1] : null;
}

function latency(series,phase) {
  const list = series.filter(p => p.phase === phase);
  const ok = list.filter(p => p.rtt !== null);
  const gaps = ok.slice(1).map((p,i) => Math.abs(p.rtt-ok[i].rtt));
  return [ms(percent(ok.map(p=>p.rtt),.5)),ms(percent(ok.map(p=>p.rtt),.95)),
    ms(gaps.length ? gaps.reduce((a,b)=>a+b,0)/gaps.length : null),(list.length-ok.length)+" / "+list.length];
}

function plot(id,points,field,unit,{seriesKey,maxGapMs=Infinity,missing,note}={}) {
  const canvas = $(id), width = canvas.clientWidth, height = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = width*dpr; canvas.height = height*dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr,dpr);
  const probePlot=id==="ping-plot";
  const end = Math.max(1,...points.map(p => p.t/1000));
  const max = Math.max(1,...points.map(p=>p[field] || 0));
  const x = t => 49 + t/(end*1000)*(width-59);
  const bottom=height-(probePlot?42:24);
  const y = v => bottom-v/max*(bottom-13);
  const styles = getComputedStyle(document.documentElement);
  ctx.font = "11px system-ui";
  for (let i=0;i<=3;i++) {
    const val = max*i/3;
    ctx.fillStyle = styles.getPropertyValue("--muted");
    ctx.fillText(val.toFixed(0),3,y(val)+4);
    ctx.strokeStyle = styles.getPropertyValue("--line"); ctx.beginPath();
    ctx.moveTo(46,y(val));ctx.lineTo(width-10,y(val));ctx.stroke();
  }
  for (let i=0;i<=4;i++) ctx.fillText((end*i/4).toFixed(0)+" s",Math.min(width-22,x(end*1000*i/4)),height-4);
  if (probePlot) ctx.fillText("失败",3,height-23);
  let last;
  for (const point of points) {
    const v = point[field];
    ctx.fillStyle = colors[point.phase];
    ctx.strokeStyle = colors[point.phase];
    ctx.lineWidth = 2;
    if (v === null && probePlot) {
      ctx.fillStyle = styles.getPropertyValue("--red");
      ctx.fillRect(x(point.t)-2,height-30,4,7);
    } else if (Number.isFinite(v)) {
      if (last?.phase === point.phase && Number.isFinite(last[field]) &&
          point.t-last.t<=maxGapMs && (!seriesKey||last[seriesKey]===point[seriesKey])) {
        ctx.beginPath();ctx.moveTo(x(last.t),y(last[field]));ctx.lineTo(x(point.t),y(v));ctx.stroke();
      }
      ctx.fillRect(x(point.t)-1,y(v)-1,3,3);
    }
    last = point;
  }
  canvas.setAttribute("aria-label", unit + "随时间的曲线"+(probePlot?"，红点为探测失败":""));
  const detail = $(id+"-detail");
  canvas.onpointermove = event => {
    if (!points.length) return;
    const target = Math.max(0,(event.offsetX-49)/(width-59))*end*1000;
    const point = points.reduce((nearest,p)=>Math.abs(p.t-target)<Math.abs(nearest.t-target)?p:nearest);
    if (Math.abs(point.t-target)>maxGapMs/2) {
      detail.textContent=ms(target/1000)+" s · 此时间段未采到数据";
      return;
    }
    const value=Number.isFinite(point[field])?ms(point[field])+" "+unit:
      (missing?.(point)??(probePlot?"探针失败":"无有效样本"));
    const annotation=Number.isFinite(point[field])?note?.(point):null;
    detail.textContent = labels[point.phase]+" · "+ms(point.t/1000)+" s · "+value
      +(point.active===undefined?"":" · "+point.receiving+" 路收到数据 / "+point.active+" 路已发起")
      +(point.transport?" · "+point.transport:"")+(annotation?" · "+annotation:"");
  };
}

function paceBands(phase) {
  const points = [{time:0,bytes:0,active:null,receiving:null},...phase.points];
  const result = [];
  for (let i=0;i<4;i++) {
    const start=phase.duration*i/4, end=phase.duration*(i+1)/4;
    function at(time) {
      const right = points.findIndex(p=>p.time>=time);
      if (right<=0) return right===0 ? points[0].bytes : phase.bytes;
      const a=points[right-1], b=points[right];
      return a.bytes+(b.bytes-a.bytes)*(time-a.time)/Math.max(1,b.time-a.time);
    }
    const active=points.filter(p=>p.time>start && p.time<=end && p.active!==null);
    result.push([ms((at(end)-at(start))*8/(end-start)/1000),
      active.length?ms(active.reduce((n,p)=>n+p.receiving,0)/active.length):"—"]);
  }
  return result;
}

function render(r, details = false) {
  table("summary", ["阶段","有效 MiB","平均 Mbps","RTT P50 ms","RTT P95 ms","抖动 ms","失败探针 / 总数"],
    Object.keys(labels).map(key => [labels[key],ms(r.phases[key]?.bytes/MiB),ms(r.phases[key]?.mbps),...latency(r.pings,key)]));
  plot("speed-plot",r.speeds,"mbps","Mbps");
  plot("ping-plot",r.pings,"rtt","ms");
  table("phases",["阶段","前 ¼ Mbps / 有数据请求","第二个 ¼","第三个 ¼","末 ¼","实际协议 / 连接","结束条件"],
    Object.entries(r.phases).map(([key, phase])=>{
      const seen=r.requests.filter(x=>x.phase===key);
      const connectionCount=new Set(seen.map(x=>x.connection).filter(Boolean)).size;
      const versions=[...new Set(seen.map(x=>x.protocol).filter(Boolean))].map(protocolLabel).join("、") || "—";
      return [labels[key],...paceBands(phase).map(pair=>pair.join(" / ")),versions+(connectionCount?" / "+connectionCount:""),phase.stopReason];
    }));
  if (details) {
    const counts = (phase, key) => r.requests.filter(x=>x.phase===phase && x[key]).length;
    table("params",["方式","请求协议","探针","实际发起 / 设置并发","每方向 MiB","下载 / 上传分块 MiB","停顿超时 s","每方向时长 s","探针间隔 ms","加测上传","下载请求数","上传请求数","超时或错误","重新分配"],
      [[modeNames[r.settings.mode],r.settings.mode==="stability"?"—":protocolLabel(r.settings.transport),[...new Set(r.pings.map(p=>p.transport))].join("、")||"—",
        r.settings.mode==="stability"?"—":(r.settings.effectiveWorkers ?? "—")+" / "+r.settings.workers,
        r.settings.mode==="stability"?"—":r.settings.bytes/MiB,(r.settings.mode==="single"?"整次下载":r.settings.mode==="stability"?"—":r.settings.chunk/MiB)+" / "+(r.settings.upload?r.settings.uploadChunk/MiB:"—"),r.settings.mode==="stability"?"—":r.settings.timeout/1000,r.settings.duration,r.settings.interval,r.settings.upload?"是":"否",
        counts("down","phase"),counts("up","phase"),r.requests.filter(x=>x.error&&!x.redistributed).length,
        r.requests.filter(x=>x.redistributed).length]]);
    table("requests",["阶段","请求队列","开始 s","收到首批 ms","有效 KiB","耗时 ms","协议","连接 ID","结果"],
      r.requests.map(x=>[labels[x.phase],x.lane,ms(x.start/1000),ms(x.first),ms(x.bytes/1024),ms(x.duration),protocolLabel(x.protocol),x.connection || "—",x.redistributed ? "剩余数据重新分配" : x.ended || x.error || "完成"]));
  }
}

const historyKey="speedlab-speed-recent-v1";
const settingsKey="speedlab-speed-settings-v1";
const testFields=["mode","transport","workers","amount","chunk","upload-chunk","duration","timeout","interval","upload"];
const settingLimits={workers:"max_workers",amount:"max_mib_per_direction",
  duration:"max_duration_seconds","upload-chunk":"max_upload_chunk_mib"};

function saveTestSettings() {
  const fields=Object.fromEntries(testFields.map(id=>{
    const input=$(id);
    if(input.type==="checkbox") return [id,input.checked];
    if(input.type==="number") return [id,input.valueAsNumber];
    return [id,input.value];
  }));
  try {localStorage.setItem(settingsKey,JSON.stringify(fields));} catch(e) {}
}

function restoreTestSettings() {
  let saved;
  try {saved=JSON.parse(localStorage.getItem(settingsKey));} catch(e) {}
  if(!saved || typeof saved!=="object" || Array.isArray(saved)) {
    // The monitoring feature already saved the settings of recent tests.
    try {
      const history=JSON.parse(localStorage.getItem("speedlab-monitor-history-v1"));
      const settings=history.find(run=>run?.test?.settings)?.test.settings;
      if(settings) {
        const parallel=history.find(run=>["parallel","timed"].includes(run?.test?.settings?.mode));
        saved={mode:settings.mode,transport:settings.transport,
          workers:settings.mode==="single"?parallel?.test.settings.workers:settings.workers,
          amount:settings.bytes/MiB,chunk:settings.chunk/MiB,"upload-chunk":settings.uploadChunk/MiB,
          duration:settings.duration,timeout:settings.timeout/1000,interval:settings.interval,upload:settings.upload};
      }
    } catch(e) {}
  }
  const restored={};
  for(const id of testFields) {
    const input=$(id), value=saved?.[id];
    if(input.type==="checkbox") {
      if(typeof value==="boolean") input.checked=value;
    } else if(input.type==="number" && Number.isFinite(value)) {
      const initial=input.value;
      input.value=String(value);
      if(input.validity.valid) restored[id]=input.value;
      else input.value=initial;
    } else if(input.tagName==="SELECT" && [...input.options].some(o=>o.value===value)) {
      input.value=value;
    }
  }
  return restored;
}

function recentRuns(item) {
  let rows=[];
  try {
    const saved=JSON.parse(localStorage.getItem(historyKey) || "[]");
    if (Array.isArray(saved)) rows=saved.filter(row=>Array.isArray(row)&&row.length===10).slice(0,8);
  } catch(e) {}
  if (item) {
    rows.unshift(item);
    rows=rows.slice(0,8);
    try { localStorage.setItem(historyKey,JSON.stringify(rows)); } catch(e) {}
  }
  table("recent",["时间","模式","实际协议","下载 MiB","均速 Mbps","耗时秒","用过的连接","末 ¼ Mbps","负载 P95 ms","结束条件"],rows);
}

function remember(r) {
  const down=r.phases.down;
  if (!down || !down.bytes) return;
  const connections=new Set(r.requests.filter(x=>x.phase==="down"&&x.bytes).map(x=>x.connection).filter(Boolean));
  const version=[...new Set(r.requests.filter(x=>x.phase==="down"&&x.bytes).map(x=>x.protocol).filter(Boolean))].map(protocolLabel).join("、");
  const p95=latency(r.pings,"down")[1];
  recentRuns([new Date(r.startedAt).toLocaleString(),modeNames[r.settings.mode]||r.settings.mode,
    version || protocolLabel(r.negotiated),ms(down.bytes/MiB),ms(down.mbps),ms(down.duration/1000),
    connections.size || "—",paceBands(down)[3][0],p95,down.stopReason]);
}

function wait(ms, signal) {
  return new Promise((resolve,reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {signal.removeEventListener("abort",cancel); resolve();},ms);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort",cancel,{once:true});
  });
}

async function probes(r, signal) {
  const ws=new MeasurementSocket("latency");
  let socketReady=false, seq=0;
  try { await ws.opened(AbortSignal.any([signal,AbortSignal.timeout(4500)])); socketReady=true; }
  catch(e) { ws.close(); }
  try { while (!signal.aborted) {
    const start = performance.now(), phase = r.phase;
    let rtt = null, error = null;
    const transport = socketReady ? "独立 WebSocket" : "HTTP 请求";
    try {
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(2400)]);
      if (socketReady) {
        const id=String(++seq);
        ws.send(id);
        while (await ws.read(deadline)!==id) {}
      } else {
        const response = await request("ping", {signal:deadline});
        await response.arrayBuffer();
      }
      rtt = performance.now()-start;
    } catch(e) { error = e.message; }
    if (signal.aborted) break;
    r.pings.push({phase,t:start-r.start,rtt,error,transport});
    if (ws.failure) socketReady=false;
    await wait(Math.max(30,r.settings.interval-(performance.now()-start)),signal).catch(()=>{});
  } } finally { ws.close(); }
}

async function phaseTransfer(r, token, phase, signal) {
  const {bytes,effectiveWorkers:workers,chunk,timeout,mode,duration,transport} = r.settings;
  const viaSocket=transport==="ws";
  const local = new AbortController(), cutoff=AbortSignal.timeout(duration*1000);
  const runSignal = AbortSignal.any([signal,local.signal,cutoff]);
  const single = mode==="single" && phase==="down";
  const points=[];
  let unassigned = bytes, delivered = 0;
  const pending = [];
  const active = new Map();
  const sockets = new Map();
  const receivedLanes = new Set();
  const payload = phase === "up" ? new Uint8Array(Math.min(bytes,r.settings.uploadChunk)) : null;
  const maxChunk=single ? bytes :
    Math.min(payload?.length ?? chunk, Math.max(524288,Math.ceil(bytes/workers)));
  if (payload) for (let i=0;i<payload.length;i+=65536) crypto.getRandomValues(payload.subarray(i,i+65536));
  const start = performance.now();
  let last = start, lastBytes = 0;
  function sample() {
    const now = performance.now();
    if (now-last < 150) return;
    const receiving=receivedLanes.size;
    points.push({time:now-start,bytes:delivered,active:active.size,receiving});
    r.speeds.push({phase,t:now-r.start,mbps:(delivered-lastBytes)*8/(now-last)/1000,active:active.size,receiving});
    receivedLanes.clear();
    last=now;lastBytes=delivered;
    $("message").textContent = labels[phase]+" "+(delivered/MiB).toFixed(1)+" / "+bytes/MiB+" MiB";
    render(r);
  }
  const tick = setInterval(sample,1000);
  let fatal;
  async function worker(lane) {
    while (!runSignal.aborted) {
      let part = pending.shift();
      if (!part) {
        if (!unassigned) {
          if (payload || single || active.size === 0) return;
          // Completed bytes stay in the total when a slow tail is reassigned.
          const candidate = active.size === 1 ? [...active.values()][0] : null;
          if (candidate && !candidate.controller.signal.aborted && candidate.part.retries < 2 &&
              candidate.part.size-candidate.entry.bytes >= 768*1024 && performance.now()-candidate.sent >= 2000 &&
              performance.now()-candidate.entry.lastByte >= 900) {
            candidate.entry.redistributed = true;
            candidate.controller.abort();
          }
          await wait(140,runSignal).catch(()=>{});
          continue;
        }
        const size = single || mode==="timed" || unassigned>=maxChunk
          ? Math.min(unassigned,maxChunk)
          : Math.min(unassigned,maxChunk,Math.max(524288,Math.ceil(unassigned/workers)));
        unassigned -= size;
        part = {size,retries:0};
      }
      const sent = performance.now();
      const entry = {phase,lane,start:sent-r.start,bytes:0,first:null,lastByte:sent};
      const path = phase+"?r="+r.requests.length;
      r.requests.push(entry);
      const controller = new AbortController();
      active.set(lane,{part,entry,controller,sent});
      const deadline = AbortSignal.any([runSignal,controller.signal]);
      let stalled;
      const arm = () => {
        clearTimeout(stalled);
        stalled=setTimeout(()=>controller.abort(Error("无数据停顿超时")),timeout);
      };
      const progress = size => {
        entry.first ??= performance.now()-sent;
        entry.lastByte=performance.now();
        entry.bytes+=size; delivered+=size;
        receivedLanes.add(lane);
        arm();
      };
      try {
        if (viaSocket) {
          let socket=sockets.get(lane);
          if (!socket) {
            const ws=new MeasurementSocket("ws?run="+encodeURIComponent(token)+"&lane="+lane);
            socket={ws};
            sockets.set(lane,socket);
            const connect=AbortSignal.any([deadline,AbortSignal.timeout(Math.max(25000,timeout))]);
            await ws.opened(connect);
            socket.ready=JSON.parse(await ws.read(connect));
          }
          entry.protocol="WebSocket / "+socket.ready.protocol;
          entry.connection=socket.ready.ready;
          arm();
          await socketChunk(socket.ws,phase,part.size,payload,progress,deadline);
          if (entry.bytes!==part.size) throw Error("WebSocket 字节数不符");
          continue;
        }
        arm();
        const response = await request(path, {method:"POST",signal:deadline,
          headers:{"X-Speed-Run":token,"X-Speed-Bytes":String(part.size),"X-Speed-Lane":String(lane),"X-Speed-Require":r.negotiated},
          body:payload ? payload.subarray(0,part.size) : undefined});
        entry.protocol=response.headers.get("X-Speed-Protocol");
        entry.connection=response.headers.get("X-Speed-Connection");
        arm();
        if (payload) {
          if ((await response.json()).bytes !== part.size) throw Error("上传确认字节数不符");
          progress(part.size);
        } else {
          const reader = response.body.getReader();
          for (;;) {
            const value = await reader.read();
            if (value.done) break;
            progress(value.value.byteLength);
          }
          if (entry.bytes !== part.size) throw Error("下载字节数不符");
        }
      } catch(e) {
        if (viaSocket) {
          sockets.get(lane)?.ws.close();
          sockets.delete(lane);
        }
        if (mode==="timed" && cutoff.aborted && !signal.aborted) entry.ended="达到设定时长";
        else if (signal.aborted) entry.ended="手动停止";
        else entry.error = e.message;
        const remaining = part.size-entry.bytes;
        if (e.message==="HTTP 421") {
          fatal=Error("浏览器中途切换了协议，已停止测速并保留此前的数据。");
          local.abort(fatal);
        } else if (!runSignal.aborted && remaining>0 && part.retries<2) {
          // Keep already received bytes and put the missing portion back into
          // the shared queue. Small pieces trim the tail after a slow request.
          const smaller = Math.ceil(remaining/2);
          pending.push({size:smaller,retries:part.retries+1});
          if (remaining>smaller) pending.push({size:remaining-smaller,retries:part.retries+1});
          if (e.message === "HTTP 429") await wait(300,runSignal).catch(()=>{});
        } else if (!runSignal.aborted) {
          fatal = e;
          local.abort(e);
        }
      } finally {
        clearTimeout(stalled);
        active.delete(lane);
        delete entry.lastByte;
        entry.duration = performance.now()-sent;
        entry.protocol ||= performance.getEntriesByName(location.origin+"/measure/"+path).at(-1)?.nextHopProtocol || "";
      }
    }
  }
  try { await Promise.all(Array.from({length:single?1:workers},(_,i)=>worker(i+1))); }
  finally {
    for (const socket of sockets.values()) socket.ws.close();
    clearInterval(tick);sample();
    const elapsed = performance.now()-start;
    points.push({time:elapsed,bytes:delivered,active:null,receiving:null});
    const stopReason=delivered===bytes ? "达到目标流量" : cutoff.aborted ? "达到时长" : signal.aborted ? "手动停止" : "传输失败";
    r.phases[phase] = {bytes:delivered,duration:elapsed,mbps:delivered*8/elapsed/1000,complete:delivered===bytes,points,stopReason};
  }
  if (fatal) throw fatal;
  if (cutoff.aborted && !signal.aborted && mode==="timed") return;
  if (cutoff.aborted && !signal.aborted) throw Error("达到时长上限，已保留部分结果");
  runSignal.throwIfAborted();
  if (delivered!==bytes) throw Error(labels[phase]+"未达到目标字节数");
}

function lockUI(value) {
  for (const input of $("controls").querySelectorAll("input,select,button[type=submit]")) input.disabled = value;
  $("stop").disabled = !value; $("page-only").disabled = value; $("server-only").disabled = value;
  if (!value) $("mode").onchange();
}

$("controls").addEventListener("submit",async event => {
  event.preventDefault();
  if (running || pageBusy) return;
  const mode=$("mode").value;
  const passive=mode==="stability";
  const settings = {mode,transport:$("transport").value,workers:passive?0:mode==="single"?1:$("workers").valueAsNumber,bytes:passive?0:Math.round($("amount").valueAsNumber*MiB),
    chunk:passive?0:mode==="single"?Math.round($("amount").valueAsNumber*MiB):Math.round($("chunk").valueAsNumber*MiB),timeout:passive?0:$("timeout").valueAsNumber*1000,
    uploadChunk:passive||!$("upload").checked?0:Math.round($("upload-chunk").valueAsNumber*MiB),
    duration:$("duration").valueAsNumber,interval:$("interval").valueAsNumber,upload:mode!=="stability"&&$("upload").checked};
  if (settings.bytes>policy.max_mib_per_direction*MiB || settings.workers>policy.max_workers ||
      settings.duration>policy.max_duration_seconds || (settings.upload&&settings.uploadChunk>policy.max_upload_chunk_mib*MiB)) {
    $("message").textContent="参数超出页面显示的服务端配额。";
    return;
  }
  saveTestSettings();
  performance.clearResourceTimings();
  performance.setResourceTimingBufferSize(2500);
  running = new AbortController();
  const signal = running.signal;
  lockUI(true);
  $("transport-result").textContent=mode==="stability"?"仅探测延迟":"正在确认";
  $("server-note").textContent="";
  $("export").disabled = true;
  let token;
  const probeControl = new AbortController();
  const r = {settings,start:performance.now(),startedAt:new Date().toISOString(),phase:"idle",pings:[],speeds:[],phases:{},requests:[],page:{current:currentPage},server:{}};
  results = r;
  serverMonitor.begin(r);
  const tick = setInterval(()=>render(r),800);
  let monitor, telemetry;
  try {
    r.server.monitor.config=await serverMonitor.config(signal).catch(()=>null);
    signal.throwIfAborted();
    telemetry=serverMonitor.collect(r,AbortSignal.any([signal,probeControl.signal]),()=>token);
    if (mode==="stability") {
      $("message").textContent="测量空载稳定性";
      monitor=probes(r,AbortSignal.any([signal,probeControl.signal]));
      await wait(settings.duration*1000,signal);
      $("message").textContent="测试完成";
      return;
    }
    $("message").textContent="确认传输协议";
    r.negotiated=await negotiate(settings.transport,signal);
    settings.effectiveWorkers=r.negotiated==="http/1.1" ? Math.min(settings.workers,6) : settings.workers;
    const protocolText=protocolLabel(r.negotiated);
    $("transport-result").textContent=protocolText+" · "+settings.effectiveWorkers+" 路请求"
      +(settings.effectiveWorkers<settings.workers?"（HTTP/1.1 下限制在 6 路）":"");
    $("message").textContent = "测量网页加载";
    r.page.sample = await webpage(signal).catch(e => {r.page.error=e.message;return null;});
    signal.throwIfAborted();
    showPages(r.page.sample);
    r.server.before = await snapshot(signal,r.negotiated==="h3").catch(e=>{r.server.beforeError=e.message;return null;});
    showServer(r.server.before);
    $("message").textContent = "测量空载往返";
    monitor = probes(r,AbortSignal.any([signal,probeControl.signal]));
    await wait(5500,signal);
    token = (await (await request("run", {method:"POST",signal,headers:{"Content-Type":"application/json"},
      body:JSON.stringify({bytes:settings.bytes,count:settings.effectiveWorkers,duration:settings.duration})})).json()).token;
    r.phase = "down";
    await phaseTransfer(r,token,"down",signal);
    if (settings.upload) {
      r.phase = "up";
      await phaseTransfer(r,token,"up",signal);
    }
    r.phase = "recovery";
    $("message").textContent = "测量停止后延迟";
    await wait(2500,signal);
    r.server.after = await snapshot(signal,r.negotiated==="h3").catch(e=>{r.server.afterError=e.message;return null;});
    $("message").textContent = "测试完成";
  } catch(e) {
    r.error = signal.aborted ? "已停止" : e.message;
    $("message").textContent = r.error;
    if (!r.negotiated && mode!=="stability") $("transport-result").textContent="本轮未建立数据传输";
  } finally {
    probeControl.abort(); clearInterval(tick);
    await Promise.all([monitor,telemetry]);
    if (token) await request("end",{method:"POST",body:token,signal:AbortSignal.timeout(2500)}).catch(()=>{});
    if (!signal.aborted && Object.keys(r.phases).length && !r.server.after && !r.server.afterError) {
      r.server.after=await snapshot(signal,r.negotiated==="h3").catch(e=>{r.server.afterError=e.message;return null;});
    }
    showServer(r.server.before,r.server.after);
    if (r.negotiated==="ws") {
      const version=r.requests.find(entry=>entry.protocol)?.protocol;
      if (version) $("transport-result").textContent=protocolLabel(version)+" · "+settings.effectiveWorkers+" 路请求";
    }
    $("server-note").textContent=[r.server.beforeError&&"测试前采样失败："+r.server.beforeError,
      r.server.afterError&&"测试后采样失败："+r.server.afterError].filter(Boolean).join(" · ");
    render(r,true);
    const m=r.server.monitor;
    const finalConfig=await serverMonitor.config(new AbortController().signal).catch(()=>null);
    m.endRevision=finalConfig?.revision??null;
    const revisions=["revision","policyRevision","routeGeneration"];
    m.changed=revisions.some(k=>m.config?.[k]!=null&&finalConfig?.[k]!=null&&m.config[k]!==finalConfig[k]);
    m.policyUnchecked=revisions.slice(1).some(k=>m.config?.[k]==null || finalConfig?.[k]==null);
    if(m.changed) m.endConfig=finalConfig;
    if(finalConfig) m.endCounters={copyId:finalConfig.copyId,copyBytes:finalConfig.copyBytes,txBytes:finalConfig.txBytes};
    serverMonitor.finish(r);
    remember(r);
    $("export").disabled = false;
    running = null; lockUI(false);
  }
});

$("stop").onclick = () => running?.abort();
$("page-only").onclick = async () => {
  if (running || pageBusy) return;
  pageBusy = true; $("page-only").disabled = true;
  try {
    const measurement = await webpage(new AbortController().signal);
    showPages(measurement);
    if (results) results.page.sample = measurement;
  } catch(e) { $("message").textContent=e.message; }
  finally { pageBusy=false; $("page-only").disabled=false; }
};
$("server-only").onclick = async () => {
  $("server-only").disabled = true;
  try { showServer(await snapshot(new AbortController().signal)); }
  catch(e) { $("server").textContent=e.message; }
  finally { $("server-only").disabled=Boolean(running); }
};
$("export").onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(results,null,2)],{type:"application/json"}));
  const a = document.createElement("a");
  a.href=url; a.download="vps-speed-"+results.startedAt.replace(/[:.]/g,"-")+".json";
  a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
window.addEventListener("resize",()=>{if(results)render(results);});
window.addEventListener("load",()=>setTimeout(()=>{
  currentPage=navTiming(window);
  showPages(results?.page.sample);
},0));
showPages();
serverMonitor.init();
recentRuns();
const restoredSettings=restoreTestSettings();
$("upload").addEventListener("change",()=>$("mode").onchange());
$("controls").addEventListener("change",()=>{
  if(!running && [...$("controls").elements].every(input=>!input.willValidate || input.validity.valid))saveTestSettings();
});
$("controls").addEventListener("invalid",event=>{
  const advanced=event.target.closest("details");
  if(advanced)advanced.open=true;
},true);
fetch("/limits.json",{cache:"no-store"}).then(r=>r.json()).then(c=>{
  policy={...policy,...c};
  for(const [id,key] of Object.entries(settingLimits)) {
    const input=$(id), max=policy[key];
    if(!running && input.value===restoredSettings[id] &&
       Number.isFinite(max) && max>=Number(input.min) && input.valueAsNumber>max) input.value=String(max);
  }
  $("policy").textContent=`服务端配额 · 每方向 ${policy.max_mib_per_direction} MiB · ${policy.max_workers} 个请求 · ${policy.max_duration_seconds} 秒 · 单个上传块 ${policy.max_upload_chunk_mib} MiB。浏览器可能排队处理部分并发请求。`;
}).catch(()=>{});
$("mode").onchange=()=>{
  const mode=$("mode").value;
  const transfer=mode!=="stability", single=mode==="single";
  const visibility={workers:transfer&&!single,amount:transfer,chunk:transfer&&!single,timeout:transfer,
    upload:transfer,"upload-chunk":transfer&&$("upload").checked,transport:transfer};
  for(const [id,visible] of Object.entries(visibility)){
    $(id).closest("label").hidden=!visible;
    $(id).disabled=!visible||!!running;
  }
  $("duration-label").textContent=mode==="stability"?"观察时长（秒）":mode==="timed"?"每方向测试时长（秒）":"每方向最长时长（秒）";
  $("amount-label").textContent=mode==="timed"?"每方向流量预算（MiB）":"每方向数据量（MiB）";
  $("transport").onchange();
};
$("transport").onchange=()=>{
  $("transport-help").textContent=$("mode").value==="stability"
    ?"空载稳定性只测往返延迟和抖动，优先使用独立 WebSocket 探针。"
    :protocolHelp[$("transport").value];
};
$("mode").onchange();
