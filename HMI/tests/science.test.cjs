const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const {execFileSync} = require("node:child_process");
const dir = path.resolve(__dirname, "../prototype/science");
const analysis = require(path.join(dir,"analysis.js"));
const csv = fs.readFileSync(path.join(dir,"frames.csv"),"utf8");
const frames = analysis.readCsv(csv);

test("browser input, baseline CSV, and baseline SVG match the shipped deterministic artifacts", () => {
  const embedded = vm.runInNewContext(fs.readFileSync(path.join(dir,"input.js"),"utf8") + "\nINPUT_CSV");
  assert.equal(embedded,csv);
  const r=analysis.reduce(frames,[]);
  assert.equal(r.nIn,6);assert.equal(r.nOut,6);assert.deepEqual(r.flags,["F06"]);
  assert.ok(Math.abs(r.depth+1)<1e-10);
  assert.equal(fs.readFileSync(path.join(dir,"examples","summary.csv"),"utf8"),analysis.summary(r));
  assert.equal(fs.readFileSync(path.join(dir,"examples","lightcurve.svg"),"utf8"),analysis.chart(r)+"\n");
});

test("excluding only the injected frame reproduces a 2 percent depth; reaccepting restores the original", () => {
  const before=analysis.context(frames);
  const after=analysis.context(frames,["F06"],1,"ART-SUMMARY");
  assert.equal(before.evidence.find(e=>e.id==="FRAME-F06").adopted,true);
  assert.equal(after.evidence.find(e=>e.id==="FRAME-F06").adopted,false);
  assert.equal(after.evidence.find(e=>e.id==="FRAME-F06").target_e,11600);
  assert.equal(after.evidence.find(e=>e.id==="ART-SUMMARY").csv.split("\n")[1],"5,6,0.980000,1.000000,2.000000");
  assert.equal(after.evidence.find(e=>e.id==="CHECK-FLAGS").passing,true);
  assert.equal(analysis.context(frames,[],2).evidence.find(e=>e.id==="ART-SUMMARY").csv,before.evidence.find(e=>e.id==="ART-SUMMARY").csv);
  const allOut=frames.filter(f=>Math.abs(f.minute)>25).map(f=>f.id);
  assert.equal(analysis.reduce(frames,allOut).depth,null);
  assert.equal(analysis.context(frames,allOut).evidence.find(e=>e.id==="CHECK-COVER").passing,false);
});

test("the command-line writes both revised files and a decision manifest from the same input", t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"hmi-science-"));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  execFileSync(process.execPath,[path.join(dir,"reproduce.cjs"),tmp,"F06"],{stdio:"inherit"});
  const r=analysis.reduce(frames,["F06"]);
  assert.equal(fs.readFileSync(path.join(tmp,"summary.csv"),"utf8"),analysis.summary(r));
  assert.equal(fs.readFileSync(path.join(tmp,"lightcurve.svg"),"utf8"),analysis.chart(r)+"\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp,"review.json"),"utf8")).excluded,["F06"]);
});

test("the range preview uses the exact adopted set and handles mixed groups and empty windows", () => {
  const pair = analysis.projectSelection(frames, ["F06"], ["F05", "F06"]);
  assert.equal(pair.count, 1);
  assert.equal(pair.restore, false);
  assert.deepEqual([...pair.next].sort(), ["F05", "F06"]);
  assert.equal(pair.result.depth, analysis.reduce(frames, ["F05", "F06"]).depth);
  const restored = analysis.projectSelection(frames, [...pair.next], ["F05", "F06"]);
  assert.equal(restored.restore, true);
  assert.equal(restored.count, 2);
  assert.equal(restored.result.depth, analysis.reduce(frames, []).depth);
  const window = frames.filter(frame => Math.abs(frame.minute) <= 25).map(frame => frame.id);
  const empty = analysis.projectSelection(frames, [], window);
  assert.equal(empty.result.nIn, 0);
  assert.equal(empty.result.depth, null);
});
