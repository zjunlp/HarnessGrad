/* Shared navigation and review drawer. Domain modules own selection and evidence. */
(() => {
  "use strict";
  const script = document.currentScript;
  const base = new URL(".", script.src);
  const url = path => new URL(path, base).href;
  const cases = [
    {key:"ocean", title:"海洋剖面审阅", family:"数据审阅", path:"index.html", keys:"ocean profile 海洋 盐度 观测"},
    {key:"science", title:"恒星测光复核", family:"数据审阅", path:"science/index.html", keys:"science stellar 科学 天文 曝光 OSWorld"},
    {key:"embodied", title:"桌面搬运规划", family:"空间规划", path:"embodied/index.html", keys:"embodied robot 具身 仿真 机器人"},
    {key:"logic", title:"命题反例核验", family:"推理矩阵", path:"logic/index.html", keys:"logic 逻辑 命题 真值 推理"}
  ];
  const shapes = {
    ocean:'<path d="M2 8c3-4 5 4 9 0s6 4 11 0M2 14c3-4 5 4 9 0s6 4 11 0"/>',
    science:'<path d="M2 13h4l3-8 4 14 3-9 2 3h4"/>',
    embodied:'<path d="M5 6h7v9h6"/><circle cx="4.5" cy="6" r="2.5"/><rect x="16" y="13" width="5" height="5" rx="1"/>',
    logic:'<rect x="3" y="3" width="7" height="7" rx="1.3"/><rect x="14" y="3" width="7" height="7" rx="1.3"/><rect x="3" y="14" width="7" height="7" rx="1.3"/><path d="m14 18 2.5 2.5L22 14"/>',
    search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.8 4.8"/>',
    agent:'<path d="M17 4h3v12h-4l-4 4v-4H4V4h3"/><path d="m12 3 .9 2.6L15.5 7l-2.6 1.2L12 11l-1.1-2.8L8.4 7l2.5-1.4z"/>',
    close:'<path d="m6 6 12 12M18 6 6 18"/>',
    terminal:'<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h4"/>'
  };
  const icon = name => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.65">'+shapes[name]+'</svg>';
  const body = document.body;
  const active = cases.find(item => item.key === body.dataset.workspace);
  const trigger = (label, content, className) => {
    const element = document.createElement("button");
    element.type = "button"; element.className = className;
    element.setAttribute("aria-label", label); element.innerHTML = content;
    return element;
  };
  const header = document.createElement("header");
  header.className = "ws-header";
  header.innerHTML = '<div class="ws-bar"><a class="ws-brand" aria-label="HarnessGrad 模板库"><i aria-hidden="true"><b></b><b></b><b></b></i>HarnessGrad</a><span class="ws-crumb"></span><div class="ws-actions"></div></div>';
  header.querySelector(".ws-brand").href = url("cases.html");
  const isGuide = body.dataset.workspace === "guide";
  const pageTitle = isGuide ? "模板设计与接入" : "交互模板库";
  header.querySelector(".ws-crumb").textContent = active ? active.family + " / " + active.title : pageTitle;
  const previous = body.querySelector(":scope > header");
  if (previous) previous.replaceWith(header);
  else body.prepend(header);
  function dialog(label, type) {
    const el = document.createElement("dialog");
    el.className = "ws-dialog ws-"+type;
    el.setAttribute("aria-label",label);
    el.innerHTML = '<div class="ws-dialog-head"><h2></h2></div><div class="ws-dialog-body"></div>';
    el.querySelector("h2").textContent = label;
    const close = trigger("关闭"+label,icon("close"),"ws-icon-btn");
    el.firstChild.append(close);
    close.addEventListener("click", () => el.close());
    el.addEventListener("click", event => { if(event.target===el){
      const rect=el.getBoundingClientRect();
      if(event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) el.close();
    }});
    body.appendChild(el); return el;
  }
  const tools = header.querySelector(".ws-actions");
  const jump = trigger("切换工作台", icon("search")+'<span>切换工作台</span><kbd>Ctrl K</kbd>',"ws-button");
  if (/Mac|iPhone|iPad/.test(navigator.platform)) jump.querySelector("kbd").textContent = "⌘ K";
  tools.append(jump);
  const palette = dialog("切换工作台","palette"), listHost = palette.querySelector(".ws-dialog-body");
  const search = document.createElement("input");
  search.type="search"; search.placeholder="输入领域、任务或模板名称"; search.setAttribute("aria-label","查找工作台");
  const results=document.createElement("nav"); results.className="ws-results"; results.setAttribute("aria-label","匹配的工作台");
  const noResults = document.createElement("p"); noResults.textContent="没有匹配的工作台。可以试试「数据」或「逻辑」。";
  listHost.append(search,results,noResults);
  const all = [...cases,
    {key:"logic",title:"全部交互模板",family:"模板库",path:"cases.html",keys:"home all 模板库"},
    {key:"terminal",title:"模板设计与接入",family:"设计说明",path:"templates.html",keys:"指南 研究 文档 组件 接入 guide"}];
  for (const item of all) {
    const link = document.createElement("a"); link.href = url(item.path);
    link.innerHTML = '<i>'+icon(item.key)+'</i><span></span><small></small>';
    link.querySelector("span").textContent=item.title; link.querySelector("small").textContent=item.family;
    const currentPath = active?.path ?? (isGuide ? "templates.html" : "cases.html");
    if (item.path === currentPath) link.setAttribute("aria-current","page");
    results.append(link);
  }
  function filter() {
    const query=search.value.trim().toLowerCase();
    Array.from(results.children).forEach((link,i)=>{
      const item=all[i]; link.hidden=!(item.title+item.family+item.keys).toLowerCase().includes(query);
    });
    noResults.hidden=!!results.querySelector("a:not([hidden])");
  }
  function showPalette() {
    if(document.querySelector("dialog[open]"))return;
    search.value=""; filter(); palette.showModal(); search.focus();
  }
  filter(); search.addEventListener("input",filter);
  listHost.addEventListener("keydown", event=>{
    const visible=Array.from(results.querySelectorAll("a:not([hidden])"));
    if(event.key==="Enter" && event.target===search && visible[0]) { event.preventDefault(); visible[0].click(); return; }
    if(!["ArrowDown","ArrowUp"].includes(event.key) || !visible.length)return;
    event.preventDefault(); const i=visible.indexOf(document.activeElement);
    const down = event.key === "ArrowDown";
    let next = down ? 0 : visible.length - 1;
    if (i >= 0) next = (i + (down ? 1 : -1) + visible.length) % visible.length;
    visible[next].focus();
  });
  jump.addEventListener("click",showPalette);
  document.addEventListener("keydown",event=>{
    if((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==="k") {event.preventDefault();showPalette();}
  });
  if (!active) {
    const connection=trigger("本地接入",icon("terminal")+'<span>本地接入</span>',"ws-button ws-accent");
    const help=dialog("连接本机 Codex 或 Claude Code","connect");
    help.querySelector(".ws-dialog-body").innerHTML='<p>离线打开即可操作四个案例。要向模型提问，在已登录 CLI 的本机，从仓库根目录运行</p><pre>python3 HMI/prototype/server.py</pre><p>在本机浏览器打开 <a href="http://127.0.0.1:8765/cases.html">本地模板库</a>，进入案例后点击「Agent 审阅」。</p>';
    connection.onclick=()=>help.showModal();tools.append(connection);
    return;
  }
  const open=trigger("打开 Agent 审阅",icon("agent")+'<span>Agent 审阅</span>',"ws-button ws-accent");
  tools.append(open);
  const panel=dialog("Agent 审阅","drawer"), content=panel.querySelector(".ws-dialog-body");
  let marker=null, moved=null;
  function restore() {
    if(!marker)return;
    marker.replaceWith(moved); marker=null; moved=null;
  }
  panel.addEventListener("close",()=>{if(!panel.open)restore();});
  panel.addEventListener("workspace-locate",()=>{
    if(panel.open){panel.close();restore();}
  });
  open.addEventListener("click",()=>{
    restore();
    const ocean=active.key==="ocean";
    moved=document.querySelector(ocean?"#handoff .ask":"#agent-review");
    if(!moved)return;
    marker=document.createComment("inline review");moved.before(marker);
    content.replaceChildren();
    if(ocean) {
      const context=JSON.parse(document.getElementById("context").textContent);
      const current=document.createElement("p"); current.className="ws-object";
      current.textContent=context.profile.id+" · "+context.selectedPressureDbar+" dbar · "+context.variable+" · 修订 "+context.revision;
      const download = document.createElement("button");
      download.type = "button";
      download.className = "secondary";
      download.textContent = "导出证据 JSON";
      download.addEventListener("click", () => document.getElementById("export").click());
      const evidence=document.createElement("details"), summary=document.createElement("summary"), pre=document.createElement("pre");
      summary.textContent="查看将要发送的证据";pre.textContent=JSON.stringify(context,null,2);evidence.append(summary,pre);
      const selection = document.createElement("div");
      selection.className = "ws-selection";
      selection.append(current, download);
      content.append(selection,evidence);
    }
    content.append(moved);panel.showModal();
  });
  // Restore the original work area before the domain's citation handler focuses it.
  panel.addEventListener("click", event=>{
    const item=event.target.closest(".citation,#original-selection,[data-locate-evidence]");
    if(item && panel.open){panel.close();restore();}
  },true);
})();
