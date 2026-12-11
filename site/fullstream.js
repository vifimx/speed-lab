"use strict";
(() => {
  const panel = document.getElementById("server-tuning");
  if (!panel) return;
  const block = document.createElement("details");
  block.innerHTML = '<summary>全程 TCP 冗余与 fq 队列</summary><form><p class="tuning-note" data-info aria-live="polite"></p><div data-fields></div><div class="tuning-actions"><label>管理密钥<input type="password" autocomplete="off" data-key></label><button type="submit">保存并应用</button><button type="button" data-read>重新载入</button></div><p role="status" data-status></p></form>';
  panel.querySelector("form").before(block);
  const $ = sel => block.querySelector(sel);
  const endpoint = "/settings-api/skyline?view=multicopy";
  const inputs = new Map();
  let revision, dirty = false, busy = false;
  const group = (name, parent) => {
    const box = document.createElement("details");
    const title = document.createElement("summary");
    title.textContent = name;
    box.append(title);
    parent.append(box);
    return box;
  };
  const base = $("[data-fields]");
  const gaps = group("副本发送间隔", base);
  const auto = group("自动模式的升降倍规则", base);
  function field(box, id, title, hint, fallback, scale = 1) {
    const label = document.createElement("label");
    label.style.cssText = "display:block;margin:.75rem 0";
    const el = document.createElement(id === "mode" ? "select" : "input");
    if (id === "mode") {
      for (const [value, text] of Object.entries({original:"原版首段",fixed:"全程固定",auto:"按连接自动升降"})) el.add(new Option(text,value));
    } else {
      el.type = "number"; el.min = "0"; el.step = String(1 / scale);
      el.required = !id.startsWith("gap");
      if (id === "factor") { el.min = "1"; el.max = "4"; }
      if (id.startsWith("gap")) el.placeholder = "自动换算";
    }
    const small = document.createElement("small");
    small.style.cssText = "display:block;opacity:.82";
    small.textContent = hint + " " + fallback;
    label.append(document.createTextNode(title + " "), el, small);
    box.append(label); inputs.set(id, {el,scale});
  }
  field(base,"mode","冗余模式","首段沿用 Skyline 设置。固定模式作用于符合条件的整条 TCP 数据流。自动模式按连接观察重传及 RTT。","");
  field(base,"factor","总倍数（含原包）","固定模式指定倍数，自动模式指定上限。1 表示数据包只发一份。","可以从 3 与 4 对照。");
  field(base,"fq_limit","fq 单流队列容量（包）","每个 fq 叶队列允许单条流等待的 skb 数，包含延时副本。过小可能使副本入队失败，过大可增加排队。","可从 512 开始。");
  [2,3,4].forEach(n=>field(gaps,"gap"+n+"_us",n+" 倍相邻副本间隔（ms）","留空跟随 Skyline 的冗余延时，填 0 为立即发送。副本依次在间隔的 1、2、3 倍发出，按总倍数取需要的份数。","参考延时 10 ms 时默认分别取 10、3、1 ms。",1000));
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
  function show(data) {
    revision = data.revision;
    for (const [id,{el,scale}] of inputs) {
      const value = data.live[id];
      el.value = value == null ? "" : id === "mode" ? value : value/scale;
      if (id === "fq_limit") el.max = String(data.fq_max);
    }
    const different = Object.keys(data.live).filter(k=>data.live[k] !== data.saved[k]);
    $("[data-info]").textContent = "Skyline 冗余总开关" + (data.enabled ? "已开启" : "已关闭（当前不会复制数据）") + " · 参考延时 " + data.reference_us/1000 + " ms · " + data.queues + " 个 fq 叶队列 · 每队列总容量 " + data.fq_max + " 包 · " + (different.length ? "与持久值不同的项："+different.join("、") : "运行值与持久值一致");
    dirty = false;
  }
  async function sync(save=false) {
    if (busy || (save && !revision)) return;
    busy = true;
    const status = $("[data-status]");
    try {
      const options = {cache:"no-store"};
      if (save) {
        const values = {};
        for (const [id,{el,scale}] of inputs) values[id] = id==="mode" ? el.value : el.value==="" ? null : Math.round(Number(el.value)*scale);
        Object.assign(options,{method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":$("[data-key]").value},body:JSON.stringify({revision,values})});
      }
      const res = await fetch(endpoint, options);
      const data = await res.json();
      if (!res.ok) throw Error(data.error || res.status);
      if (!save && dirty) return;
      show(data);
      status.textContent = save ? "已应用，已核对运行值与持久值。" : "";
      if (save) $("[data-key]").value="";
    } catch(e) { status.textContent = "操作未完成 · "+e.message; }
    finally { busy=false; }
  }
  base.addEventListener("input",()=>{dirty=true;});
  $("form").onsubmit=e=>{e.preventDefault();sync(true);};
  $("[data-read]").onclick=()=>{dirty=false;sync();};
  let timer;
  const visible = () => block.open && panel.open && !document.hidden;
  function refresh() {
    clearInterval(timer);
    if (visible()) {
      if (!dirty) sync();
      timer=setInterval(()=>{if (!dirty && visible()) sync();},15000);
    }
  }
  block.addEventListener("toggle",refresh);panel.addEventListener("toggle",refresh);document.addEventListener("visibilitychange",refresh);
})();
