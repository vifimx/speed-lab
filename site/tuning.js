document.addEventListener("DOMContentLoaded", () => {
  const panel = document.getElementById("server-tuning");
  const form = document.getElementById("tuning-form");
  const status = document.getElementById("tuning-status");
  const save = document.getElementById("tuning-save");
  const key = document.getElementById("tuning-key");
  window.addEventListener("pageshow", e=>{if(!e.persisted)key.value="";});
  const controls = new Map();
  const groups = new Map();
  let latest, revision, busy = false, conflict = false, stale = false, timer;
  const container=document.getElementById("tuning-groups");
  const advanced=el("details",undefined,"tuning-group");advanced.id="advanced-server-settings";
  advanced.append(el("summary","高级服务器与网卡参数"));container.append(advanced);
  function groupFor(category) {
    if (!groups.has(category)) {
      const group = el("details",undefined,"tuning-group");
      group.append(el("summary",category));
      groups.set(category,group);
      if(category==="TCP 发包策略" || category==="地区、运营商与时段")container.insertBefore(group,advanced);
      else advanced.append(group);
    }
    return groups.get(category);
  }
  const copies=window.createFullstreamSettings(groupFor,api);
  const routes=window.createRouteSettings(groupFor("地区、运营商与时段"),api,feedback,copies.current,copies.draft);
  document.getElementById("fullstream-rule-preview").onclick=()=>routes.openPreview().catch(err=>{status.textContent=err.message;});
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const show = v => v == null ? "系统管理" : Array.isArray(v) ? v.join(" ") : typeof v === "boolean" ? (v ? "开启" : "关闭") : String(v);
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function read(row) {
    const {input, f} = row;
    if (f.kind === "bool") return input.value === "true";
    if (f.kind === "modules") return [...input.selectedOptions].map(o=>o.value);
    if (f.kind === "cc") return input.value;
    const val=input.value.trim();
    if (val === "") return f.kind === "optional" ? null : undefined;
    if (f.kind === "triple") return val.split(/\s+/).map(Number);
    return Number(val);
  }
  function changes() {
    return [...controls].filter(([,r])=>!r.input.disabled && !same(read(r),r.base));
  }
  function feedback() {
    copies.showImpact(routes.impact());
    routes.modeChanged?.();
    const rows=changes();
    const editedInputs=[...rows.map(([,r])=>r.input),...copies.changed().map(([,r])=>r.el)];
    const count=editedInputs.length+Number(routes.dirty());
    const editedRows=new Set(editedInputs.map(input=>input.closest(".tuning-row")));
    for(const row of form.querySelectorAll(".tuning-row"))row.classList.toggle("is-edited",editedRows.has(row));
    for(const group of groups.values()){
      const pending=editedInputs.filter(input=>group.contains(input)).length+Number(routes.dirty()&&group===groups.get("地区、运营商与时段"));
      const summary=group.querySelector("summary");
      let note=summary.querySelector(".tuning-pending");
      if(pending){
        if(!note){note=el("small",undefined,"tuning-pending");summary.append(note);}
        note.textContent=pending+" 项待保存";
      }else if(note)note.remove();
    }
    const blocked=(rows.length && (conflict||stale)) || copies.blocked() || routes.blocked();
    save.disabled=busy || Boolean(blocked) || !count;
    if (blocked) status.textContent="服务器配置已变化。草稿已保留，请记录修改后重新载入。";
    else if (count) status.textContent=count+" 项待保存。"+((rows.some(([,r])=>r.f.apply==="restart") || (rows.some(([k])=>k.startsWith("retransmit_dscp.")) && !read(controls.get("retransmit_dscp.enabled")) && read(controls.get("retransmit_dscp.dscp_value"))>0))?"应用时将重载 Skyline；等待现有连接排空可能需要约 1 分钟。":"");
    else status.textContent="当前没有待保存修改。";
  }
  function createRow(k,f,data) {
    const g=k==="redundancy.enabled"?document.getElementById("fullstream-gate"):
      k.startsWith("redundancy.")?document.getElementById("fullstream-daemon"):groupFor(f.category);
    const row=el("div",undefined,"tuning-row"), left=el("div"), right=el("div");
    const label=el("label",f.label), help=el("p",f.help,"tuning-help");
    const id="tune-"+k.replaceAll(".","-");label.htmlFor=id;
    left.append(label,el("code",k),help);
    const description = [help];
    const advice=el("details",undefined,"tuning-advice");
    advice.append(el("summary","调试建议"));
    for (const [title, value] of [["建议起测值", f.baseline], ["何时调整", f.advice]]) {
      if (!value) continue;
      const line = el("p", undefined, "tuning-help");
      line.append(el("strong", title + "　"), document.createTextNode(value));
      advice.append(line);
      description.push(line);
    }
    if (advice.children.length>1)left.append(advice);
    if (f.apply==="restart") left.append(el("small","保存时重载 Skyline","tuning-help"));
    const pick=["bool","cc","modules","bit"].includes(f.kind);
    const input=el(pick?"select":"input");input.id=id;
    input.setAttribute("aria-describedby", description.map((node, index) => {
      node.id = id + "-help-" + index;
      return node.id;
    }).join(" "));
    if (pick) {
      const vals=f.kind==="cc"?data.algorithms:f.kind==="modules"?data.modules:f.kind==="bool"?[true,false]:[0,1];
      input.multiple=f.kind==="modules";
      for (const v of vals) input.add(new Option(show(v),String(v)));
    } else {
      input.type=f.kind==="triple"?"text":"number";
      if(input.type==="number"){input.min="0";input.step=f.kind==="float"?"any":"1";}
      input.required=f.kind!=="optional";
      if(k==="nic.mtu"){input.min=data.limits.min_mtu;input.max=data.limits.max_mtu;}
      if(k==="nic.ring_rx" || k==="nic.ring_tx") input.max=data.limits[f.name];
    }
    const meta=el("small",undefined,"tuning-meta");
    meta.id=id+"-values";
    input.setAttribute("aria-describedby",input.getAttribute("aria-describedby")+" "+meta.id);
    right.append(input,meta);row.append(left,right);g.append(row);
    const entry={f,input,meta};controls.set(k,entry);return entry;
  }
  function render(data,reset) {
    const dirty=changes().length>0;
    if (!dirty || reset) {revision=data.revision;conflict=false;}
    else if (revision!==data.revision) conflict=true;
    latest=data;stale=false;
    for(const [k,f] of Object.entries(data.fields)){
      const r=controls.get(k) || createRow(k,f,data);
      if(!dirty || reset){
        r.base=f.kind==="optional"?data.saved[k]:data.live[k];
        if(f.kind==="modules") for(const o of r.input.options)o.selected=r.base.includes(o.value);
        else r.input.value=r.base==null?"":Array.isArray(r.base)?r.base.join(" "):String(r.base);
      }
      r.meta.textContent="运行值　"+show(data.live[k])+"\n已保存　"+show(data.saved[k]);
    }
    copies.updateForm();
    const stats=data.rto_stats||{};
    document.getElementById("tuning-info").textContent="内核 "+data.kernel+" · Skyline "+(data.enabled?"运行中":"已停用")+" · RACK hook "+(data.hook?"可用":"缺失，early-loss 仅观测")+" · RTO 下限应用/拒绝 "+(stats.applied??0)+"/"+(stats.rejected??0)+" · "+new Date(data.time*1000).toLocaleTimeString()+" 更新，展开时每 15 秒刷新。";

  }
  async function api(path,options={}){
    const res=await fetch(path,{cache:"no-store",credentials:"same-origin",...options});
    if(!res.headers.get("Content-Type")?.includes("application/json"))throw Error("请重新解锁测速站后刷新。");
    const data=await res.json();
    if(!res.ok){const error=Error(data.error||"请求失败");error.status=res.status;throw error;}
    return data;
  }
  async function refresh(reset=false){
    if(busy||!panel.open||document.hidden)return;
    busy=true;save.disabled=true;
    if(reset) form.inert=true;
    const normal=api("/settings-api/skyline").then(data=>render(data,reset)).catch(e=>{
      stale=true;
      const info=document.getElementById("tuning-info");
      if(!info.textContent.startsWith("读取失败"))info.textContent=latest?"读取失败，上次读取："+info.textContent:"读取失败："+e.message;
      throw e;
    });
    const outcomes=await Promise.allSettled([normal,copies.refresh(reset),routes.refresh(reset)]);
    busy=false;form.inert=false;feedback();
    const errors=outcomes.flatMap((result,index)=>result.status==="rejected"?[(["Skyline","冗余与 fq","线路规则"][index])+"读取失败："+result.reason.message]:[]);
    if(errors.length)status.textContent=errors.join("；");
  }

  panel.addEventListener("toggle",()=>{
    clearInterval(timer);
    if(panel.open){refresh();timer=setInterval(()=>refresh(),15000);}
  });
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh();});
  document.getElementById("tuning-refresh").onclick=()=>{
    if(!(changes().length+copies.changed().length+Number(routes.dirty()))||confirm("放弃未保存的编辑并读取最新配置？"))refresh(true);
  };
  form.addEventListener("input",e=>{
    if(e.target.id==="tune-redundancy-delay_ms")copies.updateForm();
    feedback();
  });
  form.addEventListener("invalid",e=>{
    for(let group=e.target.closest("details");group;group=group.parentElement?.closest("details"))group.open=true;
  },true);
  form.addEventListener("submit",async e=>{
    e.preventDefault();
    if(busy||save.disabled)return;
    const edits=Object.fromEntries(changes().map(([k,r])=>[k,read(r)]));
    if(!key.value){status.textContent="请输入管理密钥。";key.focus();return;}
    busy=true;save.disabled=true;form.inert=true;
    let applied="";
    status.textContent="正在应用并核对运行值…";
    try {
      if(copies.changed().length){
        await copies.apply(key.value);
        applied="冗余与 fq 的修改已保存。";
      }
      if(Object.keys(edits).length){
        try {
          const data=await api("/settings-api/skyline",{method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":key.value},body:JSON.stringify({revision,changes:edits})});
          render(data,true);
        }catch(err){if(err.status===409)conflict=true;throw err;}
      }
      const routingChanged=routes.dirty();
      if(routingChanged){
        if(Object.keys(edits).length)applied+=" Skyline 参数已保存。";
        await routes.apply(key.value);
      }
      feedback();
      status.textContent="已保存并核对服务器运行值。";
      if(routingChanged || ("redundancy.enabled" in edits || "redundancy.delay_ms" in edits || Object.keys(edits).some(k=>controls.get(k)?.f.apply==="restart"))) {
        try {await copies.refresh(false);}
        catch {status.textContent+=" 全程冗余状态暂未刷新。";}
      }
    } catch(err){status.textContent=applied+"保存未完成："+err.message;}
    finally{
      busy=false;form.inert=false;
      save.disabled=Boolean((changes().length&&(conflict||stale)) || copies.blocked() || routes.blocked() || !(changes().length+copies.changed().length+Number(routes.dirty())));
    }
  });
}, {once:true});
