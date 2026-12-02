/* Shared handoff for the teaching cases. Domain code owns all local calculations. */
window.CaseReview = (() => {
  function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function button(label, handler) {
    const el = node("button", label);
    el.type = "button";
    el.addEventListener("click", handler);
    return el;
  }
  function attachConfig(parent, label, input) {
    const wrapper = node("label");
    wrapper.append(node("span", label), input);
    parent.append(wrapper);
  }
  function mount({domain, getContext, focusEvidence, defaultRequest}) {
    const host = document.getElementById("agent-review");
    host.classList.add("case-review");
    const header = node("div", undefined, "cr-head");
    const summary = node("p");
    const brief = node("details");
    const preview = node("pre");
    const manifest = node("div", undefined, "cr-manifest");
    const sourceTitle = node("summary");
    const raw = node("details", undefined, "cr-raw");
    raw.append(node("summary","原始快照 JSON"),preview);
    const running = node("span", "", "cr-status");
    running.setAttribute("role", "status");
    const engine = node("select");
    for (const [id, label] of [["codex","Codex"],["claude","Claude Code"]]) {
      const op = node("option", label); op.value = id; engine.append(op);
    }
    const request = node("textarea");
    request.value = defaultRequest;
    request.maxLength = 1800;
    request.rows = 2;
    const viewer = node("div", undefined, "cr-answer");
    viewer.hidden = true;
    const responseHeading = node("h3");
    const responseMeta = node("p");
    const responseText = node("div", undefined, "cr-text");
    const trace = node("details");
    const events = node("ul");
    trace.append(node("summary","模型调用事件"), events);
    const cited = node("pre", "", "cr-original");
    cited.hidden = true;
    viewer.append(responseHeading, responseMeta, responseText, cited, trace);
    let status = null, pending = false, last = null;
    const send = button("发送给 Codex", submit);
    const download = button("导出证据 JSON", () => {
      const ctx = getContext(), href = URL.createObjectURL(new Blob([JSON.stringify(ctx, null, 2)+"\n"], {type:"application/json"}));
      const link = node("a"); link.href = href; link.download = domain+"-r"+ctx.revision+".json";
      host.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1500);
    });
    send.className = "cr-send";
    header.append(node("h2","交给领域 Agent"),download);
    brief.append(sourceTitle,manifest,raw);
    let manifestKey = "";
    manifest.addEventListener("click", event => {
      const target = event.target.closest("button[data-locate-evidence]");
      if (target) focusEvidence(target.dataset.locateEvidence);
    });
    const controls = node("div", undefined, "cr-fields");
    attachConfig(controls,"本地引擎",engine);
    attachConfig(controls,"问题",request);
    const actions = node("div", undefined, "cr-actions");
    actions.append(send,running);
    host.append(header,summary,brief,controls,actions,viewer);
    engine.addEventListener("change",refresh);
    function presentCitation(snapshot, item) {
      const current = getContext().evidence.find(row => row.id === item.id);
      if (current) {
        host.dispatchEvent(new Event("workspace-locate", {bubbles:true}));
        focusEvidence(item.id);
      }
      cited.hidden = false;
      cited.textContent = "发送时的证据 · 修订 "+snapshot.revision+"\n"+JSON.stringify(item,null,2)+
        (current ? "" : "\n当前状态中已没有此对象。");
    }
    function showReply(reply) {
      viewer.hidden = false;
      cited.hidden = true;
      responseHeading.textContent = reply.title;
      responseText.replaceChildren();
      const references = new Map((reply.snapshot?.evidence || []).map(row=>[row.id,row]));
      for (const token of reply.text.split(/(\[[^\]\n]{1,100}\])/g)) {
        const evidence = token.startsWith("[") && token.endsWith("]") && references.get(token.slice(1,-1));
        if (evidence) {
          const link = button(token, () => presentCitation(reply.snapshot,evidence));
          link.className="cr-citation"; responseText.append(link);
        } else responseText.append(document.createTextNode(token));
      }
      trace.hidden = !reply.events?.length;
      events.replaceChildren(...(reply.events || []).map(e=>node("li",String(e.label || e.type))));
      refresh();
    }
    function refresh() {
      const ctx = getContext();
      const selected = ctx.evidence.find(item => item.id === ctx.selection);
      summary.textContent = "当前对象　"+(selected?.label || ctx.selection)+"　·　修订 "+ctx.revision;
      sourceTitle.textContent = "查看将要发送的 "+ctx.evidence.length+" 条证据";
      const signature = JSON.stringify(ctx.evidence.map(item => [item.id,item.label]));
      if (signature !== manifestKey) {
        manifestKey = signature;
        manifest.replaceChildren(...ctx.evidence.map(item => {
          const locate = node("button"); locate.type="button"; locate.dataset.locateEvidence=item.id;
          locate.append(node("span",item.label),node("code",item.id));
          return locate;
        }));
      }
      for (const item of manifest.children) {
        if (item.dataset.locateEvidence === ctx.selection) item.setAttribute("aria-current","true");
        else item.removeAttribute("aria-current");
      }
      preview.textContent = JSON.stringify(ctx,null,2);
      const name = engine.selectedOptions[0].textContent;
      send.textContent = pending ? "等待回复…" : "发送给 "+name;
      send.disabled = pending;
      engine.disabled = pending;
      running.textContent = pending ? "正在处理发送时的快照。" : status?.[engine.value+"_available"] ? "本地 CLI 可用" :
        status ? "本机尚未检测到所选 CLI" : "本地演示模式 · 可直接导出证据";
      if (last?.snapshot) {
        const old=JSON.stringify(ctx)!==last.key;
        responseMeta.textContent = "发送时 · "+last.snapshot.selection+" · 修订 "+last.snapshot.revision+(old?"　当前证据已变化。":"");
      } else responseMeta.textContent = "";
    }
    async function submit() {
      if (pending) return;
      const name = engine.selectedOptions[0].textContent, provider=engine.value;
      if (!request.value.trim()) {request.focus();running.textContent="请填写问题。";return;}
      if (!status?.[provider+"_available"]) {
        last={title:"连接本地 "+name,text:status ? "请在本机安装并登录所选 CLI，然后重新启动服务。" :
          "在工作区根目录运行 python3 HMI/prototype/server.py，通过 http://127.0.0.1:8765/cases.html 打开案例。当前页面的领域操作和证据导出可离线完成。"};
        showReply(last); return;
      }
      const key=JSON.stringify(getContext()), snapshot=JSON.parse(key);
      pending=true; last=null; viewer.hidden=true; refresh();
      try {
        const response=await fetch("/api/"+domain+"/"+provider,{method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({request:request.value.trim(),context:snapshot})});
        const body=await response.json();
        if (!response.ok) throw new Error(body.error || "本地服务未完成请求。");
        if (body.provider!==provider || body.domain!==domain || typeof body.text!=="string" || !body.text.trim())
          throw new Error("回复的引擎、领域或正文与请求不符。");
        last={title:name+" 的回复",text:body.text,events:Array.isArray(body.events)?body.events:[],snapshot,key};
      } catch (err) {last={title:"调用未完成",text:String(err.message),snapshot,key};}
      finally {pending=false; showReply(last);}
    }
    refresh();
    if (["http:","https:"].includes(location.protocol)) {
      fetch("/api/status").then(r=>r.ok?r.json():null).then(value=>{
        if(value && typeof value.codex_available==="boolean")status=value;
        refresh();
      }).catch(()=>{});
    }
    return {refresh};
  }
  return {mount};
})();
