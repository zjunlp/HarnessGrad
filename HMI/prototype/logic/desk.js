const el=id=>document.getElementById(id);
let key="reverse", enabled=[...LogicModel.cases.reverse.defaults], bits="01", revision=0, handoff;
function context() { return LogicModel.snapshot(key,enabled,bits,revision); }
function create(tag,text){const element=document.createElement(tag);element.textContent=text;return element;}
function choose(bitString) {
  bits=bitString;
  render();
}
function openEvidence(id) {
  const row=LogicModel.analyze(key,enabled).rows.find(row=>row.id===id);
  if(row){choose(row.bits);el("inspect-title").scrollIntoView({block:"nearest"});}
}
function render(){
  const ex=LogicModel.cases[key], result=LogicModel.analyze(key,enabled);
  const active=ex.premises.filter(h=>enabled.includes(h.id));
  el("exercise").value=key;
  el("sequent").textContent=(active.map(h=>LogicModel.show(h.expr)).join(",  ")||"∅")+"  ⊢  "+LogicModel.show(ex.goal);
  el("meaning").textContent=ex.atoms.map(a=>a+" = "+ex.meanings[a]).join("　·　");
  const verdictText={invalid:"推论不成立",valid:"推论成立",inconsistent:"前提不相容，推论空真"};
  el("verdict").textContent=verdictText[result.verdict]+"　·　"+result.admitted.length+" 组满足前提，"+result.witnesses.length+" 组反例";
  el("verdict").className=result.verdict==="valid"?"valid":"";
  const activeFocus=document.activeElement?.dataset.premise;
  el("premises").replaceChildren(...ex.premises.map(h=>{
    const label=document.createElement("label");label.className="premise";
    const tick=document.createElement("input");tick.type="checkbox";tick.dataset.premise=h.id;tick.checked=enabled.includes(h.id);
    tick.addEventListener("change",()=>{enabled=tick.checked?[...enabled,h.id]:enabled.filter(id=>id!==h.id);revision++;render();});
    label.append(tick,create("b",LogicModel.show(h.expr)),create("small",h.label));return label;
  }));
  if(activeFocus)el("premises").querySelector('[data-premise="'+activeFocus+'"]')?.focus();
  const head=document.createElement("tr");
  head.append(...[...ex.atoms,"满足前提","结论","检查"].map(title=>create("th",title)));
  el("table-head").replaceChildren(head);
  el("total").textContent=result.rows.length+" 组赋值";
  const rowFocus=document.activeElement?.dataset.bits;
  el("rows").replaceChildren(...result.rows.map(row=>{
    const tr=document.createElement("tr");tr.classList.toggle("witness",row.counterexample);tr.classList.toggle("selected",row.bits===bits);
    for(const a of ex.atoms){const td=create("td",row.values[a]?"真":"假");td.className="bit";tr.append(td);}
    tr.append(create("td",row.admitted?"是":"否"),create("td",row.goal?"真":"假"));
    const td=document.createElement("td"),pick=create("button",row.counterexample?"反例":"查看");pick.type="button";pick.dataset.bits=row.bits;
    pick.setAttribute("aria-label","检查赋值 "+row.bits);pick.setAttribute("aria-pressed",row.bits===bits);td.append(pick);tr.append(td);
    tr.addEventListener("click",()=>choose(row.bits));return tr;
  }));
  if(rowFocus)el("rows").querySelector('[data-bits="'+rowFocus+'"]')?.focus();
  const selected=result.rows.find(r=>r.bits===bits);
  const failed=active.filter(h=>!LogicModel.evaluate(h.expr,selected.values)).map(h=>LogicModel.show(h.expr));
  el("inspect-title").textContent="所选赋值　"+ex.atoms.map(a=>a+" = "+Number(selected.values[a])).join("，");
  el("inspect-reason").textContent=!selected.admitted?"不满足前提 "+failed.join("、")+"；这一行不构成反例。":
    selected.counterexample?"所有已选前提为真，结论为假。这组赋值构成反例。":"所有已选前提和结论在这一行都为真。";
  el("current-id").textContent=selected.id;
  el("find-witness").disabled=!result.witnesses.length;
  el("find-witness").onclick=()=>{if(result.witnesses.length)choose(result.witnesses[0].bits);};
  handoff?.refresh();
}
el("exercise").addEventListener("change",event=>{
  key=event.target.value;enabled=[...LogicModel.cases[key].defaults];
  const result=LogicModel.analyze(key,enabled);
  bits=(result.witnesses[0]||result.admitted[0]||result.rows[0]).bits;
  revision++;render();
});
render();
handoff=CaseReview.mount({domain:"logic",getContext:context,focusEvidence:openEvidence,
  defaultRequest:"请检查当前推论，用所选真值行解释是否存在反例，并引用行 ID。"});
