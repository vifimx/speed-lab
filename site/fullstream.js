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
  const gate=node("div");gate.id="fullstream-gate";
  const daemonFields=node("div");daemonFields.id="fullstream-daemon";
  const impact=node("p","","tuning-help");
  impact.id="fullstream-rule-impact";
  const preview=node("button","查看线路规则与匹配结果");preview.type="button";
  preview.id="fullstream-rule-preview";
  const routeLink=node("div","","fullstream-routes");routeLink.append(impact,preview);
  block.append(info,gate,base,daemonFields,routeLink,traffic);
  const inputs=new Map();
  const modes={fixed:"固定份数",auto:"自动调节",original:"仅复制首段"};
  const draftsByMode=new Map();
  let editingMode, routeImpact;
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
    el.id = id==="mode" ? "fullstream-strategy" : "fullstream-" + id;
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
      if (["factor","minimum","channels","fq_limit","sample_ms","sparse_ms","min_segments","down_windows","rtt_percent"].includes(id)) el.min = "1";
      if(id.endsWith("_bp"))el.max="100";
    }
    const meta = node("small", "", "tuning-meta");
    meta.id = el.id + "-values";
    left.append(label, node("code", id), help);
    right.append(el, meta);
    row.append(left,right);
    box.append(row);
    inputs.set(id, {el,meta,scale,read:id==="probe"?()=>Number(el.value):undefined});
  }
  field(base,"mode","发包模式","份数包含原包。切换时先生成草稿，本页分别保留固定和自动已编辑的份数。保存后才会应用到服务器。","");
  const strategy=inputs.get("mode").el;
  const options=node("div");base.append(options);
  field(options,"probe","自动策略","实时反馈会独立调整普通包、重传包的份数与副本间隔。两种兼容策略使用手动间隔表，适合复现旧配置。","");
  field(options,"minimum","普通包最低份数","没有线路起点时由此起步。排队、窗口受限等保护条件可临时降到 1 份。","建议起测 1 份。");
  field(options,"factor","普通包固定份数","1 份只发原包。重传设为跟随时，TCP 判定需要重传仍会再发一次。拥塞控制和发包节奏继续按服务器当前配置运行。先比较 1、2 份，再用同样大小的下载判断扩大范围的收益。","");
  field(options,"rt_retry_minimum","重传包最低份数","实时策略中，常规观测窗口的重传包下限。排队保护及并发上限可进一步降档。","建议起测 1 份。");
  inputs.get("rt_retry_minimum").el.min="1";
  field(options,"retrans_factor","重传包固定份数","固定模式或兼容策略填 0，重传跟随普通包。实时策略填 0，共用普通包上限，两类包仍分开调节。","");
  field(queue,"channels","网卡收发队列对数","网卡支持的 combined channels。在 mq 布局下影响可用的发送队列，单条流通常仍固定在一个队列。改变队列数可能短暂影响现有传输。","以设备当前值为基线。");
  field(queue,"fq_limit","fq 单流队列容量（包）","每个 fq 叶队列允许单条流等待的 skb 数，包含延时副本。过小可能使副本入队失败，过大可增加排队。网卡 txqueuelen 管理接口队列，守护设置中的 qdisc 开关负责检查队列类型。","可从 512 开始。");
  const queueInfo = node("p","","tuning-help");
  inputs.get("fq_limit").meta.after(queueInfo);
  const profiles = group("副本发送间隔",options);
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
        (isRealtime(mode,data.live.probe,data)?"实时模式独立计算间隔":"兼容自动升到此档时使用") : "备用档";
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
  const bounds=group("自动间隔与并发上限",options);
  for(const [id,title,hint,scale] of [
    ["rt_data_gap_min_us","普通包相邻副本间隔下限（ms）","填 0 允许立即发送。受整串 RTT 预算和间隔上限约束。",1000],
    ["rt_data_gap_max_us","普通包相邻副本间隔上限（ms）","留空继承参考延时，填 0 同时发送，可填更长间隔。线路起点也受此上限约束。",1000],
    ["rt_retry_gap_min_us","重传包相邻副本间隔下限（ms）","可与普通包分别设置。需立即补发时可从 0 起测。",1000],
    ["rt_retry_gap_max_us","重传包相邻副本间隔上限（ms）","可与普通包分别设置。填 0 同时发送，留空继承参考延时。",1000],
    ["rt_train_rtt_pct","一串副本最多占 RTT（%）","RTT 可用时，从原包到最后一份的总间隔还受这一预算限制。建议起测 25%。",1],
    ["rt_parallel_data_cap","多连接时普通包份数上限","填 0 共用普通包全局上限。并发流已在占用带宽时，可从 1 份起测。",1],
    ["rt_parallel_retry_cap","多连接时重传包份数上限","填 0 共用重传包全局上限。建议起测 2 份，实际份数随确认进度和损失情况调整。",1],
    ["rt_up_gain_pct","接受加倍的最低速度增益（%）","试加一份后，确认速度的提升需要满足此门槛和流量成本条件。默认 5%。",1]
  ]){
    field(bounds,id,title,hint,"",scale);
    const input=inputs.get(id).el;
    if(id.endsWith("_us"))input.max="4294967.294";
    if(id.endsWith("_max_us")){input.required=false;input.placeholder="继承参考延时";}
    if(id.endsWith("_pct")){input.max="100";input.min=id==="rt_train_rtt_pct"?"1":"0";}
  }
  const rangeWarning=node("p","","tuning-help");
  rangeWarning.setAttribute("role","status");
  bounds.insertBefore(rangeWarning,bounds.children[1]);
  const auto=group("观察窗口与保护条件",options);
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
    if (value == null) return id.includes("gap") ? "跟随参考延时" : "未设置";
    if (id.endsWith("_cap") && value===0) return "共用全局上限";
    const unit = (["factor","minimum","retrans_factor","rt_retry_minimum"].includes(id) || id.endsWith("_cap")) ? " 份" : id === "channels" ? " 对" : id === "fq_limit" ? " 包" :
      id.endsWith("_us") || id.endsWith("_ms") ? " ms" :
      id.endsWith("_bp") || id.endsWith("_pct") || id === "rtt_percent" ? "%" :
      id === "min_segments" ? " 段" : id === "down_windows" ? " 个窗口" : "";
    return value / scale + unit;
  }
  function isRealtime(mode,probe,state=latest) {
    // Older attachments force real-time feedback when auto routing is armed.
    return mode==="auto" && (probe===2 || (!state?.rt_options_supported && (state?.routes_auto??state?.routes_enabled)));
  }
  function showField(id, visible){
    inputs.get(id).el.closest(".tuning-row").hidden=!visible;
  }
  const modeValues=["factor","retrans_factor"];
  function remember(mode){
    if(mode==="auto" || mode==="fixed")
      draftsByMode.set(mode,modeValues.map(id=>inputs.get(id).el.value));
  }
  strategy.addEventListener("change",()=>{
    if(!latest || editingMode===strategy.value)return;
    remember(editingMode);
    const mode=strategy.value;
    if(mode!=="original"){
      const autoMax=Math.min(latest.max_factor,Math.max(2,Number(inputs.get("minimum").el.value)||1));
      const retryMin=Number(inputs.get("rt_retry_minimum").el.value)||1;
      const defaults=mode==="auto"?[autoMax,retryMin>autoMax?retryMin:0]:[1,0];
      const pair=draftsByMode.get(mode)??defaults;
      modeValues.forEach((id,i)=>inputs.get(id).el.value=pair[i]);
      if(mode==="auto" && !draftsByMode.has(mode) && latest.live.mode!=="auto"){
        if(latest.realtime_supported)inputs.get("probe").el.value="2";
        else if(inputs.get("probe").el.value==="2")inputs.get("probe").el.value="0";
      }
      schedule.choose(Math.max(1,Number(pair[0]),Number(pair[1])));
    }
    editingMode=mode;
    updateForm();
    strategy.dispatchEvent(new Event("input",{bubbles:true}));
  });
  function updateForm(){
    if(!latest)return;
    const mode=strategy.value, automatic=mode==="auto";
    const factor=Number(inputs.get("factor").el.value), retry=Number(inputs.get("retrans_factor").el.value);
    const probe=Number(inputs.get("probe").el.value), live=isRealtime(mode,probe);
    options.hidden=mode==="original";
    showField("probe",automatic);
    showField("minimum",automatic);
    showField("rt_retry_minimum",live && latest.rt_options_supported);
    auto.hidden=!automatic;
    bounds.hidden=!live || !latest.rt_options_supported;
    const routesForFixed=mode==="fixed" && (routeImpact?.draft.fixed ?? latest.routes_fixed ?? latest.routes_enabled);
    profiles.hidden=mode==="original" || live || (Math.max(factor,retry)<=1 && !routesForFixed);
    if(!profiles.hidden)schedule.setContext(mode,factor,retry,Number(inputs.get("minimum").el.value),!!routesForFixed);
    const chosen=Number(schedule.el.value);
    for(const n of [2,3,4])showField("gap"+n+"_us",n===chosen);
    const delay=document.getElementById("tune-redundancy-delay_ms");
    if(delay){
      const row=delay.closest(".tuning-row");
      row.hidden=mode==="fixed" && Math.max(factor,retry)<=1 && !routesForFixed;
      delay.disabled=row.hidden;
    }
    const first=document.getElementById("tune-redundancy-first_kib");
    if(first){
      const row=first.closest(".tuning-row");
      row.hidden=mode!=="original";
      first.disabled=row.hidden;
    }
    for(const input of base.querySelectorAll("input,select"))input.disabled=!!input.closest("[hidden]");
    for(const [id,r] of inputs){
      if(!r.meta || id==="schedules" || !(id in latest.live))continue;
      const v=latest.live[id], p=latest.live, rt=isRealtime(p.mode,p.probe);
      let active="运行值", value=format(id,v,r.scale);
      if(id.startsWith("gap") && v==null)value+="（"+gapUs(latest,Number(id[3]))/1000+" ms）";
      if(id.startsWith("rt_") && !rt || (id==="probe" || id==="minimum" || auto.contains(r.el)) && p.mode!=="auto" ||
        (id==="factor" || id==="retrans_factor") && p.mode==="original")active="线上备用";
      else if((id==="factor" || id==="retrans_factor") && mode!==p.mode)active="线上"+(p.mode==="fixed"?"固定份数":rt || id==="factor"?"自动上限":"固定重传份数");
      const meta=active+"　"+value+"\n已保存　"+format(id,latest.saved[id],r.scale);
      if(r.meta.textContent!==meta)r.meta.textContent=meta;
    }
    if(!bounds.hidden){
      const draft=context(), warnings=[];
      for(const [type,name] of [["data","普通包"],["retry","重传包"]]){
        const p=draft.live, min=p["rt_"+type+"_gap_min_us"], max=p["rt_"+type+"_gap_max_us"];
        if(min>(max??draft.reference_us))warnings.push(max==null?
          name+"下限高于参考延时，实际间隔最多 "+draft.reference_us/1000+" ms。需要更长时请填写上限。":name+"间隔下限高于上限，请调整后保存。");
      }
      rangeWarning.textContent=warnings.join(" ");
      rangeWarning.hidden=!warnings.length;
    }
    const option=Array.from(inputs.get("probe").el.options).find(o=>o.value==="2");
    option.disabled=!latest.realtime_supported;
    inputs.get("factor").el.closest(".tuning-row").querySelector("label").textContent=(automatic?"普通包最高份数":"普通包固定份数")+"（1～"+latest.max_factor+"）";
    inputs.get("retrans_factor").el.closest(".tuning-row").querySelector("label").textContent=live?"重传包最高份数（0 共用普通包上限）":"重传包固定份数（0 跟随普通包）";
  }
  base.addEventListener("input",updateForm);
  function values(){
    const result={...latest?.live};
    for(const [id,r] of inputs){
      if(!latest || !(id in latest.live))continue;
      const profile=id==="schedules" || /^gap[234]_us$/.test(id);
      const hidden=profile?profiles.hidden:r.el.disabled;
      result[id]=hidden?latest.live[id]:r.read?r.read():id==="mode"?r.el.value:
        r.el.value===""?null:Math.round(r.el.valueAsNumber*r.scale);
    }
    return result;
  }
  function context(){
    if(!latest)return null;
    const gate=document.getElementById("tune-redundancy-enabled"), delay=document.getElementById("tune-redundancy-delay_ms");
    return {...latest,live:values(),enabled:gate?gate.value==="true":latest.enabled,
      reference_us:delay && !delay.disabled && delay.value!==""?Number(delay.value)*1000:latest.reference_us};
  }
  function showImpact(ruleState){
    if(!latest)return;
    const describe=(p,enabled,counts)=>{
      if(!enabled)return "冗余总开关已关";
      if(p.mode==="original")return "仅复制首段，线路规则停用";
      const scoped=counts?counts[p.mode]>0:(latest["routes_"+p.mode]??latest.routes_enabled);
      if(p.mode==="auto" && !isRealtime(p.mode,p.probe))return "兼容自动策略使用全局配置，线路规则停用";
      const defaults=p.mode==="fixed"?"普通 "+p.factor+" 份，重传 "+(p.retrans_factor||p.factor)+" 份":
        "普通 "+p.minimum+"～"+p.factor+" 份，重传 "+(p.rt_retry_minimum??1)+"～"+(p.retrans_factor||p.factor)+" 份";
      if(!scoped)return defaults+"，使用全局"+(p.mode==="fixed"?"固定值":"自动起点");
      const tally=counts?counts[p.mode]+" 条":"已启用";
      return defaults+"，"+tally+"线路规则可"+(p.mode==="fixed"?"覆盖新连接的固定值":"为新连接指定自动起点");
    };
    if((routeImpact?.draft.fixed??0)!==(ruleState?.draft.fixed??0)){
      routeImpact=ruleState;
      updateForm();
    }else routeImpact=ruleState;
    const actual=describe(latest.live,latest.enabled,ruleState?.saved);
    const d=context(), planned=describe(d.live,d.enabled,ruleState?.draft);
    const editing=actual!==planned || ruleState?.dirty || latest.live.mode!==d.live.mode;
    impact.textContent="线上　"+actual+(editing?"\n当前草稿　"+planned:"");
  }
  function changed() {
    if (!latest) return [];
    const draft = values();
    return Array.from(inputs).filter(([id,r]) => id in draft && ((!r.el.disabled && r.el.validity.badInput) || (r.equals ? !r.equals(draft[id],r.base) : draft[id] !== r.base)));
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
      if(!(id in data.live))continue;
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
      if (["factor","minimum","retrans_factor","rt_retry_minimum","rt_parallel_data_cap","rt_parallel_retry_cap"].includes(id)) r.el.max=String(data.max_factor);
      if (id==="channels" && data.max_channels) r.el.max=String(data.max_channels);
      if (r.refreshGap) r.refreshGap(data);
    }
    const {mode,factor} = data.live;
    schedule.sync(data,!keep);
    gapIntro.textContent = "参考延时 "+data.reference_us/1000+" ms。线路规则指定的固定间隔优先于本档逐包设置。";
    const details = ["参考延时 "+data.reference_us/1000+" ms"];
    if (!data.enabled) details.unshift("总开关已关，冗余策略暂停");
    else if (isRealtime(mode,data.live.probe)) details.unshift("普通包与重传包分别试探，按确认速度和流量调整");
    else if (mode === "auto") details.unshift("兼容自动模式 · 重传"+(data.live.retrans_factor?"固定 "+data.live.retrans_factor+" 份":"随普通包"));
    else if (mode === "fixed") {
      details.unshift("普通数据发 "+factor+" 份，重传"+(data.live.retrans_factor?"发 "+data.live.retrans_factor+" 份":"跟随普通数据"));
    }
    const scoped=mode==="fixed"?(data.routes_fixed??data.routes_enabled):isRealtime(mode,data.live.probe,data)&&(data.routes_auto??data.routes_enabled);
    headline.textContent = summary(data)+(scoped?" · 默认":"");
    info.textContent = details.join(" · ")+" · "+new Date().toLocaleTimeString()+" 读取";
    queueValue.textContent = "fq 单流 "+data.live.fq_limit+" 包";
    queueInfo.textContent = data.queues+" 个配置的 fq 叶队列，每队列总容量 "+data.fq_max+" 包。网卡"+(data.max_channels?"当前 "+data.live.channels+" 对，最多 "+data.max_channels+" 对。":"未报告可调队列数。");
    for (const {el} of inputs.values()) el.disabled=false;
    inputs.get("channels").el.disabled=!data.max_channels;
    strategy.disabled=false;
    if(!keep){editingMode=mode;remember(mode);}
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
    const span=delta?"最近 "+Math.round(data.level_clock-previous.level_clock)+" 秒":"累计观测";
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
      if(reset || (latest && !changed().length && latest.revision!==data.revision))draftsByMode.clear();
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
      if(draft.mode==="auto" && !(draft.low_bp<=draft.two_bp && draft.two_bp<draft.three_bp && draft.three_bp<draft.four_bp))
        throw Error("请按递增顺序填写四项重传比例门槛。回落门槛可以与试加门槛相同。");
      if(draft.mode==="auto" && draft.sample_ms>draft.sparse_ms)throw Error("稀疏流复核间隔至少应等于最短评估间隔。");
      if(draft.mode==="auto" && draft.minimum>draft.factor) throw Error("自动最低倍数不能超过总倍数上限。");
      if(isRealtime(draft.mode,draft.probe) && latest.rt_options_supported){
        if(draft.rt_retry_minimum>(draft.retrans_factor||draft.factor))throw Error("重传包最低份数不能超过重传包上限。");
        for(const [type,name] of [["data","普通包"],["retry","重传包"]]){
          const min=draft["rt_"+type+"_gap_min_us"],max=draft["rt_"+type+"_gap_max_us"];
          if(max!=null && min>max)throw Error(name+"间隔下限不能超过上限。");
        }
      }
      if(Object.values(draft).some(Number.isNaN))throw Error("请检查自定义发送间隔。");
      const response=await api(endpoint,{method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":key},body:JSON.stringify({revision,values:draft})});
      render(response,true);
    } catch(err) {
      if (err.status===409) conflict=true;
      throw err;
    }
  }
  return {refresh,apply,changed,updateForm,showImpact,draft:context,current:()=>latest,blocked:()=>changed().length && (conflict||stale)};
};
