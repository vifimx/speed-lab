"use strict";

// Keep one row of editors on screen per additional copy in the selected profile.
window.createCopySchedule = function(box, node, inherited) {
  const header = node("div", "", "tuning-row");
  const label = node("label", "编辑哪个倍率");
  const select = node("select");
  select.id = "fullstream-schedules";
  label.htmlFor = select.id;
  const meta = node("small", "", "tuning-meta");
  const right = node("div");
  right.append(select,meta);
  header.append(label,right);
  const hint=node("p","每档分别保存。每个副本从上一份发出时开始计时。固定间隔留空时继承该档基础值，填 0 表示立即发送。还可以加上这条 TCP 连接平滑 RTT 的一定比例。","tuning-help");
  const sim=node("label","预览用 RTT（ms）");
  const rtt=node("input");
  rtt.id="copy-preview-rtt"; rtt.type="number"; rtt.min="0"; rtt.step="any"; rtt.value="200";
  sim.htmlFor=rtt.id; sim.append(rtt);
  const list=node("div");
  const single=node("p","一倍只发原包，没有副本间隔可设置。","tuning-help");
  single.hidden=true;
  const stepsBox=node("details","","tuning-group");
  stepsBox.append(node("summary","逐个副本覆盖与 RTT 叠加"),hint,sim,list);
  box.append(header,single,stepsBox);
  let drafts={}, shown=0, max=0, status;
  const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  let optionsKey="";
  function setContext(mode,factor,retry,minimum,scoped){
    if(!max || !status)return;
    const choices=[];
    for(let n=2;n<=max;n++){
      const ordinary=mode==="auto"?minimum<=n && n<=factor:n===factor;
      const retryOnly=retry===n || (!retry && ordinary);
      if(ordinary || retryOnly || scoped){
        const label=[ordinary?"普通包":"",retryOnly?"重传包":""].filter(Boolean).join("、") || "线路可用";
        choices.push([n,n+" 份 · "+label]);
      }
    }
    const key=JSON.stringify(choices);
    if(key===optionsKey && (!choices.length || choices.some(([n])=>String(n)===select.value)))return;
    optionsKey=key;
    select.replaceChildren(...choices.map(([n,label])=>new Option(label,String(n))));
    const target=choices.some(([n])=>n===shown)?shown:choices.some(([n])=>n===factor)?factor:choices[0]?.[0];
    if(target)draw(target);
  }
  function rows(n){return drafts[n] ?? Array.from({length:n-1},()=>[null,0]);}
  function read(){
    const out={};
    for(const [n,steps] of Object.entries(drafts)){
      if(steps.some(([us,bp])=>us!==null || bp!==0))out[n]=steps.map(pair=>pair.slice());
    }
    return out;
  }
  function valid(){
    return Object.values(drafts).every(steps=>steps.every(([us,bp])=>
      (us===null || Number.isInteger(us) && us>=0 && us<0xffffffff) && Number.isInteger(bp) && bp>=0 && bp<=10000));
  }
  function describe(data,n){
    const steps=data.schedules?.[n] ?? [];
    return steps.some(([us,bp])=>us!==null || bp) ? "有逐包设置" : "全部继承";
  }
  function preview(){
    if(!shown || !status)return;
    const base=inherited(shown);
    let elapsedUs=0;
    const steps=rows(shown);
    for(const [i,row] of Array.from(list.children).entries()){
      const [us,bp]=steps[i];
      const rttUs=bp ? Math.floor(rtt.valueAsNumber*1000*bp/10000) : 0;
      elapsedUs=Math.min(0xffffffff,elapsedUs+(us===null?base:us)+rttUs);
      const text=Number.isFinite(elapsedUs) ? "原包后约 "+elapsedUs/1000+" ms" : "请检查输入";
      row.querySelector("output").textContent=text;
      if(elapsedUs===0xffffffff)row.querySelector("output").append("（时间戳上限）");
      row.querySelector("input").placeholder="继承 "+base/1000+" ms";
    }
    meta.textContent="本档运行值　"+describe(status.live,shown)+"\n本档已保存　"+describe(status.saved,shown);
    // Each copy also shows the exact observed and persisted pair.
    for(const [i,row] of Array.from(list.children).entries()){
      const format=(p)=>{
        const [us,bp]=p ?? [null,0];
        return (us===null?"继承":us/1000+" ms")+(bp?" + "+bp/100+"% RTT":"");
      };
      row.querySelector("small").textContent="运行 "+format(status.live.schedules?.[shown]?.[i])+"　已保存 "+format(status.saved.schedules?.[shown]?.[i]);
    }
  }
  function draw(n){
    shown=n; select.value=String(n);list.replaceChildren();
    single.hidden=n!==1;
    stepsBox.hidden=n===1;
    sim.hidden=n===1;
    for(const [i,pair] of rows(n).entries()){
      const row=node("div","","copy-step");
      row.append(node("strong","副本 "+(i+1)),node("output"));
      for(const [j,title] of ["固定间隔（ms）","叠加 RTT（%）"].entries()){
        const wrap=node("label",title), el=node("input");
        el.type="number";el.min="0";el.step=j?"0.01":"0.001";el.max=j?"100":"4294967.294";el.inputMode="decimal";
        el.value=pair[j]===null?"":pair[j]/(j?100:1000);
        el.addEventListener("input",()=>{
          drafts[n] ??= rows(n);
          drafts[n][i][j]=el.validity.badInput || !el.validity.valid ? NaN :
            el.value==="" ? (j?0:null) : Math.round(el.valueAsNumber*(j?100:1000));
          preview();
        });
        wrap.append(el);row.append(wrap);
      }
      row.append(node("small","","tuning-help"));list.append(row);
    }
    preview();
  }
  function choose(n,open=false){
    if(!Number.isInteger(n) || ![...select.options].some(o=>o.value===String(n)))return;
    if(open)box.open=true;
    if(n!==shown)draw(n);
  }
  select.addEventListener("input",()=>choose(Number(select.value)));
  rtt.addEventListener("input",preview);
  function sync(data,reset){
    const initial=!status;
    const switched=status && status.live.factor!==data.live.factor;
    status=data;max=data.max_factor;
    if(reset){
      const saved=data.live.schedules ?? {};
      const n=initial || switched ? Math.max(1,Math.min(max,data.live.factor)) : shown;
      const redraw=n!==shown || !equal(drafts,saved);
      drafts=structuredClone(saved);
      if(redraw){draw(n);return;}
    }
    preview();
  }
  return {el:select,meta,read,valid,sync,choose,setContext,preview,equals:equal};
};
