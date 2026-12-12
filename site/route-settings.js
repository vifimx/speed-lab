"use strict";
window.createRouteSettings = function(box,api,feedback,getLive){
  const endpoint="/settings-api/skyline?view=routes";
  const make=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
  const action=(text,fn)=>{const b=make("button",text);b.type="button";b.onclick=fn;return b;};
  const title=make("small","展开读取","tuning-summary-value");box.querySelector("summary").append(title);
  const help=make("p","每个新 TCP 连接按服务器看到的出口 IP 和北京时间选一次。固定模式沿用这些值，实时自动以这些值起步，随后逐连接调节。空白项继承上层。","tuning-note");
  const status=make("p","","tuning-help");status.setAttribute("role","status");
  const content=make("div");box.append(help,status,content);
  const fields={data_factor:"普通包份数",retry_factor:"重传包份数",data_gap:"普通包间隔（ms）",retry_gap:"重传包间隔（ms）"};
  const days=["一","二","三","四","五","六","日"];
  let current,draft,baseRevision,conflict=false,failed=false,pending;
  let rulesList,prefixList,regions,isps;
  function dirty(){return !!current && JSON.stringify(draft)!==JSON.stringify(current.config);}
  function binds(parent,text,type,value,change,opts={}){
    const label=make("label",text),input=make("input");input.type=type;
    for(const [k,v] of Object.entries(opts))input.setAttribute(k,v);
    if(type==="checkbox")input.checked=value;else input.value=value??"";
    input.addEventListener("input",()=>change(type==="checkbox"?input.checked:input.value,input));
    label.append(input);parent.append(label);return input;
  }
  function pick(parent,text,items,value,change){
    const label=make("label",text),sel=make("select");
    for(const [k,v] of Object.entries(items))sel.add(new Option(v,k));
    sel.value=value;sel.oninput=()=>change(sel.value);
    label.append(sel);parent.append(label);return sel;
  }
  const clock=n=>n==null?"":String(Math.floor(n%1440/60)).padStart(2,"0")+":"+String(n%60).padStart(2,"0");
  const minute=s=>s?Number(s.slice(0,2))*60+Number(s.slice(3,5)):null;
  function names(){
    for(const [list,dim] of [[regions,"region"],[isps,"isp"]]){
      list.replaceChildren();
      const all=new Set([...(current.catalog[dim]||[]),...draft.prefixes.map(p=>p[dim]).filter(Boolean)]);
      for(const name of [...all].sort())list.append(new Option(name,name));
    }
  }
  function nameInput(grid,r,dim){
    return binds(grid,dim==="region"?"地区":"运营商","text",r[dim],v=>r[dim]=v.trim(),
      {list:"route-"+dim+"-options",placeholder:"全部",maxlength:64});
  }
  function ruleCard(r,open=false){
    const card=make("details","","route-card"),summary=make("summary");
    card.open=open;card.append(summary);
    function caption(){
      const parts=[r.region||"",r.isp||""].filter(Boolean);
      const week=r.days===127?"":days.filter((_,i)=>r.days & (1<<i)).map(d=>"周"+d).join(" ");
      summary.textContent=(parts.join(" + ")||"默认")+" · "+(week?week+" ":"")+
        (r.start==null&&r.end==null?"全天":(clock(r.start)||"…")+"–"+(clock(r.end)||"…"))+
        (r.start!=null&&r.end!=null&&r.start>r.end?"（跨午夜）":"")+({auto:" · 仅自动",fixed:" · 仅固定"}[r.use]||"");
    }
    caption();const grid=make("div","","route-fields");card.append(grid);
    for(const d of ["region","isp"])nameInput(grid,r,d);
    for(const [key,label] of Object.entries(fields)){
      const copies=key.endsWith("factor");
      binds(grid,label,"number",r[key]==null?"":r[key]/(copies?1:1000),(v,input)=>{
        r[key]=v===""?null:Math.round(input.valueAsNumber*(copies?1:1000));
      },{min:copies?1:0,max:copies?32:4294967.294,step:copies?1:0.001,placeholder:"继承"});
    }
    binds(grid,"开始（北京）","time",clock(r.start),v=>r.start=minute(v));
    binds(grid,"结束（北京）","time",clock(r.end),v=>r.end=minute(v));
    pick(grid,"适用模式",{both:"固定和自动",auto:"仅作自动起点",fixed:"仅用于固定"},r.use||"both",v=>{
      if(v==="both")delete r.use;else r.use=v;
    });
    const week=make("div","","route-days");week.setAttribute("aria-label","起始日");card.append(week);
    days.forEach((d,i)=>binds(week,"周"+d,"checkbox",!!(r.days & 1<<i),yes=>{
      r.days=yes?r.days|(1<<i):r.days&~(1<<i);
    }));
    card.append(action("移除此规则",()=>{draft.rules.splice(draft.rules.indexOf(r),1);card.remove();feedback();}));
    card.addEventListener("input",caption);
    rulesList.append(card);
  }
  function prefixCard(p){
    const row=make("div","","route-fields route-card");
    binds(row,"IPv4 / IPv6 网段","text",p.cidr,v=>p.cidr=v.trim(),{placeholder:"例如 192.0.2.0/24",required:""});
    for(const d of ["region","isp"]){
      const input=nameInput(row,p,d);input.placeholder="可留空";input.addEventListener("change",names);
    }
    row.append(action("移除网段",()=>{draft.prefixes.splice(draft.prefixes.indexOf(p),1);row.remove();names();feedback();}));
    prefixList.append(row);
  }
  function draw(){
    content.replaceChildren();regions=make("datalist");regions.id="route-region-options";
    isps=make("datalist");isps.id="route-isp-options";content.append(regions,isps);names();
    const toggle=binds(content,"启用线路规则","checkbox",draft.enabled,v=>draft.enabled=v);
    toggle.id="route-enabled";toggle.parentElement.className="check";
    content.append(make("p","同一项有多个匹配时，优先顺序为地区＋运营商、仅运营商、仅地区、默认。每一层先用全天值，再覆盖命中的时段，较窄的子时段优先。跨午夜以开始当天计算。","tuning-help"));
    rulesList=make("div","","route-rules");content.append(rulesList);
    draft.rules.forEach(r=>ruleCard(r));
    const add=action("添加范围或时段",()=>{
      const r={region:"",isp:"",days:127,start:null,end:null,data_factor:null,retry_factor:null,data_gap:null,retry_gap:null};
      draft.rules.push(r);ruleCard(r,true);rulesList.lastElementChild.querySelector("input").focus();feedback();
    });add.id="route-add";content.append(add);
    const custom=make("details","","tuning-group");custom.append(make("summary","自定义网段（可选）"));
    custom.append(make("p",Object.keys(current.sources).length?
      "已安装本地前缀库。按最长前缀匹配，自定义条目覆盖相同前缀的标签。也可为 IPv6 或其他地区手工补充。":
      "尚未安装公共前缀库，可在这里维护自己的地区与运营商映射。","tuning-help"));
    prefixList=make("div");custom.append(prefixList);draft.prefixes.forEach(prefixCard);
    custom.append(action("添加网段",()=>{const p={cidr:"",region:"",isp:""};draft.prefixes.push(p);prefixCard(p);feedback();}));
    content.append(custom);
    const test=make("details","","tuning-group");test.id="route-preview";
    test.append(make("summary","预览一个地址或地区的生效参数"));
    const grid=make("div","","route-fields");test.append(grid);
    const criteria={region:"",isp:""},address=binds(grid,"对端 IP（可留空）","text","",()=>{},{placeholder:"填写后自动识别地区和运营商"});
    for(const d of ["region","isp"])nameInput(grid,criteria,d);
    const now=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",dateStyle:"short",timeStyle:"short"}).format(new Date()).replace(" ","T");
    const when=binds(grid,"北京时间","datetime-local",now,()=>{});
    const modePick=pick(grid,"预览模式",{current:"当前服务器模式",fixed:"固定",auto:"自动"},"current",()=>{});
    const output=make("output","","route-result");output.setAttribute("aria-live","polite");
    test.append(action("预览匹配",async()=>{
      const dt=new Date(when.value+"Z");if(!Number.isFinite(+dt)){output.textContent="请填写要预览的北京时间。";return;}
      const minute=((dt.getUTCDay()+6)%7)*1440+dt.getUTCHours()*60+dt.getUTCMinutes();
      try{
        const data=getLive();
        if(!data)throw Error("尚未读到全局发包策略，请重新载入设置。");
        const p=data.live, mode=modePick.value==="current"?(p.mode==="auto"?"auto":"fixed"):modePick.value;
        const auto=mode==="auto";
        const result=await api("/settings-api/skyline?view=route-preview",{method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({config:draft,address:address.value.trim(),...criteria,minute,mode})});
        const raw=result.fields;
        const ordinary=raw.data_factor??(auto?p.minimum:p.factor)??1;
        const clamp=(v,lo,hi)=>Math.max(lo,Math.min(v,hi));
        const normal=auto?clamp(ordinary,p.minimum,p.factor):ordinary;
        const retryMax=p.retrans_factor||p.factor;
        const retry=auto?clamp(raw.retry_factor??Math.min(p.minimum,retryMax),1,retryMax):(raw.retry_factor??(p.retrans_factor||normal));
        function manualGap(n){
          if(n<=1)return "当前没有副本";
          const ref=data.reference_us, simple=n===2?ref:Math.floor(ref/(n*(n-1)/2));
          const inherited=p["gap"+n+"_us"]??(n>2&&simple>=1000?Math.floor(simple/1000)*1000:simple);
          const steps=p.schedules?.[String(n)];
          if(!steps)return (inherited/1000)+" ms";
          return steps.map(([us,bp])=>((us??inherited)/1000)+" ms"+(bp?" + "+(bp/100)+"% RTT":"")).join(" / ");
        }
        const detail=Object.entries(fields).map(([k,title])=>{
          let value=raw[k], source=result.source[k]||"全局设置";
          if(k==="data_factor")value=normal;
          else if(k==="retry_factor")value=retry;
          if(k.endsWith("gap")){
            const factor=k==="data_gap"?normal:retry;
            value=value!=null?(value/1000)+" ms"+(factor===1?"（1 份时没有副本）":""):factor===1?"当前没有副本":auto?"按连接 RTT 估算":manualGap(factor);
          }else value+=" 份"+(auto && raw[k]!=null && raw[k]!==Number.parseInt(value)?"（规则 "+raw[k]+"，受全局上下限约束）":"");
          return title+"　"+value+"（"+source+"）";
        });
        const use=!data?.enabled?"冗余总开关关闭":p.mode==="original"?"当前仅复制首段":!draft.enabled?"草稿未启用线路规则":"按草稿预览"+(auto?"自动起点":"固定值");
        output.textContent=[use+" · "+(result.region||"未知地区")+" / "+(result.isp||"未知运营商"),
          "匹配顺序　"+(result.hits.join(" → ")||"全局设置"),...detail].join("\n");
      }catch(e){output.textContent=e.message;}
    }),output);content.append(test);
  }
  function render(data,reset){
    if(!current || reset || !dirty()){
      current=data;draft=structuredClone(data.config);baseRevision=data.revision;conflict=false;draw();
    }else if(baseRevision!==data.revision)conflict=true;
    showState(data);
  }
  function showState(data){
    title.textContent=(data.enabled?"已启用":"未启用")+" · "+data.config.rules.length+" 条规则";
    status.textContent=data.synced?"运行值与已保存设置一致。":"运行配置与保存值有差异，请重新应用。";
    failed=false;
  }
  async function refresh(reset=false){
    if(!box.open&&!dirty()&&!(reset&&current))return;
    if(pending)return pending;
    pending=(async()=>{
      try{
        const data=await api(endpoint);
        if(!reset && current && baseRevision===data.revision){showState(data);return;}
        render(data,reset);
      }catch(e){failed=true;status.textContent=e.message;throw e;}
      finally{pending=null;}
    })();return pending;
  }
  box.addEventListener("toggle",()=>{if(box.open)refresh().then(feedback,feedback);});
  async function apply(key){
    if(!dirty())return;
    try{
      const data=await api(endpoint,{method:"POST",headers:{"Content-Type":"application/json","X-Tuning-Key":key},
        body:JSON.stringify({revision:baseRevision,config:draft})});
      render(data,true);
    }catch(e){if(e.status===409)conflict=true;throw e;}
  }
  return {refresh,apply,dirty,blocked:()=>dirty()&&(conflict||failed)};
};
