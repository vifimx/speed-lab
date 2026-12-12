"use strict";
window.createRouteSettings = function(box,api,feedback,getLive,getDraft=getLive){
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
  let rulesList,prefixList,regions,isps,previewOutput,previewRequest=0,previewDirty=false;
  const countryNames=new Intl.DisplayNames(["zh-CN"],{type:"region"});
  const displayRegion=n=>current?.countries?.includes(n)?countryNames.of(n)+" ("+n+")":n;
  const criteria={region:"",isp:"",address:"",when:"",mode:"current"};
  const policyKey=data=>{
    const p=data?.live||{};
    return [data?.enabled,data?.reference_us,data?.rt_options_supported,p.mode,p.probe,p.factor,p.minimum,
      p.retrans_factor,p.rt_retry_minimum,p.rt_data_gap_min_us,p.rt_data_gap_max_us,p.rt_retry_gap_min_us,
      p.rt_retry_gap_max_us,p.rt_train_rtt_pct,p.gap2_us,p.gap3_us,p.gap4_us,p.schedules];
  };
  let previewSignature="";
  function signature(){
    const p=getDraft();
    return JSON.stringify([draft,policyKey(p),policyKey(getLive()),current?.revision,current?.synced]);
  }
  function captureInputs(){previewSignature=signature();}
  function modeChanged(){if(previewDirty && signature()!==previewSignature)invalidate();}
  function invalidate(){
    if(previewDirty && previewOutput){previewOutput.textContent="条件或设置已修改，请重新预览。";previewDirty=false;previewRequest++;}
  }
  function counts(cfg){
    const count=mode=>cfg.enabled?cfg.rules.filter(r=>(r.use||"both")==="both"||r.use===mode).length:0;
    return {fixed:count("fixed"),auto:count("auto")};
  }
  function impact(){return current?{saved:counts(current.config),draft:counts(draft),dirty:dirty()}:null;}
  async function openPreview(){
    box.open=true;
    await refresh();
    const preview=content.querySelector("#route-preview");
    if(preview){preview.open=true;preview.querySelector("input").focus();preview.scrollIntoView({block:"nearest"});}
  }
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
      for(const name of [...all].sort()){
        const value=dim==="region"?displayRegion(name):name;
        list.append(new Option(value,value));
      }
    }
  }
  function nameInput(grid,r,dim){
    const val=dim==="region"?displayRegion(r[dim]):r[dim];
    return binds(grid,dim==="region"?"地区 / 国家":"运营商","text",val,v=>{
      const input=v.trim();
      r[dim]=dim==="region"?(current.countries||[]).find(c=>c===input.toUpperCase()||displayRegion(c)===input||countryNames.of(c)===input)||input:input;
    },
      {list:"route-"+dim+"-options",placeholder:"全部",maxlength:64});
  }
  function ruleCard(r,open=false){
    const card=make("details","","route-card"),summary=make("summary");
    card.open=open;card.append(summary);
    function caption(){
      const parts=[displayRegion(r.region)||"",r.isp||""].filter(Boolean);
      const week=r.days===127?"":days.filter((_,i)=>r.days & (1<<i)).map(d=>"周"+d).join(" ");
      summary.textContent=(parts.join(" + ")||"默认")+" · "+(week?week+" ":"")+
        (r.start==null&&r.end==null?"全天":(clock(r.start)||"…")+"–"+(r.end===1440?"24:00":clock(r.end)||"…"))+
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
    const reopen=!!content.querySelector("#route-preview")?.open;
    const rerun=reopen && !!previewOutput?.textContent;
    previewRequest++;previewDirty=false;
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
    const example=action("生成晚间试调草稿",()=>{
      const newRule=(region,isp,start,end,data,retry,dataGap,retryGap)=>({region,isp,use:"auto",days:127,start,end,
        data_factor:data,retry_factor:retry,data_gap:dataGap,retry_gap:retryGap});
      const examples=[newRule("","",null,null,1,1,6000,8000),
        newRule("上海","中国移动",null,null,1,1,null,null),
        newRule("上海","中国移动",20*60,23*60,null,2,null,8000)];
      let added=0;
      for(const rule of examples){
        if(rule.region && (!current.catalog.region.includes(rule.region)||!current.catalog.isp.includes(rule.isp)))continue;
        const occupied=draft.rules.filter(r=>r.region===rule.region && r.isp===rule.isp && (r.use||"both")===rule.use);
        // Leave an already customized schedule intact, including overnight windows.
        if(occupied.some(r=>rule.start==null?(r.start==null&&r.end==null&&r.days===127):
          (r.start!=null||r.end!=null||r.days!==127)))continue;
        draft.rules.push(rule);ruleCard(rule);added++;
      }
      feedback();modeChanged();
      exampleInfo.textContent=added?"草稿增加 "+added+" 条，仅用于实时自动。请替换成自己的地区和运营商，预览后保存。":"这些范围已有对应基础规则或自定义时段，已保留你的值。";
    });
    const exampleInfo=make("p","示例仅生成草稿。全天从 1 份起步，上海移动每天 20:00–23:00 仅将重传起点设为 2 份、间隔 8 ms。同范围已有自定义时段时会保留原时段。","tuning-help");
    content.append(example,exampleInfo);
    const custom=make("details","","tuning-group");custom.append(make("summary","自定义网段（可选）"));
    custom.append(make("p",Object.keys(current.sources).length?
      "本地库含 "+(current.countries?.length||0)+" 个国家或地区的登记网段，国内可按省份及三大运营商匹配。海外可输入国家中文名或两位代码。每项取最长前缀，相同前缀优先使用自定义标签。":
      "尚未安装公共前缀库，可在这里维护自己的地区与运营商映射。","tuning-help"));
    prefixList=make("div");custom.append(prefixList);draft.prefixes.forEach(prefixCard);
    custom.append(action("添加网段",()=>{const p={cidr:"",region:"",isp:""};draft.prefixes.push(p);prefixCard(p);feedback();}));
    content.append(custom);
    const test=make("details","","tuning-group");test.id="route-preview";
    test.append(make("summary","预览一个地址或地区的生效参数"));
    const grid=make("div","","route-fields");test.append(grid);
    const address=binds(grid,"对端 IP（可留空）","text",criteria.address,v=>criteria.address=v.trim(),{placeholder:"填写后自动识别地区和运营商"});
    for(const d of ["region","isp"])nameInput(grid,criteria,d);
    const now=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",dateStyle:"short",timeStyle:"short"}).format(new Date()).replace(" ","T");
    const when=binds(grid,"北京时间","datetime-local",criteria.when||now,v=>criteria.when=v);
    const modePick=pick(grid,"预览模式",{current:"跟随当前设置",fixed:"假设使用固定",auto:"假设使用实时自动"},criteria.mode,v=>criteria.mode=v);
    const output=previewOutput=make("output","","route-result");output.setAttribute("aria-live","polite");
    async function preview(data,config,title,minute){
      if(!data?.live)throw Error("请等服务器策略读取完成后再预览。");
      const p=data.live, chosen=modePick.value==="current"?p.mode:modePick.value;
      const auto=chosen==="auto",mode=auto?"auto":"fixed";
      const oldForcesReal=auto&&!data.rt_options_supported&&config.enabled&&config.rules.some(r=>r.use!=="fixed");
      const probe=modePick.value==="auto"||oldForcesReal?2:p.probe;
      const result=await api("/settings-api/skyline?view=route-preview",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({config,address:address.value.trim(),region:criteria.region,isp:criteria.isp,minute,mode,probe})});
      const head=title+(modePick.value==="current"?"":"（模拟模式，沿用这组全局参数）")+" · "+(displayRegion(result.region)||"未知地区")+" / "+(result.isp||"未知运营商");
      if(!data.enabled)return head+"\n冗余总开关已关闭，普通包与重传包均发 1 份。";
      if(chosen==="original")return head+"\n首段模式按首段参数发送，线路规则在固定或实时自动时生效。";
      if(auto && probe!==2)return head+"\n使用"+(probe===0?"按重传比例升降":"兼容吞吐探测")+"，普通包 "+p.minimum+"～"+p.factor+
        " 份，重传"+(p.retrans_factor?"固定 "+p.retrans_factor+" 份":"跟随普通包")+"。线路起点仅用于实时自动策略。";
      const effective=config.enabled && result.applicable!==false,raw=effective?result.fields:{};
      const clamp=(v,lo,hi)=>Math.max(lo,Math.min(v,hi));
      const normal=auto?clamp(raw.data_factor??p.minimum,p.minimum,p.factor):(raw.data_factor??p.factor);
      const retryMax=p.retrans_factor||p.factor;
      const retry=auto?clamp(raw.retry_factor??Math.min(p.minimum,retryMax),Math.min(p.rt_retry_minimum??1,retryMax),retryMax):(raw.retry_factor??(p.retrans_factor||normal));
      function manualGap(n){
        const ref=data.reference_us, simple=n===2?ref:Math.floor(ref/(n*(n-1)/2));
        const inherited=p["gap"+n+"_us"]??(n>2&&simple>=1000?Math.floor(simple/1000)*1000:simple);
        const steps=p.schedules?.[String(n)];
        if(!steps)return (inherited/1000)+" ms";
        return steps.slice(0,n-1).map(([us,bp])=>((us??inherited)/1000)+" ms"+(bp?" + "+(bp/100)+"% RTT":"")).join(" / ");
      }
      const detail=Object.entries(fields).map(([k,label])=>{
        const dataPacket=k.startsWith("data"),count=dataPacket?normal:retry;
        const source=effective&&result.source[k]?result.source[k]:"全局设置";
        let value;
        if(k.endsWith("factor")) value=count+" 份"+(raw[k]!=null && raw[k]!==count?"（规则 "+raw[k]+" 份，受全局范围约束）":"");
        else if(count<=1)value="1 份，无副本";
        else if(!auto)value=raw[k]!=null?(raw[k]/1000)+" ms":manualGap(count);
        else {
          const max=p[dataPacket?"rt_data_gap_max_us":"rt_retry_gap_max_us"]??data.reference_us;
          const min=p[dataPacket?"rt_data_gap_min_us":"rt_retry_gap_min_us"]??0;
          const requested=raw[k];
          const pct=p.rt_train_rtt_pct??25;
          const lo=Math.min(min,max);
          if((requested===0 && min===0) || max===0)value="立即发送（0 ms）";
          else value=(requested==null?"按连接 RTT/"+(dataPacket?64:48)+" 起步，有效区间 "+lo/1000+"～"+max/1000+" ms"+(min>max?"（继承上限优先）":""):
            "起点上限 "+Math.min(Math.max(requested,min),max)/1000+" ms"+(requested>max||requested<min?"（规则 "+requested/1000+" ms）":""))+
            "，整串副本总间隔 ≤ "+pct+"% RTT";
        }
        return label+"　"+value+" · "+source;
      });
      const scope=!config.enabled?"线路规则关闭，使用全局设置":result.hits.length?result.hits.join(" → "):"未命中，使用全局设置";
      return [head+" · "+(auto?"新连接自动起点":"新连接固定值"),"匹配顺序　"+scope,...detail].join("\n");
    }
    test.append(action("预览匹配",async()=>{
      const dt=new Date(when.value+"Z");if(!Number.isFinite(+dt)){output.textContent="请填写要预览的北京时间。";return;}
      const minute=((dt.getUTCDay()+6)%7)*1440+dt.getUTCHours()*60+dt.getUTCMinutes();
      const seq=++previewRequest;previewDirty=true;captureInputs();
      try{
        const live=getLive(), next=getDraft()||live;
        const changed=dirty()||JSON.stringify(policyKey(live))!==JSON.stringify(policyKey(next));
        const blocks=[];
        if(current.synced&&!conflict)blocks.push(await preview(live,current.config,"已生效",minute));
        else blocks.push("运行规则与页面快照未同步，请重新读取后查看生效结果。");
        if(changed)blocks.push(await preview(next,draft,"草稿 · 保存后的预计值",minute));
        if(seq===previewRequest)output.textContent=blocks.join("\n\n");
      }catch(e){if(seq===previewRequest)output.textContent=e.message;}
    }),output);content.append(test);
    test.addEventListener("input",invalidate);
    test.open=reopen;
    if(rerun)queueMicrotask(()=>{if(test.isConnected)test.querySelector("button").click();});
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
    if(current && baseRevision===data.revision)current.synced=data.synced;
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
  return {refresh,apply,dirty,impact,openPreview,modeChanged,blocked:()=>dirty()&&(conflict||failed)};
};
