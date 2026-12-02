const el = id => document.getElementById(id);
const verdictNames = {invalid:"推论不成立", valid:"推论成立", inconsistent:"前提不相容，推论空真"};
const rowNames = {witness:"反例", support:"支持", outside:"不满足前提"};
let key = "reverse";
let revision = 0;
let surfaceEvents;
const sessions = new Map();

function session() {
  if (!sessions.has(key)) {
    const enabled = [...LogicModel.cases[key].defaults];
    const result = LogicModel.analyze(key, enabled);
    sessions.set(key, {
      enabled, bits:(result.witnesses[0] || result.admitted[0] || result.rows[0]).bits,
      column:"assignment", filter:"all", history:[]
    });
  }
  return sessions.get(key);
}

function node(tag, content, className) {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  if (className) element.className = className;
  return element;
}

function button(label, className) {
  const item = node("button", label, className);
  item.type = "button";
  return item;
}

function kind(row) {
  if (row.counterexample) return "witness";
  return row.admitted ? "support" : "outside";
}

function truth(value) {
  return value ? "真" : "假";
}

function explainExpression(expr, values) {
  if (typeof expr === "string") return "这组赋值将 " + expr + " 设为" + truth(values[expr]) + "。";
  const left = LogicModel.show(expr[1]), leftValue = LogicModel.evaluate(expr[1], values);
  if (expr[0] === "not") return left + " 为" + truth(leftValue) + "，取反后为" + truth(!leftValue) + "。";
  const right = LogicModel.show(expr[2]), rightValue = LogicModel.evaluate(expr[2], values);
  if (!leftValue) return "前件 " + left + " 为假，因此这个蕴涵为真。";
  return "前件 " + left + " 为真，后件 " + right + " 为" + truth(rightValue) + "，因此蕴涵为" + truth(rightValue) + "。";
}

function context() {
  const {enabled,bits} = session();
  return LogicModel.snapshot(key, enabled, bits, revision);
}

function focusCell() {
  el("rows").querySelector('button[tabindex="0"]')?.focus({preventScroll:true});
}

function selectCell(bits, column, {focus = false, reveal = false} = {}) {
  const state = session();
  state.bits = bits;
  state.column = column;
  if (reveal) state.filter = "all";
  render();
  if (focus) focusCell();
}

function openEvidence(id, snapshot) {
  const exercise = snapshot?.exercise || key;
  const definition = Object.hasOwn(LogicModel.cases, exercise) && LogicModel.cases[exercise];
  if (!definition) return false;
  const row = LogicModel.analyze(exercise, definition.defaults).rows.find(item => item.id === id);
  if (!row) return false;
  if (exercise !== key) {
    key = exercise;
    revision++;
  }
  selectCell(row.bits, "assignment", {reveal:true});
  const target = el("rows").querySelector('button[tabindex="0"]');
  target.focus({preventScroll:true});
  target.scrollIntoView({block:"center", inline:"nearest"});
  return true;
}

function setEnabled(next, save = true) {
  const state = session();
  if (save) state.history.push([...state.enabled]);
  state.enabled = next;
  if (!["assignment","goal","status",...next].includes(state.column)) state.column = "assignment";
  revision++;
  render();
}

function getView() {
  const ex = LogicModel.cases[key], state = session();
  const active = ex.premises.filter(p => state.enabled.includes(p.id));
  const result = LogicModel.analyze(key, state.enabled);
  const original = LogicModel.analyze(key, ex.defaults);
  const changed = new Set(result.rows.filter((row, i) => kind(row) !== kind(original.rows[i])).map(row => row.bits));
  const visible = result.rows.filter(row => state.filter === "all" ||
    (state.filter === "witness" ? row.counterexample : changed.has(row.bits)));
  const selected = result.rows.find(row => row.bits === state.bits);
  const modified = ex.premises.some(p => state.enabled.includes(p.id) !== ex.defaults.includes(p.id));
  return {ex,state,active,result,original,changed,visible,selected,modified};
}

function renderBoard({ex, active, result, original, changed, modified, state}) {
  el("argument-name").textContent = ex.title;
  el("sequent").replaceChildren(
    node("span", active.map(p => LogicModel.show(p.expr)).join(",  ") || "∅"),
    node("span", "⊢", "turnstile"), node("span", LogicModel.show(ex.goal), "conclusion")
  );
  el("meaning").textContent = ex.atoms.map(a => a + " = " + ex.meanings[a]).join("　·　");
  el("verdict").textContent = verdictNames[result.verdict];
  el("verdict").dataset.verdict = result.verdict;
  el("admitted-count").textContent = result.admitted.length;
  el("witness-count").textContent = result.witnesses.length;
  el("comparison").textContent = modified
    ? "原题有 " + original.witnesses.length + " 组反例，" + changed.size + " 行判定有变。"
    : "以原题为基准，已检查全部 " + result.rows.length + " 组赋值。";
  el("premise-summary").textContent = "已采用 " + active.length + " / " + ex.premises.length;
  el("undo").disabled = !state.history.length;
  el("reset").disabled = !modified;
  document.querySelectorAll("[data-exercise]").forEach(b => b.setAttribute("aria-pressed", b.dataset.exercise === key));
}

function renderPremises({ex, state}) {
  const focused = document.activeElement?.dataset.premise;
  el("premises").replaceChildren(...ex.premises.map(p => {
    const on = state.enabled.includes(p.id), formula = LogicModel.show(p.expr);
    const item = button(undefined, "premise-chip");
    item.dataset.premise = p.id;
    item.setAttribute("aria-pressed", on);
    item.setAttribute("aria-label", (on ? "移除前提 " : "加入前提 ") + formula + "，" + p.label);
    const line = node("span", undefined, "chip-line");
    line.append(node("small", p.id), node("strong", formula), node("span", on ? "−" : "+", "chip-action"));
    item.append(line, node("span", p.label, "chip-label"));
    item.addEventListener("click", () => {
      setEnabled(on ? state.enabled.filter(id => id !== p.id) : [...state.enabled, p.id]);
    });
    return item;
  }));
  if (focused) el("premises").querySelector('[data-premise="' + focused + '"]')?.focus({preventScroll:true});
}

function truthCell(value) {
  return {text:truth(value), className:"truth " + (value ? "is-true" : "is-false")};
}

function renderMatrix(view) {
  const {ex,state,active,result,visible,changed,selected} = view;
  const counts = {all:result.rows.length, witness:result.witnesses.length, changed:changed.size};
  el("total").textContent = ex.atoms.length + " 个变量";
  el("filters").querySelectorAll("button").forEach(b => {
    b.setAttribute("aria-pressed", b.dataset.filter === state.filter);
    b.querySelector("span").textContent = counts[b.dataset.filter];
  });
  const columns = [
    {key:"assignment", label:"赋值", caption:ex.atoms.join(" ")},
    ...active.map(p => ({key:p.id, label:LogicModel.show(p.expr), caption:p.id})),
    {key:"goal", label:LogicModel.show(ex.goal), caption:"结论"}, {key:"status", label:"判定", caption:"当前方案"}
  ];
  const rows = visible.map(row => {
    const status = kind(row), rowChanged = changed.has(row.bits);
    const cells = {
      assignment:{text:row.bits, className:"row-key", label:"检查这组赋值"},
      goal:{...truthCell(row.goal), label:"结论 " + LogicModel.show(ex.goal) + " 为" + truth(row.goal)},
      status:{text:rowNames[status], className:"row-kind", changed:rowChanged,
        label:"判定为" + rowNames[status] + (rowChanged ? "，较原题有变" : "")}
    };
    for (const p of active) cells[p.id] = truthCell(LogicModel.evaluate(p.expr, row.values));
    return {key:row.bits, kind:status, label:ex.atoms.map(a => a + "=" + Number(row.values[a])).join("，"), cells};
  });
  EvidenceMatrix.render({head:el("table-head"), body:el("rows"), columns, rows,
    selection:{row:state.bits, column:state.column}, onSelect:selectCell});
  const hasSelection = visible.includes(selected);
  el("empty-state").hidden = !!visible.length;
  el("empty-state").textContent = state.filter === "witness" ? "当前没有反例。" : "当前各行判定均与原题相同。";
  el("visible-count").textContent = visible.length + " / " + result.rows.length + " 行" + (hasSelection ? "" : " · 所选赋值在筛选范围外");
  el("show-selected").hidden = hasSelection;
}

function renderInspector({ex,state,active,selected,original,changed,result}) {
  const focused = document.activeElement?.dataset.atom;
  el("atom-switches").replaceChildren(...ex.atoms.map((a, i) => {
    const on = selected.values[a];
    const item = button(undefined, "atom");
    item.dataset.atom = a;
    item.setAttribute("role", "switch");
    item.setAttribute("aria-checked", on);
    item.setAttribute("aria-label", a + "，" + ex.meanings[a]);
    item.append(node("strong", a), node("span", truth(on)), node("i", undefined, "track"));
    item.addEventListener("click", () => {
      const next = selected.bits.slice(0,i) + (on ? "0" : "1") + selected.bits.slice(i+1);
      const {visible} = getView();
      selectCell(next, "assignment", {reveal:!visible.some(r=>r.bits===next)});
    });
    return item;
  }));
  if (focused) el("atom-switches").querySelector('[data-atom="' + focused + '"]')?.focus({preventScroll:true});

  const status = kind(selected);
  const failure = active.filter(p => !LogicModel.evaluate(p.expr, selected.values));
  el("inspection-outcome").dataset.kind = status;
  el("inspect-outcome").textContent = {witness:"发现反例", support:"前提与结论均为真", outside:"这组赋值未通过前提"}[status];
  el("inspect-reason").textContent = status === "witness" ? "所有已采用的前提均为真，结论为假。"
    : status === "support" ? "这组赋值满足当前论证。" : "不满足前提 " + failure.map(p=>LogicModel.show(p.expr)).join("、") + "。";
  const before = original.rows.find(r=>r.bits===selected.bits);
  el("row-change").hidden = !changed.has(selected.bits);
  el("row-change").textContent = "原题判为“" + rowNames[kind(before)] + "”。";
  el("steps").replaceChildren(...[...active.map(p=>({col:p.id,expr:p.expr})), {col:"goal",expr:ex.goal}].map(({col,expr})=>{
    const line = node("div");
    line.classList.toggle("inspected-step", col === state.column);
    const term = node("dt");
    term.append(node("small", col === "goal" ? "结论" : col), node("b", LogicModel.show(expr)));
    const outcome = LogicModel.evaluate(expr, selected.values);
    const detail = node("dd");
    detail.append(node("span", truth(outcome), outcome ? "is-true" : "is-false"));
    if (col === state.column) detail.append(node("span", explainExpression(expr, selected.values), "step-reason"));
    line.append(term, detail);
    return line;
  }));
  el("current-id").textContent = selected.id;
  el("find-witness").disabled = !result.witnesses.length;
  el("find-witness").textContent = result.witnesses.length > 1 ? "下一个反例" : "定位反例";
}

function render() {
  const view = getView();
  renderBoard(view);
  renderPremises(view);
  renderMatrix(view);
  renderInspector(view);
  surfaceEvents?.refresh();
}

document.querySelectorAll("[data-exercise]").forEach(b => b.addEventListener("click", () => {
  if (b.dataset.exercise === key) return;
  key = b.dataset.exercise;
  revision++;
  render();
}));
el("filters").querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
  const state = session();
  state.filter = b.dataset.filter;
  const {visible} = getView();
  if (visible.length && !visible.some(row => row.bits === state.bits)) state.bits = visible[0].bits;
  render();
}));
el("show-selected").addEventListener("click", () => selectCell(session().bits, session().column, {focus:true, reveal:true}));
el("inspect-row").addEventListener("click", () => {
  const heading = el("inspect-title");
  heading.focus({preventScroll:true});
  heading.scrollIntoView({block:"start"});
});
el("back-to-matrix").addEventListener("click", () => {
  const {state, visible} = getView();
  selectCell(state.bits, state.column, {focus:true, reveal:!visible.some(row => row.bits === state.bits)});
  el("rows").querySelector('button[tabindex="0"]').scrollIntoView({block:"center",inline:"nearest"});
});
el("find-witness").addEventListener("click", () => {
  const {state,result,visible} = getView();
  if (!result.witnesses.length) return;
  const index = result.witnesses.findIndex(row => row.bits === state.bits);
  const next = result.witnesses[(index + 1) % result.witnesses.length];
  selectCell(next.bits, "status", {focus:true, reveal:!visible.includes(next)});
  el("rows").querySelector('button[tabindex="0"]').scrollIntoView({block:"nearest",inline:"nearest"});
});
el("undo").addEventListener("click", () => {
  const previous = session().history.pop();
  if (previous) setEnabled(previous, false);
});
el("reset").addEventListener("click", () => setEnabled([...LogicModel.cases[key].defaults]));

if (new URLSearchParams(location.search).get("premise") === "H3") {
  setEnabled([...session().enabled, "H3"]);
} else {
  render();
}
surfaceEvents = DomainSurfaces.register({
  domain:"logic", getContext:context, focusEvidence:openEvidence,
  commands:[
    {
      name:"row", description:"定位真值行，例如 /row 01",
      run(bits) {
        return openEvidence(LogicModel.rowId(key, bits))
          ? "已定位赋值 " + bits + "。" : "请输入本题的 " + LogicModel.cases[key].atoms.length + " 位二进制赋值。";
      }
    },
    {
      name:"premise", description:"增删前提，例如 /premise +H3 或 /premise -H2",
      run(input) {
        const match = /^([+-])(H\d+)$/i.exec(input);
        const candidate = match && LogicModel.cases[key].premises.find(item => item.id === match[2].toUpperCase());
        if (!candidate) return "用法 /premise +H3 或 /premise -H2。可选前提为 " + LogicModel.cases[key].premises.map(p => p.id).join("、") + "。";
        const enabled = session().enabled, add = match[1] === "+";
        if (enabled.includes(candidate.id) !== add)
          setEnabled(add ? [...enabled, candidate.id] : enabled.filter(id => id !== candidate.id));
        const verdict = context().result;
        return candidate.id + " " + LogicModel.show(candidate.expr) + (add ? " 已采用。" : " 已移除。") + verdictNames[verdict.verdict] + "，共 " + verdict.counterexamples + " 组反例。";
      }
    }
  ]
});
