"use strict";
window.createFullstreamSettings = function(groupFor, api) {
  const block = groupFor("全程 TCP 冗余");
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
  block.append(info,base);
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
  function group(name) {
    const box = node("details", "", "tuning-group");
    box.append(node("summary", name));
    base.append(box);
    return box;
  }
  function field(box, id, title, hint, fallback, scale = 1) {
    const row = node("div", "", "tuning-row");
    const left = node("div"), right = node("div");
    const label = node("label", title);
    const help = node("p", [hint,fallback].filter(Boolean).join(" "), "tuning-help");
    const el = node(id === "mode" ? "select" : "input");
    el.id = "fullstream-" + id;
    el.disabled = true;
    label.htmlFor = el.id;
    help.id = el.id + "-help";
    el.setAttribute("aria-describedby", help.id + " " + el.id + "-values");
    if (id === "mode") {
      for (const [value, text] of Object.entries(modes)) el.add(new Option(text,value));
    } else {
      el.type = "number"; el.min = "0"; el.step = String(1 / scale);
      el.required = true;
      if (id === "factor") { el.min = "1"; el.max = "4"; }
    }
    const meta = node("small", "", "tuning-meta");
    meta.id = el.id + "-values";
    left.append(label, node("code", id), help);
    right.append(el, meta);
    row.append(left,right);
    box.append(row);
    inputs.set(id, {el,meta,scale});
  }
  field(base,"mode","冗余模式","首段沿用 Skyline 设置。固定模式作用于符合条件的整条 TCP 数据流。自动模式按连接观察重传及 RTT。","");
  field(base,"factor","总倍数（含原包）","固定模式指定倍数，自动模式指定上限。1 表示数据包只发一份。","可以从 3 与 4 对照。");
  field(queue,"fq_limit","fq 单流队列容量（包）","每个 fq 叶队列允许单条流等待的 skb 数，包含延时副本。过小可能使副本入队失败，过大可增加排队。网卡 txqueuelen 管理接口队列，守护设置中的 qdisc 开关负责检查队列类型。","可从 512 开始。");
  const queueInfo = node("p","","tuning-help");
  inputs.get("fq_limit").meta.after(queueInfo);
  const gaps = group("副本发送间隔");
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
      caption.textContent=valid ? "本档发送预览 · 相对原包" : "请输入大于 0 的间隔，最小步长 0.001 ms。";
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
  const auto = group("自动模式的升降倍规则");
  const autoState = node("small", "", "tuning-summary-value");
  auto.querySelector("summary").append(autoState);
  for (const [id,title,hint,def,scale] of [
    ["low_bp","回落至一倍的重传比例（%）","低于此值时目标设为一倍，中间迟滞区保持当前倍数。","默认 1%。",100],
    ["two_bp","两倍门槛（%）","重传增量占发送段增量达到门槛时，目标至少两倍。","默认 2%。",100],
    ["three_bp","三倍门槛（%）","达到门槛时，目标至少三倍。","默认 8%。",100],
    ["four_bp","四倍门槛（%）","达到门槛且上限允许时，目标四倍。每个窗口最多升一级。","默认 16%。",100],
    ["sample_ms","最短评估间隔（ms）","每条连接有数据发出时评估。时间和段数都满足才更新。","默认 1000 ms。"],
    ["sparse_ms","稀疏流复核间隔（ms）","到期仍不满足最少段数，直接回落至一倍。","默认 4000 ms。"],
    ["min_segments","最少发送段数","每个评估窗口内至少观察多少个 TCP 数据段。","默认 16 段。"],
    ["down_windows","降一级所需窗口数","连续低于当前等级的窗口达到此数才降一级。排队或本地失败可直接回落。","默认 3 个。"],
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
    if (factor === 2) return reference;
    const gap = Math.floor(reference / (factor === 3 ? 3 : 6));
    return gap >= 1000 ? Math.floor(gap / 1000) * 1000 : gap;
  }
  function format(id, value, scale) {
    if (id === "mode") return modes[value] ?? "未知";
    if (value == null) return id.startsWith("gap") ? "跟随参考延时" : "未设置";
    const unit = id === "factor" ? " 倍" : id === "fq_limit" ? " 包" :
      id.endsWith("_us") || id.endsWith("_ms") ? " ms" :
      id.endsWith("_bp") || id === "rtt_percent" ? "%" :
      id === "min_segments" ? " 段" : id === "down_windows" ? " 个窗口" : "";
    return value / scale + unit;
  }
  function values() {
    const result = {};
    for (const [id,{el,scale,read}] of inputs)
      result[id] = read ? read() : id === "mode" ? el.value : el.value === "" ? null : Math.round(el.valueAsNumber * scale);
    return result;
  }
  function changed() {
    if (!latest) return [];
    const draft = values();
    return Array.from(inputs).filter(([id,r]) => r.el.validity.badInput || draft[id] !== r.base);
  }
  function summary(data) {
    const {mode,factor} = data.live;
    const policy = !data.enabled ? "冗余关闭" : mode === "fixed" ? "固定 "+factor+" 倍" :
      mode === "auto" ? "自动 · 上限 "+factor+" 倍" : "首段冗余";
    return policy;
  }

  function render(data, reset) {
    const keep = latest && changed().length && !reset;
    if (!keep) { revision = data.revision; conflict = false; }
    else if (revision !== data.revision) conflict = true;
    latest = data;
    stale = false;
    for (const [id,r] of inputs) {
      const value = data.live[id];
      if (!keep) {
        r.base = value;
        if (r.display) r.display(value);
        else r.el.value = value == null ? "" : id === "mode" ? value : value/r.scale;
      }
      if (id === "fq_limit") r.el.max = String(data.fq_max);
      if (r.refreshGap) r.refreshGap(data);
      let live = format(id,value,r.scale);
      if (id.startsWith("gap") && value == null) live += "（"+gapUs(data,Number(id[3]))/1000+" ms）";
      r.meta.textContent = "运行值　"+live+"\n已保存　"+format(id,data.saved[id],r.scale);
    }
    const {mode,factor} = data.live;
    gapIntro.textContent = "每档独立。固定模式只需调整数据包当前使用的一档。跟随当前 "+data.reference_us/1000+" ms 参考延时会自动换算；立即发送会把该档所有副本安排在 0 ms。";
    autoState.textContent = data.enabled && mode === "auto" ? "当前已启用" : "切换到自动模式并开启冗余后生效";
    const details = ["参考延时 "+data.reference_us/1000+" ms"];
    if (!data.enabled) details.unshift("总开关已关，冗余策略暂停");
    else if (mode === "auto") details.unshift("每条 TCP 连接独立升降倍数");
    else if (mode === "fixed" && factor > 1) {
      const offsets = Array.from({length:factor-1},(_,i)=>(i+1)*gapUs(data,factor)/1000);
      details.unshift("副本计划在原包后 "+offsets.join(" / ")+" ms 发出");
    }
    headline.textContent = summary(data);
    info.textContent = details.join(" · ")+" · "+new Date().toLocaleTimeString()+" 读取";
    queueValue.textContent = "fq 单流 "+data.live.fq_limit+" 包";
    queueInfo.textContent = data.queues+" 个 fq 叶队列，每队列总容量 "+data.fq_max+" 包。";
    for (const {el} of inputs.values()) el.disabled=false;
  }

  async function refresh(reset) {
    try {
      render(await api(endpoint),reset);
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
      if(Object.values(draft).some(Number.isNaN))throw Error("请检查自定义发送间隔。");
      const response=await api(endpoint,{method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":key},body:JSON.stringify({revision,values:draft})});
      render(response,true);
    } catch(err) {
      if (err.status===409) conflict=true;
      throw err;
    }
  }
  return {refresh,apply,changed,blocked:()=>changed().length && (conflict||stale)};
};
