/* Runs in disposable file:// copies of the delivered pages using Firefox. */
window.addEventListener("load", () => {
  const by=id=>document.getElementById(id), one=selector=>document.querySelector(selector);
  let checks=0;
  function check(value,message){if(!value)throw new Error(message);checks++;}
  function key(target,name,extras={}){
    target.dispatchEvent(new KeyboardEvent("keydown",{key:name,bubbles:true,cancelable:true,...extras}));
  }
  try {
    const domain=document.body.dataset.workspace;
    const params=new URLSearchParams(location.search);
    if(params.has("pressure")){
      check(by("layer-title").textContent.includes("1000") && !by("ref-overlay").checked,"catalog layer and overlay restored");
    }
    if(params.has("blocker")){
      check(by("plan-count").textContent==="14" && by("actual-count").textContent==="0","catalog route restored without execution");
    }
    if(params.has("premise")){
      check(by("witness-count").textContent==="0" && !by("undo").disabled,"catalog premise restored with undo");
    }
    check(document.documentElement.scrollWidth===innerWidth,"page overflows horizontally");
    if(domain==="library"){
      check([...document.querySelectorAll(".case img")].every(i=>i.complete && i.naturalWidth>0),"case previews load");
      check(by("scope-value").textContent.includes("31.0472"),"published sample");
      key(one("#plot-frame svg"),"End");check(by("scope-value").textContent.includes("1000 dbar"),"keyboard sampling");
      by("stage-action").click();check(!by("scope-value").textContent.includes("参考"),"reference overlay");
      check(by("stage-open").search.includes("pressure=1000") && by("stage-open").search.includes("reference=off"),"transfer displayed profile");
      key(by("tab-observe"),"ArrowRight");check(by("scope-value").textContent.includes("10 步"),"spatial preview");
      by("stage-action").click();check(by("scope-value").textContent.includes("14 步") && by("stage-open").search.includes("blocker=D5"),"new path");
      by("tab-reason").click();check(by("scope-value").textContent.includes("1 个反例"),"matrix baseline");
      by("stage-action").click();check(by("scope-value").textContent.includes("0 个反例"),"updated matrix");
      check(by("stage-open").pathname.endsWith("/logic/index.html") && by("stage-open").search.includes("premise=H3"),"opens relevant workbench with its premise");
      check(one(".studio-doc-header a").pathname.endsWith("/index.html"),"open workspace from catalog");
    }else if(domain==="guide"){
      const recipes=document.querySelectorAll(".recipe details");
      check(recipes.length===3,"each template has an integration example");
      for(const recipe of recipes) {
        recipe.querySelector("summary").click();
        check(recipe.open && recipe.querySelector("pre").textContent.length>0,"recipe expands");
      }
    }else{
      const rail=one(".studio-rail");
      check(rail.querySelectorAll(".studio-domain").length===4 && rail.querySelector('[aria-current="page"]'),"four navigable domains");
      const chat=one(".studio-chat"), input=chat.querySelector("textarea");
      check(chat.getClientRects().length && input.getClientRects().length,"conversation input visible on entry");
      input.value="编辑中的消息";
      key(document,"k",{ctrlKey:true});
      const history=one("dialog[open]");
      check(history?.querySelector('input[type="search"]')===document.activeElement,"Ctrl K focuses session search");
      history.querySelector('[aria-label="关闭"]').click();
      check(input.value==="编辑中的消息","history preserves conversation input");
      if(innerWidth<=790){
        one(".studio-mobile-tabs button:last-child").click();
        check(!chat.getClientRects().length && one(".studio-bench").getClientRects().length,"mobile domain tab");
      }else{
        const divider=one(".studio-divider");
        const initial=Number(divider.getAttribute("aria-valuenow"));
        key(divider,"ArrowRight");
        check(Number(divider.getAttribute("aria-valuenow"))>initial,"keyboard resizes conversation");
      }
      const tabs=one(".studio-bench-tabs");
      key(tabs.querySelector('[aria-selected="true"]'),"End");
      check(by("studio-tab-terminal").getAttribute("aria-selected")==="true","keyboard opens terminal panel");
      key(by("studio-tab-terminal"),"ArrowLeft");
      check(by("studio-tab-changes").getAttribute("aria-selected")==="true","keyboard opens Git panel");
      key(by("studio-tab-changes"),"Home");
      check(by("studio-tab-domain").getAttribute("aria-selected")==="true","keyboard returns to domain");
      const surface=window.DomainSurface;
      check(surface?.domain===domain,"domain workspace connected");
      check(surface.getSelection(surface.getContext())?.label,"selected domain object available");
      check(!one("#handoff, #agent-review"),"obsolete single-turn form removed");
    }
    if (domain === "embodied") {
      const previewHost = document.createElement("section");
      document.body.append(previewHost);
      let sought = null, playbackToggles = 0;
      const preview = SpatialTimeline.mount(previewHost, {
        title: "巡检时间线", onSeek: frame => { sought = frame; }, onTogglePlay: () => { playbackToggles++; }
      });
      const props = {total: 8, frame: 0, stages: [
        {step: 0, label: "出站"}, {step: 5, label: "采样", detail: "站点 A"}
      ]};
      preview.update(props);
      const stage = previewHost.querySelector('[data-frame="5"]');
      stage.click();
      check(sought === 5 && by("actual-count").textContent === "0", "second timeline seeks independently");
      const slider = previewHost.querySelector("input");
      slider.value = "3"; slider.dispatchEvent(new Event("input"));
      check(sought === 3 && slider.id !== by("frame").id, "independent slider and labels");
      const play = previewHost.querySelector(".stl-actions button");
      play.click();
      preview.update({...props, frame: 5, playing: true, description: "采样"});
      check(playbackToggles === 1 && play.getAttribute("aria-pressed") === "true", "preview playback event and controlled state");
      check(stage === previewHost.querySelector('[aria-current="step"]'), "stage DOM survives a frame change");
      preview.update({...props, locked: true});
      check(stage.disabled && slider.disabled && play.disabled, "execution locks preview controls");
      preview.update({total: 0, frame: 0});
      check(slider.disabled && !previewHost.querySelector("[data-frame]"), "empty plan clears stages");
      previewHost.remove();
    }
    if(domain==="logic"){
      const table = document.createElement("table");
      const head = table.createTHead(), body = table.createTBody();
      document.body.append(table);
      const data = {
        head, body, columns:[{key:"station",label:"站点"},{key:"sample",label:"温度"}],
        rows:[{key:"A",label:"站点 A",cells:{station:{text:"A"},sample:{text:"22 °C"}}},
              {key:"B",label:"站点 B",cells:{station:{text:"B"}}}],
        selection:{row:"A",column:"station"},
        onSelect(row,column){data.selection={row,column};EvidenceMatrix.render(data);}
      };
      EvidenceMatrix.render(data);
      key(body.querySelector('[tabindex="0"]'),"ArrowDown");
      key(body.querySelector('[tabindex="0"]'),"ArrowRight");
      check(data.selection.row==="B" && data.selection.column==="sample","generic matrix navigates independent rows and columns");
      check(body.querySelector('[tabindex="0"]').textContent==="—","missing value in an independent matrix");
      table.remove();
    }
    dump("TEMPLATE-RESULT "+JSON.stringify({ok:true,domain,checks,width:innerWidth})+"\n");
  } catch(error) {
    dump("TEMPLATE-RESULT "+JSON.stringify({ok:false,checks,message:String(error)})+"\n");
  }
});
