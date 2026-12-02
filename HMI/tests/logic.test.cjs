const assert=require("node:assert/strict");
const test=require("node:test");
const {cases, analyze, snapshot}=require("../prototype/logic/model.js");
test("the converse error has a single witness; adding the reverse implication eliminates it",()=>{
  const enabled=cases.reverse.defaults;
  const before=analyze("reverse",enabled);
  assert.deepEqual(before.witnesses.map(r=>r.id),["LOG:reverse:ROW:01"]);
  assert.equal(before.admitted.length,2);
  const after=analyze("reverse",[...enabled,"H3"]);
  assert.equal(after.verdict,"valid");
  assert.deepEqual(after.admitted.map(r=>r.bits),["11"]);
  const original=after.rows.find(r=>r.bits==="01");assert.equal(original.admitted,false);assert.equal(original.goal,false);
});
test("incompatible premises produce no admitted assignment; a valid chain is satisfiable",()=>{
  assert.equal(analyze("reverse",["H2","H4"]).verdict,"inconsistent");
  const all=analyze("chain",cases.chain.defaults);
  assert.equal(all.rows.length,8);assert.ok(all.admitted.length>0);assert.equal(all.verdict,"valid");
  const broken=analyze("chain",["H1"]);
  assert.ok(broken.witnesses.some(r=>r.bits==="110"));
  const snap=snapshot("chain",["H1"],"110",2);
  assert.equal(snap.selection,snap.evidence.find(r=>r.counterexample).id);
  assert.equal(snap.revision,2);
});
