/* Small, read-only template previews use the same observations and solvers as the workbenches. */
(() => {
  "use strict";
  const by = id => document.getElementById(id);
  const tabs = Array.from(document.querySelectorAll("[role=tab]"));
  const stage = by("template-stage"), frame = by("plot-frame"), action = by("stage-action");
  const templates = {
    observe:{name:"数据审阅", title:"从曲线回到观测", purpose:"把曲线、原始记录和计算结果联动起来。在图上点选采样层，对照同一深度的两份读数。", open:"进入海洋工作台", path:"index.html", source:"GSW-QC / GSW-REF", mode:"绝对盐度 · g/kg"},
    plan:{name:"空间规划", title:"先看路线，再执行", purpose:"把物体、障碍和动作放进同一场景。试着将挡块移到路线中央，观察机器人怎样绕开它。", open:"进入具身工作台", path:"embodied/index.html", source:"搬运场景 / 箱 B", mode:"四邻域路径规划"},
    reason:{name:"推理矩阵", title:"找到改变结论的那一行", purpose:"把前提和结论放进可追查的真值矩阵。加入逆向条件，检查原来的反例是否仍然成立。", open:"进入逻辑工作台", path:"logic/index.html", source:"前提 Q、P → Q", mode:"结论 P"}
  };
  const state = {family:"observe", layer:3, overlay:true, blocked:false, extra:false};
  const NS="http://www.w3.org/2000/svg";
  function svgNode(tag, props, text) {
    const n=document.createElementNS(NS,tag);
    for(const [key,value] of Object.entries(props)) n.setAttribute(key,String(value));
    if(text!==undefined)n.textContent=text;
    return n;
  }
  const svg=svgNode("svg",{viewBox:"0 0 530 175",role:"img",preserveAspectRatio:"xMidYMid meet"});
  frame.append(svg);
  const add=(tag,props,value)=>svg.appendChild(svgNode(tag,props,value));
  const line=(x1,y1,x2,y2,stroke,extra={})=>add("line",{x1,y1,x2,y2,stroke,...extra});
  const label=(x,y,text,props={})=>add("text",{x,y,fill:"var(--muted)","font-size":12,"font-family":"var(--ws-mono)",...props},text);
  const xForPressure=p=>36+p*.45;
  function profile() {
    const actual=CASTS.perturbed, ref=CASTS.reference, i=state.layer;
    const x=actual.pressures.map(xForPressure), y=s=>15+(35.5-s)*26;
    const points=values=>values.map((v,j)=>[x[j],y(v)].join(",")).join(" ");
    for(const tick of [31,33,35]) {
      line(36,y(tick),486,y(tick),"var(--line)",{"stroke-opacity":.53,"stroke-dasharray":"2 4"});
      label(28,y(tick)+4,tick,{"text-anchor":"end"});
    }
    for(const tick of [0,250,500,750,1000]) {
      line(xForPressure(tick),12,xForPressure(tick),140,"var(--line)",{"stroke-opacity":.2});
      label(xForPressure(tick),157,tick,{"text-anchor":"middle"});
    }
    label(528,171,"dbar",{"text-anchor":"end","font-size":11});
    if(state.overlay) add("polyline",{points:points(ref.SA),stroke:"var(--light)","stroke-width":2.5,"stroke-dasharray":"7 5",fill:"none"});
    add("polygon",{points:x[0]+",140 "+points(actual.SA)+" "+x.at(-1)+",140",fill:"var(--series)","fill-opacity":.05});
    add("polyline",{points:points(actual.SA),stroke:"var(--series)","stroke-width":3,"stroke-linejoin":"round",fill:"none"});
    line(x[i],9,x[i],139,"var(--series)",{"stroke-opacity":.7,"stroke-dasharray":"3 4"});
    for(const [j,v] of actual.SA.entries()) add("circle",{cx:x[j],cy:y(v),r:j===i?5:3,stroke:"var(--series)",fill:j===i?"var(--series)":"#1d4438","stroke-width":2});
    if(state.overlay)add("circle",{cx:x[i],cy:y(ref.SA[i]),r:4,stroke:"var(--light)",fill:"#284d3a","stroke-width":2});
    by("scope-value").textContent=actual.pressures[i]+" dbar　观测 "+actual.SA[i].toFixed(4)+(state.overlay?" · 参考 "+ref.SA[i].toFixed(4):"");
    action.textContent=state.overlay?"隐藏参考线":"叠加参考线";
    svg.setAttribute("aria-label","盐度对照曲线，点击采样点或按左右方向键选择压力层。"+by("scope-value").textContent);
  }
  function scene() {
    const sim=new Embodied.Simulation();
    if(state.blocked){sim.moveBlocker("D5");sim.planRoute();}
    const pos=cell=>{const [x,y]=Embodied.xy(cell);return [87+x*44,23+y*23];};
    for(let r=0;r<6;r++){
      label(55,27+23*r,Embodied.ROWS[r]);
      for(let c=0;c<9;c++){
        const cell=Embodied.name(c,r), [x,y]=pos(cell);
        add("rect",{x:x-19,y:y-10,width:38,height:20,rx:4,fill:"var(--line)","fill-opacity":.15,stroke:"var(--line)","stroke-opacity":.36});
      }
    }
    for(let col=0;col<9;col++)label(87+44*col,161,col+1,{"text-anchor":"middle"});
    const route=sim.plan.actions.map(a=>pos(a.to)).map(xy=>xy.join(","));
    add("polyline",{points:[pos(sim.position).join(","),...route].join(" "),stroke:"var(--series)","stroke-width":4,fill:"none","stroke-linecap":"round","stroke-linejoin":"round"});
    for(const cell of [...Embodied.FIXED,sim.blocker]){
      const [x,y]=pos(cell);
      add("rect",{x:x-12,y:y-8,width:24,height:16,rx:3,fill:cell===sim.blocker?"#d99068":"#77877c"});
      if(cell===sim.blocker)label(x,y+4,"×",{fill:"#262f29","text-anchor":"middle","font-weight":700});
    }
    for(const [cell,mark] of [[sim.position,"起"],[sim.boxes.A,"A"],[sim.boxes.B,"B"],[Embodied.TRAY,"终"]]){
      const [x,y]=pos(cell);
      add("rect",{x:x-12,y:y-9,width:24,height:18,rx:5,fill:mark==="A"?"#c0cbc4":"var(--light)"});
      label(x,y+4,mark,{fill:"#27372e","text-anchor":"middle","font-weight":700});
    }
    by("scope-value").textContent="挡块 "+sim.blocker+"　·　计划 "+sim.plan.actions.length+" 步";
    action.textContent=state.blocked?"移回 B7":"移挡块至 D5";
    svg.setAttribute("aria-label","场景路线图。"+by("scope-value").textContent);
  }
  function matrix() {
    const enabled=state.extra?["H1","H2","H3"]:["H1","H2"];
    const {rows,witnesses}=LogicModel.analyze("reverse",enabled);
    const xs=[40,108,198,304,438];
    for(const [j,title] of ["P","Q","前提皆真","结论 P","核验"].entries())label(xs[j],24,title,{"text-anchor":"middle"});
    for(const [i,row] of rows.entries()){
      const y=39+i*31;
      add("rect",{x:12,y,width:497,height:27,rx:5,fill:row.counterexample?"#825c47":"var(--line)","fill-opacity":row.counterexample ? 0.85 : 0.18});
      [Number(row.values.P),Number(row.values.Q),row.admitted?"真":"假",row.goal?"真":"假",row.counterexample?"反例":row.admitted?"满足":"前提不符"].forEach((v,j)=>label(xs[j],y+18,v,{fill:row.counterexample?"#fff0d2":"#e4e1ec","text-anchor":"middle","font-size":13}));
    }
    by("scope-value").textContent=enabled.length+" 条前提　·　"+witnesses.length+" 个反例";
    action.textContent=state.extra?"移除 Q → P":"加入 Q → P";
    svg.setAttribute("aria-label","真值表。"+by("scope-value").textContent);
  }
  function draw(){
    svg.replaceChildren();
    if(state.family==="observe"){svg.setAttribute("tabindex","0");profile();}
    else {svg.removeAttribute("tabindex");if(state.family==="plan")scene();else matrix();}
    const destination = new URL(templates[state.family].path, document.baseURI);
    if (state.family === "observe") {
      destination.searchParams.set("pressure", CASTS.perturbed.pressures[state.layer]);
      destination.searchParams.set("reference", state.overlay ? "on" : "off");
    } else if (state.family === "plan" && state.blocked) {
      destination.searchParams.set("blocker", "D5");
    } else if (state.family === "reason" && state.extra) {
      destination.searchParams.set("premise", "H3");
    }
    by("stage-open").href = destination.href;
  }
  function setFamily(key){
    state.family=key; const config=templates[key];
    tabs.forEach(tab=>{const on=tab.dataset.family===key;tab.setAttribute("aria-selected",String(on));tab.tabIndex=on?0:-1;});
    stage.dataset.family=key;stage.setAttribute("aria-labelledby","tab-"+key);
    by("stage-type").textContent=config.name+"模板";by("stage-title").textContent=config.title;
    by("stage-purpose").textContent=config.purpose;by("stage-open").textContent=config.open;
    by("scope-source").textContent=config.source;by("scope-mode").textContent=config.mode;draw();
  }
  for(const [i,tab] of tabs.entries()){
    tab.addEventListener("click",()=>setFamily(tab.dataset.family));
    tab.addEventListener("keydown",event=>{
      const index={ArrowLeft:(i+2)%3,ArrowRight:(i+1)%3,Home:0,End:2}[event.key];
      if(index===undefined)return;event.preventDefault();tabs[index].focus();setFamily(tabs[index].dataset.family);
    });
  }
  action.addEventListener("click",()=>{
    const prop={observe:"overlay",plan:"blocked",reason:"extra"}[state.family];state[prop]=!state[prop];draw();
  });
  svg.addEventListener("click",event=>{
    if(state.family!=="observe")return;
    const point=new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse());
    const ps=CASTS.perturbed.pressures;
    state.layer=ps.reduce((best,p,i)=>Math.abs(xForPressure(p)-point.x)<Math.abs(xForPressure(ps[best])-point.x)?i:best,0);draw();
  });
  svg.addEventListener("keydown",event=>{
    if(state.family!=="observe")return;
    const n=CASTS.perturbed.pressures.length;
    const next={ArrowLeft:Math.max(0,state.layer-1),ArrowRight:Math.min(n-1,state.layer+1),Home:0,End:n-1}[event.key];
    if(next!==undefined){event.preventDefault();state.layer=next;draw();}
  });
  setFamily("observe");
})();
