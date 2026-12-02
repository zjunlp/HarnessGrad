/* Persistent conversation surface. The host chooses the runtime; each turn owns
   its frozen context, attachments, model output, tool activity and approvals. */
window.SessionClient = (() => {
  "use strict";
  const doc = document;
  const profiles = {
    ocean: {name:"海洋观测", title:"查阅海洋剖面", prompts:["解释当前采样层的温盐变化。","哪些相邻梯度会受这个样本影响？"]},
    science: {name:"恒星测光", title:"分析测光序列", prompts:["解释所选曝光对凌星深度的影响。","核对质量标志和汇总文件。"]},
    embodied: {name:"具身仿真", title:"检查搬运任务", prompts:["解释当前搬运计划及下一步动作。","检查路线与障碍是否冲突。"]},
    logic: {name:"命题逻辑", title:"检验当前推论", prompts:["用选中的赋值逐条检查前提。","哪些前提会改变反例数量？"]}
  };
  const iconPaths = {
    send:"m12 19 0-14m-6 6 6-6 6 6", stop:"M6 6h12v12H6z",
    attach:"m8 12 6-6a3 3 0 0 1 4 4l-8 8a5 5 0 0 1-7-7l8-8",
    plus:"M12 5v14M5 12h14", command:"m6 7 4 5-4 5m7 0h5",
    inspect:"M4 6h16v12H4zM8 10h8m-8 4h4", query:"M5 18V6h14v10H9z",
    copy:"M8 8h11v12H8zM5 16H3V3h11v2", close:"m6 6 12 12M18 6 6 18",
    history:"M5 6a8 8 0 1 1-1 9m1-13v5h5m2 0v5l3 2",
    chevron:"m9 5 7 7-7 7", file:"M6 3h9l4 4v14H6zm9 0v5h4",
    waves:"m2 9 4-3 4 3 4-3 4 3 4-3M2 15l4-3 4 3 4-3 4 3 4-3"
  };

  function el(tag, className, value) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }
  function icon(name) {
    const svg = doc.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("viewBox","0 0 24 24");
    svg.setAttribute("width","18"); svg.setAttribute("height","18");
    svg.setAttribute("fill","none"); svg.setAttribute("stroke","currentColor");
    svg.setAttribute("stroke-width","1.7"); svg.setAttribute("stroke-linecap","round");
    svg.setAttribute("stroke-linejoin","round"); svg.setAttribute("aria-hidden","true");
    const path = doc.createElementNS(svg.namespaceURI,"path");
    path.setAttribute("d",iconPaths[name]); svg.append(path); return svg;
  }
  function button(label, cls, fn, glyph, iconOnly=false) {
    const node = el("button",cls); node.type = "button";
    if (glyph) node.append(icon(glyph));
    if (iconOnly) {node.setAttribute("aria-label",label);node.title=label;}
    else node.append(doc.createTextNode(label));
    node.addEventListener("click",fn);return node;
  }
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function uid() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    const bits=crypto.getRandomValues(new Uint8Array(16));
    bits[6]=(bits[6]&15)|64; bits[8]=(bits[8]&63)|128;
    const h=Array.from(bits,b=>b.toString(16).padStart(2,"0")).join("");
    return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join("-");
  }
  function read(key,fallback) {try {return JSON.parse(localStorage.getItem(key))??fallback;} catch {return fallback;}}
  function write(key,value) {try {localStorage.setItem(key,JSON.stringify(value));} catch { /* file origins may disallow storage */ }}
  const imageLimit=2*1024*1024, imagesLimit=3*1024*1024;
  const imageMemory=new Map();
  let imageDatabase;
  function imageDB(){
    if(!imageDatabase)imageDatabase=new Promise(resolve=>{
      try{
        const request=indexedDB.open("harnessgrad-image-drafts-v1",1);
        request.onupgradeneeded=()=>request.result.createObjectStore("images");
        request.onsuccess=()=>resolve(request.result);
        request.onerror=request.onblocked=()=>resolve(null);
      }catch{resolve(null);}
    });
    return imageDatabase;
  }
  async function draftImage(action,id,data){
    if(action==="put")imageMemory.set(id,data);
    if(action==="delete")imageMemory.delete(id);
    if(action==="get"&&imageMemory.has(id))return imageMemory.get(id);
    const db=await imageDB();if(!db)return null;
    return new Promise(resolve=>{
      try{
        const tx=db.transaction("images",action==="get"?"readonly":"readwrite");
        const images=tx.objectStore("images");
        const result=action==="put"?images.put(data,id):action==="get"?images.get(id):images.delete(id);
        tx.oncomplete=()=>{if(action==="put")imageMemory.delete(id);resolve(action==="get"?result.result:true);};
        tx.onabort=tx.onerror=()=>resolve(null);
      }catch{resolve(null);}
    });
  }
  function bytesOf(blob){
    if(typeof blob.arrayBuffer==="function")return blob.arrayBuffer();
    return new Promise((resolve,reject)=>{
      const reader=new FileReader();reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>reject(new Error("无法读取附件。"));reader.readAsArrayBuffer(blob);
    });
  }
  function encodeImage(bytes){
    let binary="";
    for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
    return btoa(binary);
  }
  function imageSize(file){
    if(!file.data)return Number(file.size)||0;
    return file.data.length*3/4-(file.data.endsWith("==")?2:file.data.endsWith("=")?1:0);
  }
  function imageMime(bytes){
    if([137,80,78,71,13,10,26,10].every((n,i)=>bytes[i]===n))return "image/png";
    if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return "image/jpeg";
    if(String.fromCharCode(...bytes.slice(0,4))==="RIFF"&&String.fromCharCode(...bytes.slice(8,12))==="WEBP")return "image/webp";
    return "";
  }
  function safeTime(value) {
    const date=new Date(value);
    return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"}).format(date) : "";
  }
  function referenceList(snapshot) {
    if (!snapshot) return [];
    const surface=window.DomainSurface;
    if (surface?.listEvidence) return surface.listEvidence(snapshot);
    if (Array.isArray(snapshot.evidence)) return snapshot.evidence;
    return (snapshot.samples || []).flatMap(sample=>["CT","SA"].map(variable=>({
      id:sample.evidenceIds[variable],label:sample.pressureDbar+" dbar · "+variable,
      value:sample[variable],unit:snapshot.units[variable]
    })));
  }
  function selected(snapshot) {
    if (!snapshot) return null;
    if (window.DomainSurface?.getSelection) return window.DomainSurface.getSelection(snapshot);
    const oceanId=snapshot.samples?.find(row=>row.pressureDbar===snapshot.selectedPressureDbar)?.evidenceIds?.[snapshot.variable];
    return referenceList(snapshot).find(row=>row.id===(snapshot.selection||oceanId));
  }
  function fact(item) {
    if (!item) return "";
    if (item.value!==undefined) return Number.isFinite(item.value) ? item.value.toLocaleString("en-US",{useGrouping:false,maximumFractionDigits:5})+" "+(item.unit||"") : String(item.value);
    if (item.ratio!==undefined) return "相对通量 "+item.ratio.toFixed(3)+(item.used===false?" · 已排除":"");
    if (item.counterexample!==undefined) return item.counterexample?"反例":item.allPremisesTrue?"满足全部前提":"前提不满足";
    if (item.cell) return "位置 "+item.cell;
    if (item.cart) return "机器人 "+item.cart+" · 挡块 "+item.blocker;
    if (item.plannedActions!==undefined) return "计划 "+item.plannedActions+" 步 · 已执行 "+item.completedActions+" 步";
    if (item.from && item.to) return item.from+" → "+item.to;
    if (item.file) return item.file;
    if (item.passing!==undefined) return item.passing?"检查通过":"待检查";
    return "";
  }
  function contextText(snapshot) {
    const item=selected(snapshot);
    if (!item) return "领域视图正在载入";
    return [item.label,fact(item)].filter(Boolean).join(" · ");
  }

  // All model text is turned into DOM text nodes. Only HTTP(S) links and
  // exact, snapshot-owned evidence identifiers can become interactive.
  function localFile(raw,workspace){
    let path;
    try{path=decodeURIComponent(raw.replace(/^<|>$/g,""));}catch{return null;}
    if(!path||!workspace||/^[a-z][a-z0-9+.-]*:|^\/\/|^~|[\\\x00-\x1f?]/i.test(path))return null;
    const line=path.match(/(?:#L|:)([1-9]\d*)$/);
    if(line)path=path.slice(0,line.index);
    if(path.includes("#")||path.split("/").includes(".."))return null;
    if(path.startsWith("/")){
      const prefix=workspace.replace(/\/+$/,"")+"/";
      if(!path.startsWith(prefix))return null;
      path=path.slice(prefix.length);
    }
    path=path.replace(/^(?:\.\/)+/,"");
    return path && !path.endsWith("/") ? {path,line:line?Number(line[1]):undefined} : null;
  }
  function markdown(text, references, locate, workspace, openFile) {
    const root=doc.createDocumentFragment();
    const known=new Map(references.map(row=>[row.id,row]));
    const token=/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*|\[[^\]\n]{1,160}\]\((?:<[^>\n]+>|[^\s()]+)\)|\[[^\]\n]{1,160}\])/g;
    function inline(parent,source) {
      for (const chunk of source.split(token)) {
        if (!chunk) continue;
        if (chunk.startsWith("\x60") && chunk.endsWith("\x60")) parent.append(el("code",null,chunk.slice(1,-1)));
        else if (chunk.startsWith("**")&&chunk.endsWith("**")) parent.append(el("strong",null,chunk.slice(2,-2)));
        else if (chunk.startsWith("[")) {
          const match=chunk.match(/^\[([^\]]+)\]\((.+)\)$/);
          if (match && /^https?:\/\//i.test(match[2])) {
            const a=el("a",null,match[1]);a.href=match[2];a.target="_blank";a.rel="noopener noreferrer";parent.append(a);
          } else if(match) {
            const file=localFile(match[2],workspace);
            if(file&&openFile){
              const link=button(match[1],"sc-cite sc-project-link",()=>openFile(file));
              link.title=file.path;parent.append(link);
            }else parent.append(doc.createTextNode(chunk));
          } else {
            const item=known.get(chunk.slice(1,-1));
            if (item) {const b=button(item.label,"sc-cite",()=>locate(item));b.title=item.id;parent.append(b);}
            else parent.append(doc.createTextNode(chunk));
          }
        } else parent.append(doc.createTextNode(chunk));
      }
    }
    const lines=String(text||"").replace(/\r\n?/g,"\n").split("\n");
    let i=0;
    const structural = s=>/^(?:#{1,6}\s|[\x60]{3}|>\s?|[-*]\s|\d+[.)]\s)/.test(s);
    while (i < lines.length) {
      const line=lines[i++];
      if (!line.trim()) continue;
      if (/^\x60{3}/.test(line)) {
        const rows=[];
        while(i<lines.length&&!/^\x60{3}/.test(lines[i])) rows.push(lines[i++]);
        if(i<lines.length)i++;
        const pre=el("pre");pre.append(el("code",null,rows.join("\n")));root.append(pre);continue;
      }
      if (line.includes("|") && i<lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i]) && lines[i].includes("|")) {
        const split=s=>s.trim().replace(/^\||\|$/g,"").split("|").map(v=>v.trim());
        const wrap=el("div","sc-table"), table=el("table"), head=table.createTHead().insertRow(), body=table.createTBody();
        for(const value of split(line)){const th=el("th");inline(th,value);head.append(th);}
        i++;
        while(i<lines.length&&lines[i].includes("|")){const row=body.insertRow();for(const value of split(lines[i++]))inline(row.insertCell(),value);}
        wrap.append(table);root.append(wrap);continue;
      }
      const h=line.match(/^(#{1,6})\s+(.*)/);
      if(h){const heading=el(h[1].length<3?"h4":"h5");inline(heading,h[2]);root.append(heading);continue;}
      const list=line.match(/^([-*]|\d+[.)])\s+(.+)/);
      if(list){
        const ordered=/^\d/.test(list[1]), group=el(ordered?"ol":"ul");
        const add=s=>{const li=el("li");inline(li,s);group.append(li);};
        add(list[2]);const next=ordered?/^\d+[.)]\s+(.+)/:/^[-*]\s+(.+)/;
        while(i<lines.length&&next.test(lines[i]))add(lines[i++].replace(next,"$1"));
        root.append(group);continue;
      }
      if(line.startsWith(">")){const quote=el("blockquote");inline(quote,line.replace(/^>\s?/,""));root.append(quote);continue;}
      const p=el("p");inline(p,line);
      while(i<lines.length&&lines[i].trim()&&!structural(lines[i])){
        p.append(el("br"));inline(p,lines[i++]);
      }
      root.append(p);
    }
    return root;
  }

  function mount(options) {
    const {panel, history:historyHost, domain}=options;
    const profile=profiles[domain] || {name:domain,title:"开始工作",prompts:["解释当前选中的对象。"]};
    const getContext=()=>options.getContext?.() ?? window.DomainSurface?.getContext?.();
    const reveal=(id,snapshot)=>options.focusEvidence ? options.focusEvidence(id,snapshot) : window.DomainSurface?.focusEvidence(id,snapshot);
    const useHTTP=!!options.transport || ["http:","https:"].includes(location.protocol);
    const cachePrefix="harnessgrad.studio.v1."+domain+".";
    let scope=cachePrefix+"offline.", runtime=null, sessions=[], current=null;
    let connectionIssue="";
    let initialising=true, submitting=false, viewEpoch=0, stream=null, picks=[], choice=0, files=[], filesLoading=0;
    let localNotes=[], drafts={}, lastSubmission=null, stick=true, sessionSummarySeen="";
    let creatingSession=null, selectionRequest=null, announcedSession=undefined;
    const rendered=new Map();
    const endpoint=id=>"/api/sessions/"+encodeURIComponent(id);
    async function api(path, method="GET", body, signal) {
      if (options.transport) return options.transport(path,method,body,signal);
      const init={method,signal,cache:"no-store"};
      if(body!==undefined){init.headers={"Content-Type":"application/json"};init.body=JSON.stringify(body);}
      const response=await fetch(path,init);
      let value;
      try{value=await response.json();}catch{
        const error=new Error("服务返回了无法读取的响应。");
        error.status=response.status;error.invalidJson=true;throw error;
      }
      if(!response.ok){
        const error=new Error(typeof value.error==="string"?value.error:"请求失败（HTTP "+response.status+"）");
        error.status=response.status;throw error;
      }
      return value;
    }
    panel.classList.add("sc-panel");
    const head=el("div","sc-head"), headings=el("div","sc-headings");
    const kicker=el("span","sc-kicker",profile.name), heading=el("h2","sc-heading","工作会话");
    const status=button("连接中","sc-status",()=>{connection.hidden=!connection.hidden;});
    headings.append(kicker,heading);head.append(headings,status);
    const connection=el("div","sc-connection");connection.hidden=true;
    const feed=el("div","sc-feed");feed.tabIndex=0;feed.setAttribute("aria-label","会话记录");
    feed.addEventListener("scroll",()=>{stick=feed.scrollHeight-feed.clientHeight-feed.scrollTop<72;});
    const notice=el("div","sc-notice");notice.hidden=true;notice.setAttribute("role","status");
    const composer=el("div","sc-composer");
    const contextButton=button("当前对象","sc-context",()=>{contextInfo.hidden=!contextInfo.hidden;});
    contextButton.setAttribute("aria-expanded","false");
    const contextInfo=el("div","sc-context-info");contextInfo.hidden=true;
    contextButton.addEventListener("click",()=>contextButton.setAttribute("aria-expanded",String(!contextInfo.hidden)));
    const chips=el("div","sc-attachments");
    const input=el("textarea","sc-input");input.rows=2;input.maxLength=16000;
    input.placeholder="输入任务或粘贴截图，/ 指令，@ 引用证据";input.setAttribute("aria-label","输入消息或指令");
    input.setAttribute("aria-autocomplete","list");
    const menu=el("div","sc-menu");menu.id="sc-commands-"+domain;menu.setAttribute("role","listbox");menu.hidden=true;
    input.setAttribute("aria-controls",menu.id);
    const actions=el("div","sc-composer-actions"), left=el("div","sc-composer-left");
    const filePicker=el("input");filePicker.type="file";filePicker.multiple=true;filePicker.hidden=true;
    const attach=button("添加图片或文本文件，可直接粘贴截图","sc-attach",()=>filePicker.click(),"attach",true);
    const cmd=button("打开指令","sc-command",()=>{input.value="/";input.focus();changedInput();},"command",true);
    const send=button("发送消息","sc-send",()=>submit(),"send",true);
    const stop=button("停止生成","sc-stop",()=>cancel(),"stop",true);
    left.append(attach,cmd);actions.append(left,send,stop);
    composer.append(contextButton,contextInfo,chips,input,menu,actions,filePicker);
    panel.replaceChildren(head,connection,feed,notice,composer);

    const histHead=el("div","sc-history-head"), newButton=button("新建会话","sc-new",()=>newSession(),"plus");
    histHead.append(el("h2","sc-history-title","会话"),newButton);
    const filter=el("input","sc-history-filter");filter.type="search";filter.placeholder="搜索会话";filter.setAttribute("aria-label","搜索当前领域会话");
    const histList=el("div","sc-history-list");historyHost.replaceChildren(histHead,filter,histList);
    filter.addEventListener("input",renderHistory);
    function notify(message, actionText, fn) {
      notice.replaceChildren();notice.hidden=!message;
      if(message)notice.append(el("span",null,message));
      if(actionText)notice.append(button(actionText,"sc-notice-action",fn));
    }
    function down(){ if(stick)feed.scrollTop=feed.scrollHeight; }
    function draftKey(){return current?.id || "new";}
    function saveDraft(){
      const key=draftKey();
      if(input.value||files.length){
        // Only lightweight image references go in localStorage; the pixels live in IndexedDB.
        const refs=files.map(f=>f.media_type?{name:f.name,media_type:f.media_type,imageKey:f.imageKey}:f);
        drafts[key]={value:input.value,files:refs};
      }else delete drafts[key];
      write(scope+"drafts",drafts);
    }
    function loadDraft(){
      const draft=drafts[draftKey()]||{};
      input.value=draft.value || "";
      files=Array.isArray(draft.files)?draft.files.map(f=>({...f})):[];
      const restoring=files,images=files.filter(f=>f.imageKey);
      renderFiles();closeMenu();
      if(!images.length)return;
      filesLoading++;buttons();
      Promise.all(images.map(async f=>{f.data=await draftImage("get",f.imageKey);})).then(()=>{
        if(restoring!==files)return;
        const missing=images.filter(f=>!f.data);
        if(missing.length){
          files=files.filter(f=>!missing.includes(f));saveDraft();
          notify("请重新添加图片 "+missing.map(f=>f.name).join("、")+"，浏览器未保存这份图片草稿。");
        }
        renderFiles();
      }).finally(()=>{filesLoading--;buttons();});
    }
    function attachmentChip(file,src){
      const chip=el("span",file.media_type?"sc-file sc-image-chip":"sc-file");
      if(file.media_type && src){
        const image=el("img","sc-image-thumb");image.loading="lazy";image.width=48;image.height=40;
        image.alt=file.name+" 缩略图";image.src=src;chip.append(image);
      }else chip.append(icon("file"));
      chip.append(el("span",file.media_type?"sc-image-name":null,file.name));chip.title=file.name;
      return chip;
    }
    function renderFiles(){
      chips.replaceChildren(...files.map((file,index)=>{
        const src=file.data?"data:"+file.media_type+";base64,"+file.data:"";
        const chip=attachmentChip(file,src);
        chip.append(button("移除 "+file.name,"sc-remove",()=>{
          files.splice(index,1);if(file.imageKey)draftImage("delete",file.imageKey);
          renderFiles();saveDraft();buttons();
        },"close",true));return chip;
      }));
      chips.hidden=!files.length;
    }
    async function addFiles(added){
      if(!added.length)return;
      if(initialising||submitting||filesLoading){notify("请等附件读取完成后再添加。");return;}
      const epoch=viewEpoch;
      filesLoading++;buttons();
      const additions=[];
      try{
        if(added.length+files.length>4)throw new Error("每条消息最多可附 4 个文件，其中最多 2 张图片。");
        let count=files.filter(f=>f.media_type).length;
        let imageBytes=files.reduce((n,f)=>n+imageSize(f),0);
        let textBytes=files.reduce((n,f)=>n+(f.text?new TextEncoder().encode(f.text).length:0),0);
        for(const f of added){
          if(f.name?.length>200)throw new Error("附件名称最多 200 个字符。");
          const head=new Uint8Array(await bytesOf(f.slice(0,12)));
          const media=imageMime(head);
          if(f.type.startsWith("image/")||media){
            if(!media||f.type.startsWith("image/")&&media!==f.type)throw new Error("请选择 PNG、JPEG 或 WebP 图片，文件内容须与格式一致。");
            if(++count>2)throw new Error("每条消息最多附 2 张图片。");
            if(f.size>imageLimit)throw new Error((f.name||"这张图片")+" 超过单张 2 MiB 上限。请裁剪所需区域或另存为 JPEG/WebP，再重新添加。");
            if((imageBytes+=f.size)>imagesLimit)throw new Error("每条消息的图片合计最多 3 MiB。请裁剪图片或分两轮发送。");
            const name=f.name||"截图."+media.slice(6).replace("jpeg","jpg");
            additions.push({name,media_type:media,data:encodeImage(new Uint8Array(await bytesOf(f))),imageKey:uid()});
          }else{
            if(f.size>32768)throw new Error("单份文本最大 32 KiB，图片可选 PNG、JPEG 或 WebP。");
            if((textBytes+=f.size)>65536)throw new Error("本条消息的文本附件合计最多 64 KiB。");
            const bytes=await bytesOf(f);let text;
            try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{throw new Error(f.name+" 需要使用 UTF-8 文本编码。");}
            if(/[\u0000-\u0008\u000e-\u001f]/.test(text))throw new Error(f.name+" 包含二进制内容，仅支持文本与 PNG、JPEG、WebP 图片。");
            additions.push({name:f.name||"文本.txt",text});
          }
        }
        if(epoch!==viewEpoch)return;
        const stored=await Promise.all(additions.filter(f=>f.imageKey).map(f=>draftImage("put",f.imageKey,f.data)));
        if(epoch!==viewEpoch){
          for(const f of additions)if(f.imageKey)draftImage("delete",f.imageKey);
          return;
        }
        files.push(...additions);renderFiles();saveDraft();
        notify(stored.some(ok=>!ok)?"图片已添加。此浏览器只能在当前页面保留图片草稿。":"");
      }catch(err){if(epoch===viewEpoch)notify(err.message);}
      finally{filesLoading--;buttons();}
    }
    filePicker.addEventListener("change",()=>{
      const added=Array.from(filePicker.files||[]);filePicker.value="";addFiles(added);
    });
    composer.addEventListener("paste",event=>{
      const clip=event.clipboardData;if(!clip)return;
      let pasted=Array.from(clip.items||[]).filter(i=>i.kind==="file").map(i=>i.getAsFile()).filter(Boolean);
      if(!pasted.length)pasted=Array.from(clip.files||[]);
      if(!pasted.length)return;
      event.preventDefault();
      const text=clip.getData?.("text/plain");if(text)insertText(text);
      addFiles(pasted);
    });
    function keyFor(id){return scope+"notes."+(id||"new");}
    function showConnection(){
      const offlineTitle=connectionIssue==="obsolete"?"服务需更新":runtime?"CLI 未就绪":useHTTP?"未连接":"本地预览";
      status.textContent=initialising?"连接中":runtime?.available?providerName():offlineTitle;
      status.dataset.state=initialising?"connecting":runtime?.available?"online":"offline";
      connection.replaceChildren();
      if(runtime?.available){
        connection.append(el("b",null,providerName()),el("p",null,[runtime.permission,runtime.workspace].filter(Boolean).join(" · ")));
        if(runtime.capability_note)connection.append(el("p",null,runtime.capability_note));
      }else if(connectionIssue==="obsolete") {
        connection.append(el("b",null,"当前服务没有会话接口"),
          el("p",null,"请在原终端按 Ctrl+C，重新运行新版 server.py，然后刷新页面。"),
          el("code",null,"python3 HMI/prototype/server.py"),button("重新连接","sc-reconnect",connect));
      }else if(runtime) {
        connection.append(el("b",null,"当前基座命令不可用"),
          el("p",null,"请在启动服务的终端确认 "+providerName()+" CLI 可执行，再重启服务。"),
          button("重新连接","sc-reconnect",connect));
      }else{
        connection.append(el("b",null,"连接本机运行时"),
          el("p",null,"在项目目录启动本地服务，使用服务地址打开此工作台。"),
          el("code",null,"python3 HMI/prototype/server.py"));
        if(useHTTP)connection.append(button("重新连接","sc-reconnect",connect));
      }
    }
    function providerName(){
      return runtime?.provider==="codex"?"Codex":runtime?.provider==="claude"?"Claude Code":"助手";
    }
    function renderHistory(){
      const needle=filter.value.trim().toLowerCase();histList.replaceChildren();
      const visible=sessions.filter(s=>(s.title||"新会话").toLowerCase().includes(needle));
      for(const s of visible){
        const item=button("","sc-history-item",()=>switchSession(s.id));
        item.disabled=submitting||initialising;item.dataset.session=s.id;
        if(s.id===current?.id)item.setAttribute("aria-current","page");
        item.append(el("b",null,s.title||"新会话"),el("small",null,s.active_turn?"正在运行":safeTime(s.updated_at)));
        histList.append(item);
      }
      if(!visible.length)histList.append(el("p","sc-history-empty",needle?"没有匹配的会话":"暂无会话记录"));
    }
    function updateShell(){
      const title=current?.title||"工作会话";
      heading.textContent=title;heading.title=title;
      const label=[current?.id,title,runtime?.provider,runtime?.available].join("/");
      if(sessionSummarySeen!==label){
        sessionSummarySeen=label;
        document.dispatchEvent(new CustomEvent("session-state-change",{detail:{id:current?.id,title,domain,runtime}}));
      }
      const id=runtime ? current?.id??null : null;
      if(!initialising&&announcedSession!==id){
        announcedSession=id;
        queueMicrotask(()=>{if(announcedSession===id)options.onSessionChange?.(id);});
      }
      buttons();renderHistory();showConnection();
    }
    function buttons(){
      const running=!!current?.active_turn;
      send.hidden=running;stop.hidden=!running;
      send.disabled=initialising||submitting||filesLoading>0||(!input.value.trim()&&!files.some(f=>f.media_type));
      stop.disabled=submitting;newButton.disabled=initialising||submitting||!!creatingSession;
      attach.disabled=submitting||filesLoading>0;cmd.disabled=initialising;
      input.readOnly=submitting||initialising;
    }
    function refresh(){
      let ctx;try{ctx=getContext();}catch{ return; }
      const s=selected(ctx);
      contextButton.replaceChildren(icon("inspect"),el("span",null,s?.label||"当前工作区"));
      contextButton.title=contextText(ctx);
      contextInfo.textContent=s?contextText(ctx)+" · 修订 "+ctx.revision:"领域视图正在载入";
      const line=feed.querySelector(".sc-empty-lead");if(line)line.textContent=s?contextText(ctx):profile.name;
      const workspace=feed.querySelector(".sc-empty-workspace");
      if(workspace)renderWorkspace(workspace,ctx);
      if(!menu.hidden&&input.value.includes("@"))suggest();
    }
    function renderWorkspace(container,ctx){
      if(!options.renderWorkspace||!ctx)return;
      const key=JSON.stringify(ctx);
      if(container._snapshotKey===key)return;
      container._snapshotKey=key;
      options.renderWorkspace(container,ctx);
    }
    function emptyView(){
      const box=el("div","sc-empty"), mark=el("span","sc-emblem");mark.append(icon(domain==="ocean"?"waves":"query"));
      box.append(mark,el("h3","sc-empty-title",profile.title),el("p","sc-empty-lead",contextText(getContext())));
      const prompts=el("div","sc-prompts");
      for(const prompt of profile.prompts){
        const b=button(prompt,"sc-prompt",()=>{input.value=prompt;changedInput();input.focus();});
        b.append(icon("chevron"));prompts.append(b);
      }
      const workspace=el("div","sc-empty-workspace");
      box.append(prompts,workspace);renderWorkspace(workspace,getContext());return box;
    }
    function scrollReset(){stick=true;rendered.clear();feed.replaceChildren();}
    function inspect(item,ctx,holder){
      let found=false;
      try{found=reveal(item.id,ctx)!==false;}catch{found=false;}
      holder.hidden=false;
      const revision=ctx.revision??"—";
      holder.textContent=["发出时 · 修订 "+revision,item.label,fact(item),found?"已定位领域对象":"当前工作区中无法定位此项"].filter(Boolean).join("　·　");
      if(found){
        if(!options.focusEvidence)options.onReveal?.(item.id,ctx);
        document.dispatchEvent(new CustomEvent("session-evidence-selected",{detail:{id:item.id,domain}}));
      }
    }
    function roleBlock(role,name){
      const block=el("div","sc-message");block.dataset.role=role;
      block.append(el("span","sc-speaker",name));
      return block;
    }
    function turnView(turn){
      const article=el("article","sc-turn");article.dataset.turn=turn.id;
      const user=roleBlock("user","你"), prompt=el("div","sc-body sc-user-text",turn.request);
      user.append(prompt);
      if(turn.attachments?.length){
        const attached=el("div","sc-turn-attachments");
        turn.attachments.forEach((f,index)=>{
          const src=f.media_type?endpoint(current.id)+"/turns/"+encodeURIComponent(turn.id)+"/attachments/"+index:"";
          attached.append(attachmentChip(f,src));
        });
        user.append(attached);
      }
      const refView=el("div","sc-reference");refView.hidden=true;
      const currentPick=selected(turn.context);
      if(currentPick){
        const b=button(currentPick.label,"sc-turn-context",()=>inspect(currentPick,turn.context,refView),"inspect");user.append(b);
      }
      const assistant=roleBlock("assistant",providerName()), body=el("div","sc-body sc-markdown");
      const progress=el("details","sc-tools"),summary=el("summary"),events=el("ul");
      progress.append(summary,events);
      const state=el("div","sc-turn-state");state.setAttribute("role","status");
      const controls=el("div","sc-turn-actions");
      const approval=el("div","sc-approval"),question=el("div","sc-question"),plan=el("div","sc-plan");
      assistant.append(plan,progress,body,refView,approval,question,state,controls);
      article.append(user,assistant);feed.append(article);
      const view={article,turn,state,body,controls,progress,summary,events,approval,question,plan,refView,
        key:null,eventKey:null,actionKey:null,approvalKey:null,questionKey:null};
      rendered.set(turn.id,view);updateTurn(view,turn);return view;
    }
    async function openProjectFile(file){
      try{
        const opened=await options.onOpenFile(file.path,file.line);
        if(opened===false)notify("工作区中无法打开 "+file.path+"。");
      }catch(err){notify(err.message||"无法打开这个项目文件。");}
    }
    function updateActivity(view,rows){
      const last=rows.at(-1);
      const key=rows.length+"/"+(last?.seq??last?.label??"");
      if(view.eventKey===key)return;
      view.eventKey=key;
      const open=new Set(Array.from(view.events.querySelectorAll("details[open]"),d=>d.dataset.receipt));
      const records=[],outputs=new Map();
      let plan=null,diff=null;
      for(const event of rows){
        if(event.type==="output"){
          const id=String(event.item_id??event.label??"terminal");
          if(!outputs.has(id)){
            const row={type:"output",id,label:event.label||"命令输出",text:""};
            outputs.set(id,row);records.push(row);
          }
          outputs.get(id).text+=event.text||"";
        }else if(event.type==="diff"){diff=event;}
        else if(event.type==="plan"){plan=event;}
        else if(event.label)records.push(event);
      }
      if(diff?.text)records.push({...diff,id:"diff"});
      view.plan.hidden=!plan?.steps?.length;view.plan.replaceChildren();
      if(!view.plan.hidden){
        const list=el("ol");
        const states={pending:"待处理",inProgress:"进行中",completed:"完成"};
        for(const step of plan.steps){
          const item=el("li");item.dataset.state=step.status;
          item.append(el("span",null,step.step),el("small",null,states[step.status]||step.status));list.append(item);
        }
        view.plan.append(el("h4",null,plan.label||"执行计划"),list);
      }
      view.progress.hidden=!records.length;view.summary.textContent="运行记录 · "+records.length;
      view.events.replaceChildren(...records.map(row=>{
        const item=el("li","sc-event");
        if(row.type==="output"||row.type==="diff"){
          const detail=el("details",row.type==="diff"?"sc-tool-diff":"sc-tool-output");
          detail.dataset.receipt=row.id;detail.open=open.has(row.id);
          detail.append(el("summary",null,row.label),el("pre",null,row.text));item.append(detail);
        }else item.textContent=row.label;
        return item;
      }));
    }
    function updateQuestions(view,turn){
      const pending=turn.pending_question,key=pending?.question_id||"";
      if(key===view.questionKey)return;
      view.questionKey=key;view.question.replaceChildren();view.question.hidden=!key;
      if(!key)return;
      const form=el("form"),readers=[];
      view.question.append(el("h4",null,"需要你的输入"),form);
      for(const [index,q] of pending.questions.entries()){
        const group=el("fieldset");group.append(el("legend",null,q.prompt||q.header||q.id));
        const inputs=[];
        for(const option of q.options||[]){
          const label=el("label","sc-question-option"),field=el("input");
          field.type=q.multiple?"checkbox":"radio";field.name="sc-answer-"+turn.id+"-"+index;field.value=option.label;
          const words=el("span");words.append(el("b",null,option.label));
          if(option.description)words.append(el("small",null,option.description));
          label.append(field,words);group.append(label);inputs.push(field);
        }
        let other=null;
        if(q.allow_other||!inputs.length){
          other=el("input","sc-other");other.type="text";other.placeholder=inputs.length?"其他答案":"输入回答";other.maxLength=2000;
          other.setAttribute("aria-label",q.prompt+" · "+other.placeholder);
          if(!q.multiple){
            other.addEventListener("input",()=>{if(other.value.trim())for(const input of inputs)input.checked=false;});
            for(const input of inputs)input.addEventListener("change",()=>{if(input.checked)other.value="";});
          }
          group.append(other);
        }
        readers.push(()=>[q.id,[...inputs.filter(x=>x.checked).map(x=>x.value),...(other?.value.trim()?[other.value.trim()]:[])]]);
        form.append(group);
      }
      const answer=el("button","sc-answer","提交回答");answer.type="submit";answer.disabled=true;form.append(answer);
      const complete=()=>readers.every(reader=>reader()[1].length>0);
      const update=()=>{answer.disabled=!complete();};form.addEventListener("input",update);form.addEventListener("change",update);
      form.addEventListener("submit",async event=>{
        event.preventDefault();if(answer.disabled||!complete())return;
        const payload={question_id:key,answers:Object.fromEntries(readers.map(fn=>fn()))};
        Array.from(form.elements).forEach(control=>control.disabled=true);
        try{await api(endpoint(current.id)+"/turns/"+turn.id+"/answer","POST",payload);}
        catch(err){Array.from(form.elements).forEach(control=>control.disabled=false);update();notify(err.message);}
      });
    }
    function updateTurn(view,turn){
      view.turn=turn;
      if(turn.text !== view.key){
        const references=referenceList(turn.context);
        view.body.replaceChildren(markdown(turn.text,references,item=>inspect(item,turn.context,view.refView),runtime?.workspace,
          options.onOpenFile?openProjectFile:null));view.key=turn.text;
      }
      updateActivity(view,(turn.events||[]).filter(e=>e.type!=="text"));
      updateQuestions(view,turn);
      const pending=turn.pending_approval, approvalId=pending?.approval_id||"";
      if(view.approvalKey!==approvalId){
        view.approval.hidden=!pending;view.approval.replaceChildren();view.approvalKey=approvalId;
        if(pending){
          const title=el("h4",null,pending.label||"等待操作授权");
          const detail=typeof pending.detail==="string"?pending.detail:"";
          const approve=allow=>async()=>{
            const controls=view.approval.querySelectorAll("button");
            controls.forEach(b=>b.disabled=true);
            try{
              await api(endpoint(current.id)+"/turns/"+turn.id+"/approve","POST",{approval_id:approvalId,allow});
            }catch(err){notify(err.message);controls.forEach(b=>b.disabled=false);}
          };
          view.approval.append(title,el("p",null,detail),button("允许一次","sc-allow",approve(true)),button("拒绝","sc-deny",approve(false)));
        }
      }
      view.article.dataset.status=turn.status;
      view.state.textContent=turn.status==="failed"?(turn.error||"运行失败"):turn.status==="cancelled"?"已停止":turn.status==="running"?(pending?"等待授权":turn.pending_question?"等待回答":turn.text?"正在生成…":"运行中…"):"";
      view.state.hidden=!view.state.textContent;
      const actionKey=[turn.status,Boolean(turn.text)].join("/");
      if(actionKey!==view.actionKey){
        view.controls.replaceChildren();view.actionKey=actionKey;
        if(turn.status==="failed"||turn.status==="cancelled") {
          view.controls.append(button("重试这一步","sc-turn-action",()=>retryTurn(turn)));
        }
        if(turn.text&&turn.status!=="running"){
          view.controls.append(button("复制回复","sc-turn-action",async()=>{
            try{await navigator.clipboard.writeText(view.turn.text);notify("回复已复制。");}catch{notify("浏览器未允许复制，可在消息中选取文本。");}
          },"copy",true));
        }
        view.controls.hidden=!view.controls.children.length;
      }
    }
    function localView(entry){
      const block=roleBlock("local","本地指令");
      block.append(el("b","sc-local-command",entry.command),el("p","sc-local-result",entry.text));
      return block;
    }
    function renderTranscript(){
      scrollReset();
      const all=[...(current?.turns||[]).map(t=>({date:t.created_at,turn:t})),...localNotes.map(n=>({date:n.time,note:n}))];
      all.sort((a,b)=>String(a.date).localeCompare(String(b.date)));
      for(const item of all){if(item.turn)turnView(item.turn);else feed.append(localView(item.note));}
      if(!all.length)feed.append(emptyView());down();
    }

    function stopWatching() {
      if(stream)stream.abort();
      stream=null;
    }
    function summaryOf(session) {
      return {id:session.id,title:session.title||"新会话",domain,updated_at:session.updated_at||new Date().toISOString(),
        turn_count:session.turn_count??session.turns?.length??0,active_turn:session.active_turn||null};
    }
    function register(session){
      const summary=summaryOf(session);
      sessions=[summary,...sessions.filter(s=>s.id!==session.id)];
      sessions.sort((a,b)=>String(b.updated_at).localeCompare(String(a.updated_at)));
      if(!runtime)write(scope+"sessions",sessions);
    }
    function display(session){
      current=session;
      if(current)register(current);
      localNotes=read(keyFor(current?.id),[]);
      write(scope+"active",current?.id||null);
      updateLocation();
      loadDraft();renderTranscript();refresh();updateShell();
      if(current?.active_turn){
        const running=current.turns.find(t=>t.id===current.active_turn);
        if(running)watch(current.id,running);
      }
    }
    function updateLocation(){
      if(!runtime||!current?.id||!["http:","https:"].includes(location.protocol))return;
      const address=new URL(location.href);
      address.searchParams.set("session",current.id);
      history.replaceState(history.state,"",address);
    }
    async function connect(){
      if(creatingSession||submitting)return;
      stopWatching();const epoch=++viewEpoch;
      initialising=true;connectionIssue="";updateShell();
      let warnings="";
      try{
        if(useHTTP){
          try{runtime=await api("/api/runtime");}
          catch(err){
            if(err.status===404||(err.invalidJson&&err.status===200))connectionIssue="obsolete";
            throw err;
          }
          if(!runtime||typeof runtime.available!=="boolean"||typeof runtime.provider!=="string"){
            connectionIssue="obsolete";throw new Error("运行时信息缺少会话服务字段。");
          }
          scope=cachePrefix+encodeURIComponent(runtime.provider+"@"+runtime.workspace)+".";
          const index=await api("/api/sessions?domain="+encodeURIComponent(domain));
          if(epoch!==viewEpoch)return;
          sessions=Array.isArray(index.sessions)?index.sessions:[];
        } else {runtime=null;scope=cachePrefix+"offline.";sessions=read(scope+"sessions",[]);}
      }catch(err){
        if(epoch!==viewEpoch)return;
        runtime=null;scope=cachePrefix+"offline.";sessions=read(scope+"sessions",[]);
        warnings=connectionIssue==="obsolete"?"当前服务没有会话接口。请在原终端 Ctrl+C 后重新启动新版 server.py，并刷新。":"未连接本机服务 · "+err.message;
      }
      drafts=read(scope+"drafts",{});
      let session=null;
      const id=(runtime&&new URLSearchParams(location.search).get("session"))||read(scope+"active",null);
      const latest=sessions.find(s=>s.id===id)||sessions[0];
      if(latest){
        try{session=runtime?await api(endpoint(latest.id)):{...latest,turns:[]};}
        catch(err){warnings="未能载入最近会话 · "+err.message;}
      }
      if(epoch!==viewEpoch)return;
      initialising=false;display(session);
      if(warnings)notify(warnings,"重新连接",connect);
      else notify("");
    }
    async function makeSession(){
      if(runtime)return api("/api/sessions","POST",{domain});
      return {id:"local-"+uid(),domain,title:"本地会话",updated_at:new Date().toISOString(),active_turn:null,turns:[]};
    }
    async function ensureSession(){
      if(current)return current;
      if(creatingSession)return creatingSession;
      creatingSession=makeSession().then(session=>{
        const key=draftKey();current={...session,turns:[]};
        if(drafts[key]){drafts[current.id]=drafts[key];delete drafts[key];write(scope+"drafts",drafts);}
        if(localNotes.length){write(keyFor(current.id),localNotes);write(keyFor(null),[]);}
        register(current);write(scope+"active",current.id);updateLocation();return current;
      });
      buttons();
      try{return await creatingSession;}finally{creatingSession=null;updateShell();}
    }
    async function newSession(){
      if(submitting||initialising||creatingSession)return;
      saveDraft();submitting=true;buttons();
      try{
        selectionRequest=makeSession();
        const session=await selectionRequest;
        viewEpoch++;stopWatching();display({...session,turns:[]});
        lastSubmission=null;notify("");options.onConversation?.();input.focus();
      }catch(err){notify(err.message);}
      finally{selectionRequest=null;submitting=false;updateShell();}
    }
    async function switchSession(id){
      if(submitting||initialising||creatingSession)return;
      if(current?.id===id){options.onConversation?.();return;}
      const epoch=++viewEpoch;saveDraft();stopWatching();
      submitting=true;updateShell();
      try{
        selectionRequest=runtime?api(endpoint(id)):Promise.resolve({...sessions.find(s=>s.id===id),turns:[]});
        const record=await selectionRequest;
        if(epoch!==viewEpoch)return;
        if(record.domain!==domain)throw new Error("该会话属于其他工作区。");
        lastSubmission=null;display(record);notify("");options.onConversation?.();
      }catch(err){
        notify("切换会话失败 · "+err.message);
        const run=current?.turns?.find(t=>t.id===current.active_turn);
        if(run)watch(current.id,run);
      }finally{selectionRequest=null;if(epoch===viewEpoch){submitting=false;updateShell();}}
    }
    async function watch(sid,turn){
      stopWatching();
      const controller=new AbortController();stream=controller;
      const epoch=viewEpoch;
      let cursor=0,steps=[],failures=0;
      const stillActive=()=>!controller.signal.aborted&&epoch===viewEpoch&&current?.id===sid;
      try{
        while(stillActive()){
          let result;
          try{
            result=await api(endpoint(sid)+"/turns/"+encodeURIComponent(turn.id)+"/events?after="+cursor+"&wait=15","GET",undefined,controller.signal);
            if(failures)notify("");failures=0;
          }catch(err){
            if(!stillActive())return;
            failures++;
            if(err.status===404||failures>=4){
              notify("运行连接已中断，可重新读取这轮的进度。","重新连接",()=>watch(sid,turn));return;
            }
            notify("连接中断，正在恢复本轮进度…");
            await new Promise(resolve=>setTimeout(resolve,400*Math.pow(2,failures-1)));
            continue;
          }
          if(!stillActive())return;
          // On reconnect, replay activities once from seq zero. Keep the stored
          // history visible until the first response arrives.
          for(const event of result.events||[])if(event.seq>cursor&&event.type!=="text")steps.push(event);
          cursor=result.cursor;
          turn.events=steps;turn.text=result.text||"";turn.status=result.status;
          turn.error=result.error||"";turn.pending_approval=result.pending_approval||null;
          turn.pending_question=result.pending_question||null;
          const view=rendered.get(turn.id);if(view)updateTurn(view,turn);
          down();
          if(turn.status!=="running"){
            if(notice.textContent==="正在停止本轮。")notify("");
            current.active_turn=null;current.updated_at=new Date().toISOString();register(current);
            updateShell();
            try {
              const index=await api("/api/sessions?domain="+encodeURIComponent(domain));
              if(!stillActive())return;
              sessions=index.sessions;
              const s=sessions.find(s=>s.id===sid);
              if(s) {current.title=s.title;current.updated_at=s.updated_at;}
              updateShell();
            }catch{ /* The finished turn is already visible and persisted. */ }
            return;
          }
        }
      }catch(err){if(stillActive())notify(err.message,"重新连接",()=>watch(sid,turn));}
      finally{if(stream===controller)stream=null;}
    }
    async function cancel(){
      const sid=current?.id,tid=current?.active_turn;
      if(!sid||!tid)return;
      stop.disabled=true;
      try{
        await api(endpoint(sid)+"/turns/"+encodeURIComponent(tid)+"/cancel","POST",{});
        if(current?.id===sid){
          const turn=current.turns.find(t=>t.id===tid);
          if(!stream&&turn)watch(sid,turn);
          if(current.active_turn)notify("正在停止本轮。");
        }
      }catch(err){notify(err.message);}finally{buttons();}
    }
    async function sendPayload(payload,clientId,clearDraft=true){
      if(submitting||initialising||current?.active_turn)return;
      if(!runtime?.available){
        connection.hidden=false;notify("尚未连接可用的运行时，消息已保留为草稿。");return;
      }
      submitting=true;buttons();notify("");
      try{
        const session=await ensureSession(), sid=session.id;
        lastSubmission={sid,payload,clientId,clearDraft};
        const started=await api(endpoint(sid)+"/turns","POST",{...payload,client_id:clientId});
        if(!started.id)throw new Error("服务没有返回运行编号。");
        let turn=session.turns.find(t=>t.id===started.id);
        if(!turn){
          const attachments=payload.attachments.map(f=>f.media_type?{name:f.name,media_type:f.media_type,size:imageSize(f)}:f);
          turn={id:started.id,...payload,attachments,status:started.status||"running",text:"",events:[],created_at:new Date().toISOString()};
          session.turns.push(turn);
        }
        session.active_turn=started.id;
        if(session.turns.length===1)session.title=payload.request.slice(0,54);
        session.updated_at=new Date().toISOString();session.turn_count=session.turns.length;register(session);
        if(clearDraft){
          input.value="";
          for(const f of files)if(f.imageKey)draftImage("delete",f.imageKey);
          files=[];renderFiles();saveDraft();closeMenu();
        }
        lastSubmission=null;
        renderTranscript();watch(sid,turn);options.onConversation?.();
      }catch(err){
        const attempt=lastSubmission;
        if(attempt)notify(err.message,"重试提交",()=>{
          if(current?.id===attempt.sid)sendPayload(attempt.payload,attempt.clientId,attempt.clearDraft);
        });
        else notify(err.message);
      }finally{submitting=false;updateShell();}
    }
    async function retryTurn(turn) {
      if(current?.active_turn){notify("请先等待当前回复完成，或停止生成。");return;}
      const sid=current.id,attachments=[];
      try{
        for(const [i,f] of (turn.attachments||[]).entries()){
          if(!f.media_type){attachments.push({...f});continue;}
          const image=await fetch(endpoint(sid)+"/turns/"+encodeURIComponent(turn.id)+"/attachments/"+i,{cache:"no-store"});
          if(!image.ok)throw new Error("无法读取历史图片 "+f.name+"。");
          const pixels=new Uint8Array(await image.arrayBuffer());
          if(pixels.length>imageLimit||imageMime(pixels)!==f.media_type)throw new Error("历史图片内容无法验证。");
          attachments.push({name:f.name,media_type:f.media_type,data:encodeImage(pixels)});
        }
        if(sid===current?.id)await sendPayload({request:turn.request,context:clone(turn.context),attachments},uid(),false);
      }catch(err){notify(err.message);}
    }
    function record(command,text) {
      const entry={command,text,time:new Date().toISOString()};
      localNotes.push(entry);write(keyFor(current?.id),localNotes);
      if(!runtime&&current){
        current.title=current.title==="本地会话"?command:current.title;
        current.updated_at=entry.time;register(current);renderHistory();
      }
      feed.querySelector(".sc-empty")?.remove();feed.append(localView(entry));stick=true;down();
    }
    function showHistory(){
      const dialog=historyHost.closest("dialog");
      if(options.onHistory)options.onHistory();else if(dialog&&!dialog.open)dialog.showModal();
      historyHost.scrollIntoView?.({block:"nearest"});filter.focus();
    }
    function downloadSnapshot(){
      const snapshot=getContext();if(!snapshot)throw new Error("领域视图尚未就绪。");
      const blob=new Blob([JSON.stringify(snapshot,null,2)+"\n"],{type:"application/json"});
      const link=el("a");const url=URL.createObjectURL(blob);link.href=url;link.download=domain+"-r"+snapshot.revision+".json";
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1500);
      return "已导出修订 "+snapshot.revision+" 的领域证据。";
    }
    function commandList(){
      const builtin=[
        {name:"help",description:"列出此工作区的指令",run:()=>commandList().map(c=>"/"+c.name+"　"+c.description).join("\n")},
        {name:"status",description:"查看基座、目录与会话权限",run:()=>{
          if(!runtime)return connectionIssue==="obsolete"?"当前服务缺少会话接口，请重启新版服务。":"当前未连接基座，可使用本地领域指令。";
          return [providerName()+" · "+(runtime.version||"版本未知"),"目录　"+runtime.workspace,
            "权限　"+runtime.permission,"会话　"+(current?.title||"新会话"),runtime.capability_note].filter(Boolean).join("\n");
        }},
        {name:"context",description:"查看当前观测及修订",run:()=>contextText(getContext())+" · 修订 "+(getContext()?.revision??"—")},
        {name:"inspect",description:"定位一条领域证据",usage:"/inspect ID",run:args=>{
          const snapshot=getContext(), rows=referenceList(snapshot);
          if(!args) return rows.map(item=>item.id+"　"+item.label).join("\n");
          const item=rows.find(row=>row.id===args||row.label===args);
          if(!item)throw new Error("未找到该证据，可输入 /inspect 查看编号。");
          if(reveal(item.id,snapshot)===false)throw new Error("当前视图无法定位该对象。");
          if(!options.focusEvidence)options.onReveal?.(item.id,snapshot);
          return [item.label,fact(item)].filter(Boolean).join(" · ");
        }},
        {name:"new",description:"新建独立会话",action:newSession},
        {name:"history",description:"查找历史会话",action:showHistory},
        {name:"stop",description:"停止当前生成",action:()=>current?.active_turn?cancel():notify("当前没有运行中的任务。")},
        {name:"export",description:"导出当前证据文件",run:downloadSnapshot}
      ];
      const more=typeof options.commands==="function"?options.commands():options.commands;
      const domainCommands=[...(window.DomainSurface?.commands||[]),...(more||[])];
      const names=new Set(builtin.map(c=>c.name));
      for(const item of domainCommands){
        if(names.has(item.name))continue;names.add(item.name);
        builtin.push({...item,run:item.execute||item.run});
      }
      return builtin;
    }
    function closeMenu(){
      menu.hidden=true;menu.replaceChildren();picks=[];choice=0;input.removeAttribute("aria-activedescendant");
    }
    function accept(which){
      if(which.kind==="command"){
        input.value="/"+which.value+" ";input.focus();saveDraft();closeMenu();buttons();
        if(which.item.action || ["help","context","export","status"].includes(which.value))submit();
      }else{
        const end=input.selectionStart, before=input.value.slice(0,end);
        const replacement=which.kind==="file"?which.value:"["+which.value+"]";
        input.setRangeText(replacement+" ",before.lastIndexOf("@"),end,"end");input.focus();changedInput();closeMenu();
      }
    }
    function highlight(next){
      if(!picks.length)return;
      choice=(next+picks.length)%picks.length;
      Array.from(menu.children).forEach((item,i)=>item.setAttribute("aria-selected",String(i===choice)));
      const active=menu.children[choice];input.setAttribute("aria-activedescendant",active.id);
      active.scrollIntoView?.({block:"nearest"});
    }
    function suggest(){
      const before=input.value.slice(0,input.selectionStart);
      const slash=before.match(/^\/([^\s/]*)$/), at=before.match(/(?:^|\s)@([^\s@]*)$/);
      if(!slash&&!at){closeMenu();return;}
      if(slash){
        const query=slash[1].toLowerCase();
        picks=commandList().filter(c=>c.name.toLowerCase().includes(query)||c.description.includes(query)).map(c=>(
          {kind:"command",value:c.name,title:c.usage||"/"+c.name,subtitle:c.description,item:c}));
      }else{
        const query=at[1].toLowerCase();
        picks=referenceList(getContext()).map(e=>({kind:"evidence",value:e.id,title:e.label,subtitle:e.id}));
        for(const file of files)picks.push({kind:"file",value:file.name,title:file.name,subtitle:"本条消息的附件"});
        picks=picks.filter(p=>(p.value+" "+p.title).toLowerCase().includes(query));
      }
      if(!picks.length){closeMenu();return;}
      choice=0;menu.replaceChildren(...picks.map((p,i)=>{
        const row=button("","sc-option",()=>accept(p));row.id="sc-opt-"+domain+"-"+i;
        row.tabIndex=-1;row.setAttribute("role","option");row.setAttribute("aria-selected",String(i===0));
        row.addEventListener("mousedown",e=>e.preventDefault());
        row.append(el("b",null,p.title),el("small",null,p.subtitle));return row;
      }));
      menu.hidden=false;input.setAttribute("aria-activedescendant",menu.firstChild.id);
    }
    function changedInput(){lastSubmission=null;saveDraft();suggest();buttons();}
    function insertText(value){
      const text=String(value);const start=input.selectionStart??input.value.length,end=input.selectionEnd??start;
      if(input.value.length-end+start+text.length>16000){notify("消息长度最多 16000 个字符。");return false;}
      input.setRangeText(text,start,end,"end");input.focus();changedInput();return true;
    }
    function addAttachment(file){
      if(!file||typeof file.name!=="string"||!file.name.trim()||file.name.length>200||typeof file.text!=="string")return false;
      const size=f=>new TextEncoder().encode(f.text||"").length;
      if(submitting||filesLoading||files.length>=4||size(file)>32768||files.reduce((n,f)=>n+size(f),size(file))>65536){
        notify("每轮可附 4 个文本文件，每个 32 KiB，总计 64 KiB。");return false;
      }
      files.push({name:file.name,text:file.text});renderFiles();saveDraft();buttons();return true;
    }
    async function submit(){
      if(initialising||submitting||filesLoading)return;
      const request=input.value.trim() || (files.some(f=>f.media_type)?"请查看所附图片。":"");if(!request)return;
      const match=request.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
      const cmd=match&&commandList().find(c=>c.name===match[1].toLowerCase());
      closeMenu();
      if(cmd){
        if(cmd.action){
          input.value="";saveDraft();buttons();
          try{await cmd.action();}catch(err){notify(err.message);}
          return;
        }
        try{
          // Local commands have a genuine command transcript even without a model.
          if(!current){submitting=true;buttons();await ensureSession();}
          const result=await cmd.run(match[2]?.trim()||"");
          record(request,typeof result==="string"?result:"已完成。");
          input.value="";saveDraft();notify("");refresh();
        }catch(err){notify(err.message);}
        finally{submitting=false;updateShell();}
        return;
      }
      const snapshot=getContext();
      if(!snapshot){notify("领域视图正在载入，请稍后重试。");return;}
      if(current?.active_turn){notify("当前任务正在运行，草稿已保留。");return;}
      const payload={request,context:clone(snapshot),attachments:files.map(f=>f.media_type?{name:f.name,media_type:f.media_type,data:f.data}:{...f})};
      // A lost response to the first POST must never start a duplicate turn.
      const sameAttempt=lastSubmission?.sid===current?.id && lastSubmission && JSON.stringify(lastSubmission.payload)===JSON.stringify(payload);
      await sendPayload(payload,sameAttempt?lastSubmission.clientId:uid());
    }
    input.addEventListener("input",changedInput);
    input.addEventListener("keydown",e=>{
      if(e.isComposing||e.keyCode===229)return;
      if(!menu.hidden){
        if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();highlight(choice+(e.key==="ArrowDown"?1:-1));return;}
        if(e.key==="Escape"){e.preventDefault();closeMenu();return;}
        if(e.key==="Tab"||(e.key==="Enter"&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey)){
          e.preventDefault();
          if(e.key==="Enter"&&picks[choice].kind==="command"&&input.value.trim()==="/"+picks[choice].value)submit();
          else accept(picks[choice]);return;
        }
      }
      if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();submit();}
    });
    composer.addEventListener("focusout",()=>setTimeout(()=>{if(!composer.contains(document.activeElement))closeMenu();},0));
    window.addEventListener("domain-context-change",refresh);
    window.addEventListener("domain-surface-ready",refresh);
    const ready=connect();
    async function ensureSessionId(){
      await ready;
      if(!runtime)return null;
      if(selectionRequest)await selectionRequest;
      return (await ensureSession()).id;
    }
    return {ready,refresh,focus:()=>input.focus(),newSession,openHistory:showHistory,insertText,addAttachment,
      ensureSessionId,
      getState:()=>({id:current?.id,domain,runtime:runtime?{...runtime}:null,activeTurn:current?.active_turn||null})};
  }
  return {mount};
})();
