"use strict";
window.createJointSettings = function(box,node,api) {
  const fields=new Map();
  const state=node("p","","tuning-note"), active=node("div");
  box.append(node("p","算法按单流与并发分别记分。优先复用同线路、相近时段、速度与重传水平的高分配置，用折扣 UCB 探索相邻候选。均速和低速表现取自新确认的有效数据。","tuning-help"),state,active);
  const axes=["data_factors","retry_factors","data_gaps_ms","retry_gaps_ms"];
  const fieldspec=[
    ["data_factors","普通包份数","含原包，范围 1～32 倍。输入一组整数，如 3,4,5，每次从中选一档。"],
    ["retry_factors","重传包份数","范围 1～32 倍，单独用于 TCP 已发送过的数据。可试 3,5,6。"],
    ["data_gaps_ms","普通包相邻间隔（ms）","范围 0～1000 ms，可精确到 0.001 ms。例如 1,3,5。5 份、3 ms 表示计划在 0、3、6、9、12 ms 发送。"],
    ["retry_gaps_ms","重传包相邻间隔（ms）","范围 0～1000 ms，与普通包独立。即使份数相同也可设置不同间隔。只填一个值即可固定此项。"],
    ["epoch_s","每次评价时长（秒）","4～300，建议从 8 开始。窗口越长，短期波动影响越小。"],
    ["exploration_pct","尝试相邻配置的机会（%）","0～100，默认 15。设 0 会选已有记录中表现好的配置。"],
    ["floor_weight_pct","低速表现权重（%）","默认 15。其余权重给均速。低速表现使用本窗口每秒有效吞吐的 P10。"],
    ["small_window_mib","单连接接收窗分档线（MiB）","默认 9。低于或等于此值时，与大接收窗分开学习。看的是服务器收到的窗口通告。"],
    ["recovery_windows","保护后的观察窗口数","默认 2。发生新的保护后，在候选范围内暂用较保守的组合；0 表示省略额外观察期。内核退避仍然生效。"],
    ["half_life_h","历史样本权重减半时间（小时）","默认 12。时长越短，越容易跟随线路近期变化。"],
    ["time_block_h","时段分组宽度（小时）","1～24，默认每 3 小时一组。同行为时段的记录权重更高。"],
    ["timezone","时段使用的时区","例如 Asia/Shanghai。"],
    ["retention_days","历史保留天数","0～3650，默认 7。设 0 会清除学习记录并停止写入，沿用候选中的起始配置。"],
    ["keep_rules","按线路覆盖保留天数（可选）","每行填写 IP 标识 | 地区 | 运营商 | 天数。空项表示任意，例如 | | 中国电信 | 30。精确 IP 优先，其次按条件数，同等时从上往下匹配。全局天数为 0 时全部停记。"],
    ["max_rows","最多保留的采样记录","100～1000000，默认 100000。同时满足天数和条数限制。"],
    ["ip_scope","线路分组粒度","地址与网段均保存为私有标识。多连接以同一对端同时活跃的 TCP 流估算。"],
    ["routes","手工地区与运营商（可选）","每行填写 CIDR | 地区 | 运营商。更具体的网段优先；留空自动查服务器本地数据库。"]
  ];
  function panel(title) {
    const details=node("details","","tuning-group");
    details.append(node("summary",title));box.append(details);return details;
  }
  const controls=panel("候选参数与学习设置");
  const audit=panel("历史记录与筛选");
  const filter=node("input");filter.type="search";filter.placeholder="地区、运营商或 IP 标识";filter.setAttribute("aria-label",filter.placeholder);
  const find=node("button","查看记录"), more=node("button","显示更早记录"), notice=node("p","","tuning-note"), records=node("div");
  find.type=more.type="button";more.hidden=true;
  const resolver=node("details","","tuning-group"), address=node("input"), resolve=node("button","查询标识"), resolved=node("p","","tuning-note");
  address.type="text";address.autocomplete="off";address.placeholder="IPv4 或 IPv6";address.setAttribute("aria-label","待查询的 IP");resolve.type="button";
  resolver.append(node("summary","用已知 IP 查找记录"),node("p","使用页面管理密钥查询本机私有标识。地址仅发送到这台服务器。","tuning-help"),address,resolve,resolved);
  resolve.onclick=async()=>{const key=document.getElementById("tuning-key").value;if(!key){resolved.textContent="请先填写页面下方的管理密钥。";return;}
    try{const v=await api("/settings-api/skyline?view=joint-peer",{method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":key},body:JSON.stringify({address:address.value.trim()})});
      address.value="";resolved.textContent="地址 "+v.address+" · 网段 "+v.prefix;filter.value=base?.ip_scope==="prefix"?v.prefix:v.address;await history(false);
    }catch(err){resolved.textContent=err.message;}};
  address.onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();resolve.click();}};
  audit.append(resolver,filter,find,notice,records,more);
  let cursor=null, query="",sequence=0,base;
  const tuple=a=>a[0]+" 倍 / "+a[2]+" ms，重传 "+a[1]+" 倍 / "+a[3]+" ms";
  function entry(parent,title,body) {
    const item=node("details","","tuning-group");
    item.append(node("summary",title),node("p",body,"tuning-note"));parent.append(item);return item;
  }
  async function history(append) {
    const turn=++sequence;
    if(!append){query=filter.value.trim();cursor=null;records.replaceChildren();}
    const params=new URLSearchParams({view:"joint-history",search:query});
    if(append && cursor)params.set("before",cursor);
    try{
      const data=await api("/settings-api/skyline?"+params);
      if(turn!==sequence)return;
      for(const r of data.rows) {
        const a=JSON.parse(r.params);
        const item=entry(records,new Date(r.ts*1000).toLocaleString()+" · "+r.mbps+" Mbps · "+r.region+" "+r.isp,
          "普通 "+tuple(a)+"。连接 "+(r.flow||"—")+"。通告接收窗 "+(r.wnd?(r.wnd/1048576).toFixed(2)+" MiB":"—")+"，每秒吞吐 P10 "+(r.p10??"—")+" Mbps。IP 标识 "+(r.peer||"按组")+"；"+(r.lanes===1?"单流":"并发")+"；TCP 重传字节 "+r.retrans+"%，RTT "+r.rtt+" ms，窗口/发送缓冲受限 "+r.limited+"%。决策前的吞吐档 "+(["<10","10～40","40～100","≥100"][r.speed_bin]||"—")+" Mbps、重传档 "+(["<2","2～10","10～30","≥30"][r.loss_bin]||"—")+"%。普通 / 重传 / 保护模式处理字节 "+[r.normal_bytes,r.retry_bytes,r.brake_bytes].join(" / ")+"。"+(r.usable?"参与学习。":"仅留作诊断。")+"配置版本 "+r.revision);
        const show=node("button","查看当时的服务器设置"),details=node("pre");show.type="button";details.style.whiteSpace="pre-wrap";details.style.overflowWrap="anywhere";
        show.onclick=async()=>{show.disabled=true;try{const v=await api("/settings-api/skyline?view=joint-history&config_revision="+encodeURIComponent(r.revision));details.textContent=v.settings?JSON.stringify(v.settings,null,2):"该配置已过期。";}catch(e){details.textContent=e.message;}finally{show.disabled=false;}};
        item.append(show,details);
      }
      notice.textContent=records.childElementCount?"已显示 "+records.childElementCount+" 条记录。":"暂无匹配的记录。";
      cursor=data.next;more.hidden=!cursor;
    }catch(err){if(turn===sequence)notice.textContent=err.message;}
  }
  find.onclick=()=>history(false);more.onclick=()=>history(true);
  audit.addEventListener("toggle",()=>{if(audit.open)history(false);});
  filter.onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();history(false);}};
  const limits={epoch_s:[4,300],exploration_pct:[0,100],floor_weight_pct:[0,100],small_window_mib:[1,256],recovery_windows:[0,16],half_life_h:[1,8760],time_block_h:[1,24],retention_days:[0,3650],max_rows:[100,1000000]};
  for(const [key,title,help] of fieldspec){
    const row=node("div","","tuning-row"), left=node("div"),right=node("div");
    const label=node("label",title),meta=node("small","","tuning-meta");
    const el=node(["routes","keep_rules"].includes(key)?"textarea":key==="ip_scope"?"select":"input");
    label.htmlFor=el.id="joint-"+key;
    const desc=node("p",help,"tuning-help");desc.id=el.id+"-help";el.setAttribute("aria-describedby",desc.id);
    if(key==="ip_scope")for(const [v,s] of [["address","每个 IP"],["prefix","每个网段（IPv4 /24，IPv6 /56）"],["group","仅地区与运营商"]])el.add(new Option(s,v));
    else if(![...axes,"timezone","routes","keep_rules"].includes(key)){el.type="number";el.step="1";el.required=true;[el.min,el.max]=limits[key];}
    if(axes.includes(key))el.addEventListener("input",()=>{
      const a=el.value.trim().split(/[\s,，]+/).filter(Boolean).map(Number),factor=key.endsWith("factors");
      const valid=a.length>0 && a.length<=32 && new Set(a).size===a.length && a.every(x=>Number.isFinite(x) && (factor?Number.isInteger(x)&&x>=1&&x<=32:x>=0&&x<=1000&&Math.abs(x*1000-Math.round(x*1000))<1e-6));
      el.setCustomValidity(valid?"":factor?"请填写 1～32 的整数候选，用逗号或空格分开，最多 32 项且不重复。":"请填写 0～1000 ms 的候选，最多三位小数，最多 32 项且不重复。");
    });
    left.append(label,desc);right.append(el,meta);row.append(left,right);controls.append(row);fields.set(key,{el,meta});
  }
  function display(k,v){if(k==="keep_rules")return (v||[]).map(r=>[r.peer,r.region,r.isp,r.days].join(" | ")).join("\n");return k==="routes"?v.map(r=>[r.cidr,r.region,r.isp].join(" | ")).join("\n"):Array.isArray(v)?v.join(", "):String(v);}
  function read(){
    const draft={...base};
    for(const [k,{el}] of fields){
      if(axes.includes(k))draft[k]=el.value.trim().split(/[\s,，]+/).filter(Boolean).map(Number).sort((a,b)=>a-b);
      else if(k==="keep_rules")draft[k]=el.value.split(/\n/).map(s=>s.trim()).filter(Boolean).map(s=>{const [peer,region,isp,days]=s.split("|").map(v=>v.trim());return {peer,region,isp,days:days?Number(days):null};});
      else if(k==="routes")draft[k]=el.value.split(/\n/).map(s=>s.trim()).filter(Boolean).map(s=>{const [cidr,region,isp]=s.split("|").map(v=>v.trim());return {cidr,region,isp};});
      else if(k==="ip_scope"||k==="timezone")draft[k]=el.value.trim();
      else draft[k]=el.valueAsNumber;
    }
    return draft;
  }
  function sync(data,reset){
    base=data.live.learning;
    if(!base){state.textContent="服务器尚未安装联合学习扩展。";controls.hidden=true;audit.hidden=true;return;}
    controls.hidden=false;audit.hidden=false;
    for(const [k,{el,meta}] of fields){
      if(reset){el.value=display(k,base[k]);el.setCustomValidity("");}
      meta.textContent="已配置　"+(display(k,base[k])||"自动");el.disabled=!data.joint_supported;
    }
    const s=data.joint_status||{};
    state.textContent=(!s.available?"学习服务未提供近期心跳":data.live.mode!=="joint"?"就绪，切换到「按线路联合学习」后启用":s.matches_settings&&s.mode==="joint"?"正在按线路学习":"等待学习服务读取新配置")+" · 已打开 "+(s.geo_databases||0)+" 个本地地址库。活动样本约每秒更新，展开的设置页每 15 秒刷新。";
    active.replaceChildren();
    for(const f of (data.enabled && data.live.mode==="joint" && s.mode==="joint" ? s.flows||[] : []))entry(active,(f.region||"?")+" "+(f.isp||"?")+" · "+f.lanes+" 条活跃流 · "+f.mbps+" Mbps",
      "连接 "+(f.flow||"—")+"。"+(f.recovering?"退避后观察期。":"")+"本次决策时接收窗 "+(f.wnd?(f.wnd/1048576).toFixed(2)+" MiB":"—")+"。本连接分配：普通 "+tuple(f.action)+"。本窗口已按该策略处理：普通 "+f.data_bytes+" 字节，重传 "+f.retry_bytes+" 字节，保护模式（1 份） "+f.brake_bytes+" 字节。数值为零表示该类还没有观测。IP 标识 "+(f.peer||"按组")+"。");
    if(!active.childElementCount)active.append(node("p","当前没有可展示的联合策略样本。联合模式下，连接在首个有效样本前普通和重传均发 1 份。","tuning-help"));
  }
  return {el:fields.get("data_factors").el,read,sync,equals:(a,b)=>!b||fieldspec.every(([k])=>JSON.stringify(a[k])===JSON.stringify(b[k]))};
};
