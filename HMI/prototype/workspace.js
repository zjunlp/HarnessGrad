/* Shared application chrome. Domain objects and agent sessions have independent lifetimes. */
(() => {
  "use strict";
  const root = new URL(".", document.currentScript.src);
  const url = path => new URL(path, root).href;
  const domains = {
    ocean: {name:"海洋观测", title:"温盐剖面", file:"index.html", view:"剖面分析", record:"采样与记录", secondary:"#records", heading:".heading", glyph:"ocean"},
    science: {name:"恒星测光", title:"差分测光", file:"science/index.html", view:"曝光分析", record:"归算与产物", secondary:".comparison,.workflow", heading:".heading", glyph:"science"},
    embodied: {name:"具身搬运", title:"搬运场景", file:"embodied/index.html", view:"场景与计划", record:"执行回执", secondary:"#log", heading:".intro", glyph:"embodied"},
    logic: {name:"形式逻辑", title:"命题与反例", file:"logic/index.html", view:"推理矩阵", record:null, secondary:null, heading:".logic-intro", glyph:"logic"}
  };
  const paths = {
    ocean:'<path d="M2 7c4-4 6 4 10 0s6 4 10 0M2 12c4-4 6 4 10 0s6 4 10 0M2 17c4-4 6 4 10 0s6 4 10 0"/>',
    science:'<path d="M2 14h4l3-9 4 15 3-10 3 4h3"/>',
    embodied:'<rect x="3" y="13" width="6" height="6" rx="1.5"/><rect x="15" y="4" width="6" height="6" rx="1.5"/><path d="M6 13V7h9m3 3v7h-4"/>',
    logic:'<path d="M5 7v10m0-5h7m0-6v12m0-12h6m-6 12h6"/><circle cx="19" cy="6" r="2"/><circle cx="19" cy="18" r="2"/>',
    history:'<path d="M3 11a9 9 0 1 1 2 7M3 5v6h6m3-5v6l4 2"/>',
    plus:'<path d="M12 5v14M5 12h14"/>',
    folder:'<path d="M3 8V5h7l2 3h9v11H3z"/>',
    diff:'<path d="M8 7v10m0-5c7 0 9-2 9-6"/><circle cx="8" cy="5" r="2"/><circle cx="8" cy="19" r="2"/><circle cx="17" cy="5" r="2"/>',
    split:'<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M10 4v16"/>',
    note:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8m-8 4h8m-8 4h5"/>',
    terminal:'<path d="m5 6 5 5-5 5m7 1h7"/>',
    chat:'<path d="M4 4h16v12H9l-5 4z"/><path d="M8 9h8m-8 3h4"/>',
    keyboard:'<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M7 14h10"/>',
    help:'<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 5 .5c0 1.8-2.5 2-2.5 4M12 16.5h.01"/>',
    close:'<path d="M6 6l12 12M18 6 6 18"/>',
    chevron:'<path d="m9 5 7 7-7 7"/>',
    book:'<path d="M3 4h7a3 3 0 0 1 2 1 3 3 0 0 1 2-1h7v15h-7a3 3 0 0 0-2 1 3 3 0 0 0-2-1H3zM12 5v15"/>',
    file:'<path d="M5 3h9l5 5v13H5zM14 3v6h5"/>',
    refresh:'<path d="M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5"/>'
  };
  function icon(key) {
    return '<svg class="studio-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+paths[key]+'</svg>';
  }
  function el(tag, className, value) {
    const element=document.createElement(tag);
    if (className) element.className=className;
    if (value!==undefined) element.textContent=value;
    return element;
  }
  function control(caption, glyph, className, labelVisible=true) {
    const button=el("button",className);
    button.type="button";
    button.title=caption;
    button.setAttribute("aria-label",caption);
    button.innerHTML=icon(glyph);
    if(labelVisible) button.append(el("span","",caption));
    return button;
  }
  function makeDialog(title) {
    const dialog=el("dialog","studio-dialog");
    dialog.setAttribute("aria-label",title);
    const head=el("div","studio-dialog-head");
    const close=control("关闭","close","studio-tool",false);
    close.addEventListener("click",()=>dialog.close());
    head.append(el("h2","",title),close);
    const body=el("div","studio-dialog-content");
    dialog.append(head,body);document.body.append(dialog);
    dialog.addEventListener("click",event=>{
      if(event.target!==dialog) return;
      const rect=dialog.getBoundingClientRect();
      if(event.clientX<rect.left || event.clientX>rect.right || event.clientY<rect.top || event.clientY>rect.bottom) dialog.close();
    });
    return {dialog,body};
  }
  const brand='<svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M4 19 9 9l3 14 5-17 3 17 3-10 4 3" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const key=document.body.dataset.workspace, domain=domains[key];
  if(!domain){
    const header=el("header","studio-doc-header"), link=el("a","studio-doc-brand","HarnessGrad");
    link.href=url("index.html");
    const back=el("a","","打开工作空间");back.href=url("index.html");
    header.append(link,back);
    document.querySelector("body > header")?.replaceWith(header);
    return;
  }
  const main=document.querySelector("body > main");
  const secondaryNodes=domain.secondary ? Array.from(main.querySelectorAll(domain.secondary)) : [];
  document.body.classList.add("studio");
  const previous=document.querySelector("body > header");
  if(previous) previous.remove();

  const rail=el("nav","studio-rail");
  rail.setAttribute("aria-label","领域工作空间");
  const logo=el("a","studio-logo");logo.href=url(domains.ocean.file);
  logo.setAttribute("aria-label","HarnessGrad 工作空间");logo.title="HarnessGrad 工作空间";logo.innerHTML=brand;
  rail.append(logo);
  for(const [id,item] of Object.entries(domains)){
    const link=el("a","studio-domain");link.href=url(item.file);
    link.innerHTML=icon(item.glyph);link.append(el("span","",item.name.slice(0,2)));
    link.title=item.name;link.setAttribute("aria-label",item.name);
    if(id===key)link.setAttribute("aria-current","page");
    rail.append(link);
  }
  const help=control("使用指南","help","studio-rail-help",false);
  rail.append(help);

  const bar=el("div","studio-bar");
  const identity=el("div","studio-identity");
  identity.append(el("b","studio-wordmark","HarnessGrad"),el("span","studio-slash","/"),el("span","studio-current-domain",domain.name));
  const project=el("span","studio-project-label");
  const actions=el("div","studio-actions");
  const historyButton=control("会话历史","history","studio-tool");
  const newButton=control("新建会话","plus","studio-tool studio-tool-primary");
  actions.append(historyButton,newButton);
  bar.append(identity,project,actions);

  const mobileTabs=el("nav","studio-mobile-tabs");
  mobileTabs.setAttribute("aria-label","显示面板");
  const chatTab=control("对话","chat","studio-mobile-tab"), benchTab=control(domain.title,domain.glyph,"studio-mobile-tab");
  mobileTabs.append(chatTab,benchTab);

  const workspace=el("div","studio-workspace");
  const chat=el("section","studio-chat");chat.setAttribute("aria-label","会话");
  const divider=el("div","studio-divider");divider.tabIndex=0;
  divider.setAttribute("role","separator");divider.setAttribute("aria-orientation","vertical");
  divider.setAttribute("aria-label","调整对话宽度，使用左右方向键，双击复位");
  const bench=el("section","studio-bench");bench.setAttribute("aria-label",domain.title+"工作区");
  const tabBar=el("div","studio-bench-tabs");
  tabBar.setAttribute("role","tablist");tabBar.setAttribute("aria-label","工作区面板");
  const board=el("div","studio-board"), records=el("div","studio-board studio-records");
  const files=el("div","studio-project-pane"), changes=el("div","studio-project-pane");
  const terminalPane=el("div","studio-project-pane studio-terminal-pane");
  const sections=new Map(), buttons=new Map();
  let mode="domain", client;
  const views=[["domain",domain.view,domain.glyph,board],["records",domain.record,"note",records],["files","项目文件","folder",files],["changes","Git 变更","diff",changes],["terminal","终端","terminal",terminalPane]];
  function showView(view){
    if(!buttons.has(view)) return;
    if(mode==="terminal" && view!==mode)terminal?.hide();
    mode=view;
    for(const [name,button] of buttons){
      const active=name===view;
      button.setAttribute("aria-selected",String(active));button.tabIndex=active?0:-1;
      sections.get(name).hidden=!active;
    }
    if(view==="terminal")terminal?.open();
    if(view==="files" || view==="changes") projectView?.open(view);
  }
  for(const [view,title,glyph,section] of views){
    if(!title)continue;
    const button=control(title,glyph,"studio-bench-tab");
    button.id="studio-tab-"+view;section.id="studio-view-"+view;
    section.setAttribute("role","tabpanel");section.setAttribute("aria-labelledby",button.id);
    button.setAttribute("aria-controls",section.id);button.setAttribute("role","tab");
    buttons.set(view,button);sections.set(view,section);tabBar.append(button);
    button.addEventListener("click",()=>showView(view));
    button.addEventListener("keydown",event=>{
      if(!["ArrowLeft","ArrowRight","Home","End"].includes(event.key))return;
      event.preventDefault();
      const names=Array.from(buttons.keys()), i=names.indexOf(view);
      const next=event.key==="Home"?0:event.key==="End"?names.length-1:(i+names.length+(event.key==="ArrowLeft"?-1:1))%names.length;
      showView(names[next]);buttons.get(names[next]).focus();
    });
  }
  const benchTitle=el("div","studio-bench-title");
  const title=el("div","studio-title-line");const fig=el("i","studio-title-icon");fig.innerHTML=icon(domain.glyph);
  title.append(fig,el("h1","",domain.title));
  const controls=el("div","studio-title-controls");
  const originalHeading=domain.heading && main.querySelector(domain.heading);
  if(originalHeading){
    for(const node of originalHeading.querySelectorAll("button#reset,.exercise-strip,.run"))controls.append(node);
    originalHeading.hidden=true;
  }
  benchTitle.append(title,controls);
  for(const node of secondaryNodes){records.append(node);node.querySelectorAll("details").forEach(details=>details.open=true);}
  board.append(benchTitle,main);
  bench.append(tabBar,...sections.values());workspace.append(chat,divider,bench);
  document.body.prepend(rail,bar,mobileTabs,workspace);

  function setMobile(show){
    document.body.dataset.mobilePane=show;
    chatTab.setAttribute("aria-pressed",String(show==="chat"));
    benchTab.setAttribute("aria-pressed",String(show==="bench"));
  }
  setMobile("chat");
  chatTab.onclick=()=>setMobile("chat");benchTab.onclick=()=>setMobile("bench");
  const storage={
    read(k){try{return localStorage.getItem(k);}catch{return null;}},
    set(k,v){try{localStorage.setItem(k,v);}catch{/* Private browsing can disable storage. */}}
  };
  let fraction=Number(storage.read("hg.client.split.v1"))||0.38;
  function resize(value){
    fraction=Math.min(.66,Math.max(.28,value));workspace.style.setProperty("--chat-width",(100*fraction)+"%");
    divider.setAttribute("aria-valuenow",Math.round(100*fraction));
  }
  divider.setAttribute("aria-valuemin","28");divider.setAttribute("aria-valuemax","66");
  resize(fraction);
  divider.onpointerdown=event=>{if(event.button!==0)return;event.preventDefault();divider.setPointerCapture(event.pointerId);document.body.classList.add("studio-resizing");};
  divider.onpointermove=event=>{if(!divider.hasPointerCapture(event.pointerId))return;const rect=workspace.getBoundingClientRect();resize((event.clientX-rect.left)/rect.width);};
  function finishResize(){document.body.classList.remove("studio-resizing");storage.set("hg.client.split.v1",String(fraction));}
  divider.onlostpointercapture=finishResize;
  divider.ondblclick=()=>{resize(.38);finishResize();};
  divider.onkeydown=event=>{if(event.key!=="ArrowLeft" && event.key!=="ArrowRight")return;event.preventDefault();resize(fraction+(event.key==="ArrowLeft"?-.025:.025));finishResize();};

  const history=makeDialog("会话历史"), guide=makeDialog("使用工作空间");
  history.body.addEventListener("click",event=>{
    if(event.target.closest(".sc-history-item,.sc-new")){history.dialog.close();setMobile("chat");}
  });
  guide.body.innerHTML='<p>在会话里输入任务，或用指令操作右侧工作区。基座由本机服务识别。</p><dl class="studio-keys"><dt>Enter</dt><dd>提交消息</dd><dt>Shift + Enter</dt><dd>换行</dd><dt>/</dt><dd>查找指令与当前领域操作</dd><dt>@</dt><dd>引用领域证据</dd><dt>Ctrl / ⌘ + K</dt><dd>打开会话历史</dd></dl>';
  const library=el("a","","查看领域模板与产品调研");library.href=url("library.html");guide.body.append(library);
  help.onclick=()=>guide.dialog.showModal();
  historyButton.onclick=()=>{client?.refresh?.();history.dialog.showModal();history.body.querySelector("input")?.focus();};
  newButton.onclick=()=>{setMobile("chat");client?.newSession?.();client?.focus?.();};
  document.addEventListener("keydown",event=>{
    if((event.ctrlKey||event.metaKey) && event.key.toLowerCase()==="k"){
      event.preventDefault(); if(!document.querySelector("dialog[open]")) historyButton.click();
    }
  });

  const projectView=window.ProjectPanel?.mount({files,changes,icon,
    insert(text){setMobile("chat");client?.insertText?.(text);client?.focus?.();}
  });
  const terminal=window.TerminalPanel?.mount({
    panel:terminalPane, getSessionId:()=>client?.getState().id, ensureSession:()=>client?.ensureSessionId(),
    insertText(value){setMobile("chat");client?.insertText(value);client?.focus();}
  });
  showView("domain");
  function onReveal(){setMobile("bench");}
  function reveal(id,snapshot){
    const inRecords = key==="embodied" && id.includes(":STEP-") || key==="science" && id.startsWith("STEP-");
    onReveal(); showView(inRecords?"records":"domain");
    const ok=window.DomainSurface?.focusEvidence(id,snapshot);
    const target=document.activeElement;
    if(ok && target && records.contains(target)) showView("records");
    return !!ok;
  }
  function renderWorkspace(container, ctx){
    if(!ctx)return;
    const commands = {
      ocean:[["定位采样层","/layer 125 SA"],["叠加对照","/compare on"]],
      science:[["定位异常帧","/exposure F06"],["排除当前选区","/exclude"]],
      embodied:[["移动挡块","/block D5"],["预演第三步","/frame 3"]],
      logic:[["定位真值行","/row 01"],["更改前提","/premise +H3"]]
    };
    let name, measures;
    if(key==="ocean"){
      name=ctx.profile.id+"  ·  "+ctx.profile.name;
      measures=[["原始观测",ctx.samples.length+" 层"],["有效梯度",ctx.computedGradients[ctx.variable].length+" 段"],["人工复核",ctx.decisions.length+" 项"]];
    }else if(key==="science"){
      name=ctx.runId+"  ·  差分测光序列";
      measures=[["原始曝光",ctx.evidence.filter(e=>e.id.startsWith("FRAME-")).length+" 帧"],["已排除",ctx.excluded.length+" 帧"],["选区",ctx.selectedRange?.length||1]];
    }else if(key==="embodied"){
      name="Episode "+ctx.episode+"  ·  "+ctx.phase;
      measures=[["目标箱",ctx.target],["搬运车",ctx.scene.cart],["执行记录",ctx.totalExecuted+" 步"]];
    }else{
      name=(ctx.exercise==="chain"?"链式蕴涵":"观测反推")+"  ·  命题核验";
      measures=[["已用前提",ctx.premises.filter(p=>p.active).length+" 条"],["真值行",ctx.evidence.length+" 行"],["反例",ctx.result.counterexamples+" 组"]];
    }
    // Preserve focus when moving a plot cursor leaves these summary values unchanged.
    const signature=JSON.stringify([name,measures]);
    if(container.dataset.signature===signature)return;
    container.dataset.signature=signature;
    const sheet=el("div","scope-sheet"), meta=el("div","scope-sheet-head");
    meta.innerHTML=icon("file");meta.append(el("strong","",name));
    const list=el("dl","scope-measures");
    for(const [label,value] of measures){
      const pair=el("div");pair.append(el("dt","",label),el("dd","",String(value)));list.append(pair);
    }
    sheet.append(meta,list);
    const title=el("h3","scope-command-title","领域指令");
    const entries=el("div","scope-commands");
    for(const [label,value] of commands[key]){
      const button=el("button");button.type="button";button.title="填入指令 "+value;
      button.append(el("code","",value),el("span","",label));
      button.onclick=()=>{client?.insertText?.(value);client?.focus?.();};entries.append(button);
    }
    container.replaceChildren(sheet,title,entries);
  }
  if(window.SessionClient){
    client=window.SessionClient.mount({
      panel:chat,history:history.body,domain:key,getContext:()=>window.DomainSurface?.getContext(),
      focusEvidence:reveal,onReveal,renderWorkspace,
      commands:[
        {name:"files",description:"查看当前工作区的文件",action:()=>{setMobile("bench");showView("files");}},
        {name:"diff",description:"查看 Git 差异",action:()=>{setMobile("bench");showView("changes");}},
        {name:"terminal",description:"打开当前会话的项目终端",action:()=>{setMobile("bench");showView("terminal");}}
      ],
      onSessionChange(){if(mode==="terminal")terminal?.refresh();},
      onHistory:()=>historyButton.click(),onConversation:()=>{if(history.dialog.open)history.dialog.close();setMobile("chat");},
      async onOpenFile(path,line){setMobile("bench");showView("files");return projectView.openFile(path,line);}
    });
  }
  if(location.protocol==="http:" || location.protocol==="https:"){
    fetch("/api/runtime").then(response=>response.ok?response.json():null).then(info=>{
      const path=info?.workspace;
      if(typeof path==="string" && path){project.textContent=path.split("/").filter(Boolean).at(-1)||path;project.title=path;}
    }).catch(()=>{});
  }
  document.documentElement.dataset.client="session";
})();
