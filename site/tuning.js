(() => {
  const panel = document.getElementById("server-tuning");
  const form = document.getElementById("tuning-form");
  const status = document.getElementById("tuning-status");
  const save = document.getElementById("tuning-save");
  const controls = new Map();
  const groups = new Map();
  let latest, revision, busy = false, conflict = false, timer;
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
    return [...controls].filter(([,r])=>!same(read(r),r.base));
  }
  function feedback() {
    const rows=changes();
    save.disabled=busy || conflict || !rows.length;
    if (conflict) status.textContent="服务器配置已变化。草稿已保留，请记录修改后重新载入。";
    else if (rows.length) status.textContent=rows.length+" 项待保存。"+((rows.some(([,r])=>r.f.apply==="restart") || (rows.some(([k])=>k.startsWith("retransmit_dscp.")) && !read(controls.get("retransmit_dscp.enabled")) && read(controls.get("retransmit_dscp.dscp_value"))>0))?"应用时将重载 Skyline；等待现有连接排空可能需要约 1 分钟。":"");
    else status.textContent="当前没有待保存修改。";
  }
  function createRow(k,f,data) {
    let g=groups.get(f.category);
    if (!g) {
      g=el("details",undefined,"tuning-group");g.append(el("summary",f.category));
      groups.set(f.category,g);document.getElementById("tuning-groups").append(g);
    }
    const row=el("div",undefined,"tuning-row"), left=el("div"), right=el("div");
    const label=el("label",f.label), help=el("p",f.help,"tuning-help");
    const id="tune-"+k.replaceAll(".","-");label.htmlFor=id;
    left.append(label,el("code",k),help);
    const description = [help];
    for (const [title, value] of [["建议起测值", f.baseline], ["何时调整", f.advice]]) {
      if (!value) continue;
      const line = el("p", undefined, "tuning-help");
      line.append(el("strong", title + "　"), document.createTextNode(value));
      left.append(line);
      description.push(line);
    }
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
    right.append(input,meta);row.append(left,right);g.append(row);
    const entry={f,input,meta};controls.set(k,entry);return entry;
  }
  function render(data,reset) {
    const dirty=changes().length>0;
    if (!dirty || reset) {revision=data.revision;conflict=false;}
    else if (revision!==data.revision) conflict=true;
    latest=data;
    for(const [k,f] of Object.entries(data.fields)){
      const r=controls.get(k) || createRow(k,f,data);
      if(!dirty || reset){
        r.base=f.kind==="optional"?data.saved[k]:data.live[k];
        if(f.kind==="modules") for(const o of r.input.options)o.selected=r.base.includes(o.value);
        else r.input.value=r.base==null?"":Array.isArray(r.base)?r.base.join(" "):String(r.base);
      }
      r.meta.textContent="运行 "+show(data.live[k])+" · 已保存 "+show(data.saved[k]);
    }
    const stats=data.rto_stats||{};
    document.getElementById("tuning-info").textContent="内核 "+data.kernel+" · Skyline "+(data.enabled?"运行中":"已停用")+" · RACK hook "+(data.hook?"可用":"缺失，early-loss 仅观测")+" · RTO 下限应用/拒绝 "+(stats.applied??0)+"/"+(stats.rejected??0)+" · "+new Date(data.time*1000).toLocaleTimeString()+" 更新，展开时每 15 秒刷新。";
    feedback();
  }
  async function api(options={}){
    const res=await fetch("/settings-api/skyline",{cache:"no-store",credentials:"same-origin",...options});
    if(!res.headers.get("Content-Type")?.includes("application/json"))throw Error("请重新解锁测速站后刷新。");
    const data=await res.json();
    if(!res.ok){if(res.status===409) conflict=true;throw Error(data.error||"请求失败");}
    return data;
  }
  async function refresh(reset=false){
    if(busy||!panel.open||document.hidden)return;
    busy=true;
    try{render(await api(),reset);}catch(e){status.textContent=e.message;}
    finally{busy=false;save.disabled=conflict||!changes().length;}
  }
  form.before(el("p","建议起测值用于对照。输入框显示可编辑值，下方列出运行值和已保存值。自测时固定协议、并发数和下载量，每次只改一项。RTT 是往返时间，P95 表示约 95% 的延迟样本低于或等于该值。","tuning-note"));
  panel.addEventListener("toggle",()=>{
    clearInterval(timer);
    if(panel.open){refresh();timer=setInterval(refresh,15000);}
  });
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh();});
  document.getElementById("tuning-refresh").onclick=()=>{
    if(!changes().length||confirm("放弃未保存的编辑并读取最新配置？"))refresh(true);
  };
  form.addEventListener("input",feedback);
  form.addEventListener("submit",async e=>{
    e.preventDefault();
    if(busy||conflict||!latest)return;
    const edits=Object.fromEntries(changes().map(([k,r])=>[k,read(r)]));
    if(!Object.keys(edits).length)return;
    const key=document.getElementById("tuning-key");
    if(!key.value){status.textContent="请输入管理密钥。";key.focus();return;}
    busy=true;save.disabled=true;status.textContent="正在校验、应用并核对运行值…";
    for(const {input} of controls.values())input.disabled=true;
    try {
      const data=await api({method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":key.value},body:JSON.stringify({revision,changes:edits})});
      render(data,true);status.textContent="已保存并核对服务器运行值。";
    } catch(err){status.textContent=err.message;}
    finally{busy=false;for(const {input} of controls.values())input.disabled=false;save.disabled=conflict||!changes().length;}
  });
})();
