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
  const traffic=node("p","","tuning-note");
  traffic.id="fullstream-traffic";
  block.append(info,traffic,base);
  const inputs = new Map();
  const modes = {original:"原版首段", fixed:"全程固定", auto:"按连接自动升降", joint:"按线路联合学习"};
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
    const el = node(id === "mode" || id === "probe" ? "select" : "input");
    el.id = "fullstream-" + id;
    el.disabled = true;
    label.htmlFor = el.id;
    help.id = el.id + "-help";
    el.setAttribute("aria-describedby", help.id + " " + el.id + "-values");
    if (id === "mode") {
      for (const [value, text] of Object.entries(modes)) el.add(new Option(text,value));
    } else if (id === "probe") {
      el.add(new Option("按重传比例升降","0"));
      el.add(new Option("探测相邻倍率的确认吞吐","1"));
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
  field(base,"mode","冗余模式","首段沿用 Skyline 设置。固定模式作用于符合条件的整条 TCP 数据流。自动模式按连接观察重传及 RTT。","");
  field(base,"factor","总倍数（含原包）","固定模式指定倍数，按连接升降模式指定上限。联合学习使用下方四组候选。1 表示数据包只发一份。","可以从 3 与 4 对照。");
  field(base,"minimum","自动模式的最低倍数","新连接从这里起步。可与上限相同。遇到排队、样本太少或本地副本失败，保护机制仍可降到一倍。","先用 2 或 3 作对照。");
  field(base,"retrans_factor","重传数据包总倍数","0 表示跟随普通数据，1 表示重传只发一份。指定其他倍数时会使用该档独立的副本间隔。自动模式的保护机制优先。","先用 0 建立基线，再单独提高一档比较。");
  field(queue,"channels","网卡收发队列对数","网卡支持的 combined channels。在 mq 布局下影响可用的发送队列，单条流通常仍固定在一个队列。改变队列数可能短暂影响现有传输。","以设备当前值为基线。");
  field(queue,"fq_limit","fq 单流队列容量（包）","每个 fq 叶队列允许单条流等待的 skb 数，包含延时副本。过小可能使副本入队失败，过大可增加排队。网卡 txqueuelen 管理接口队列，守护设置中的 qdisc 开关负责检查队列类型。","可从 512 开始。");
  const queueInfo = node("p","","tuning-help");
  inputs.get("fq_limit").meta.after(queueInfo);
  const profiles = group("逐副本间隔与 RTT 叠加");
  const schedule = window.createCopySchedule(profiles,node,n=>{
    const legacy=inputs.get("gap"+n+"_us");
    return legacy?.read() ?? inheritedUs(latest?.reference_us ?? 0,n);
  });
  inputs.set("schedules",schedule);
  for (const id of ["factor","minimum","retrans_factor"])
    inputs.get(id).el.addEventListener("input",e=>schedule.choose(e.target.valueAsNumber,true));
  const learning=window.createJointSettings(group("按线路联合学习与记录"),node,api);
  inputs.set("learning",learning);
  const gaps = group("2～4 倍的基础间隔");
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
  const auto = group("自动模式的升降倍规则");
  const autoState = node("small", "", "tuning-summary-value");
  auto.querySelector("summary").append(autoState);
  field(auto,"probe","自动调节算法","吞吐探测按已确认的 TCP 字节比较相邻倍率，观察至少 4 个平滑 RTT；只有比上一档快 5% 以上才保留试探档。重传比例参与选择试探方向。","可用固定倍数作对照。");
  for (const [id,title,hint,def,scale] of [
    ["low_bp","回落至一倍的重传比例（%）","低于此值时目标设为一倍，中间迟滞区保持当前倍数。","默认 1%。",100],
    ["two_bp","两倍门槛（%）","重传增量占发送段增量达到门槛时，目标至少两倍。","默认 2%。",100],
    ["three_bp","三倍门槛（%）","达到门槛时，目标至少三倍。","默认 8%。",100],
    ["four_bp","四倍门槛（%）","达到门槛时目标四倍，之后每增加 4 个百分点，目标再加一倍，最高到自动上限。","默认 16%。",100],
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
    if (factor < 2) return 0;
    if (factor === 2) return reference;
    const gap = Math.floor(reference / (factor*(factor-1)/2));
    return gap >= 1000 ? Math.floor(gap / 1000) * 1000 : gap;
  }
  function format(id, value, scale) {
    if (id === "mode") return modes[value] ?? "未知";
    if (id === "probe") return value ? "探测确认吞吐" : "按重传比例";
    if (id === "retrans_factor" && value === 0) return "跟随普通数据";
    if (value == null) return id.startsWith("gap") ? "跟随参考延时" : "未设置";
    const unit = ["factor","minimum","retrans_factor"].includes(id) ? " 倍" : id === "channels" ? " 对" : id === "fq_limit" ? " 包" :
      id.endsWith("_us") || id.endsWith("_ms") ? " ms" :
      id.endsWith("_bp") || id === "rtt_percent" ? "%" :
      id === "min_segments" ? " 段" : id === "down_windows" ? " 个窗口" : "";
    return value / scale + unit;
  }
  function values() {
    const result = {};
    for (const [id,{el,scale,read}] of inputs) {
      if(id==="learning" && !latest?.live.learning)continue;
      result[id] = read ? read() : id === "mode" ? el.value : el.value === "" ? null : Math.round(el.valueAsNumber * scale);
    }
    return result;
  }
  function changed() {
    if (!latest) return [];
    const draft = values();
    return Array.from(inputs).filter(([id,r]) => r.el.validity.badInput || (r.equals ? !r.equals(draft[id],r.base) : draft[id] !== r.base));
  }
  function summary(data) {
    const {mode,factor,minimum} = data.live;
    const policy = !data.enabled ? "冗余关闭" : mode === "fixed" ? "固定 "+factor+" 倍" :
      mode === "joint" ? "按线路联合学习" : mode === "auto" ? "自动 · "+minimum+"～"+factor+" 倍" : "首段冗余";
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
      if (id === "schedules" || id === "learning") {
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
    inputs.get("mode").el.querySelector('option[value="joint"]').disabled=!data.joint_supported;
    schedule.sync(data,!keep);
    learning.sync(data,!keep);
    gapIntro.textContent = "这三档支持统一的基础间隔。逐副本设置可覆盖基础间隔并叠加 RTT。当前参考延时 "+data.reference_us/1000+" ms。";
    autoState.textContent = data.enabled && mode === "auto" ? "当前已启用" : "切换到自动模式并开启冗余后生效";
    const details = ["参考延时 "+data.reference_us/1000+" ms"];
    if (!data.enabled) details.unshift("总开关已关，冗余策略暂停");
    else if (mode === "joint") details.unshift("普通与重传独立学习，展开联合学习查看实际使用值");
    else if (mode === "auto") details.unshift("每条 TCP 连接独立升降倍数");
    else if (mode === "fixed" && factor > 1) {
      details.unshift("普通数据发 "+factor+" 份，重传"+(data.live.retrans_factor?"发 "+data.live.retrans_factor+" 份":"跟随普通数据"));
    }
    headline.textContent = summary(data);
    info.textContent = details.join(" · ")+" · "+new Date().toLocaleTimeString()+" 读取";
    queueValue.textContent = "fq 单流 "+data.live.fq_limit+" 包";
    queueInfo.textContent = data.queues+" 个配置的 fq 叶队列，每队列总容量 "+data.fq_max+" 包。网卡"+(data.max_channels?"当前 "+data.live.channels+" 对，最多 "+data.max_channels+" 对。":"未报告可调队列数。");
    for (const {el} of inputs.values()) el.disabled=false;
    inputs.get("channels").el.disabled=!data.max_channels;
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
      if(!schedule.valid()) throw Error("请检查各倍率的间隔和 RTT 比例，包含其他倍率中尚未保存的修改。");
      if(draft.mode==="auto" && draft.minimum>draft.factor) throw Error("自动最低倍数不能超过总倍数上限。");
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
