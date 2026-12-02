const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function workspace(storage = new Map()) {
  const browser = vm.createContext({
    localStorage: {getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value)}
  });
  for (const name of ["profiles.js", "review.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../prototype", name), "utf8"), browser);
  }
  return source => vm.runInContext(source, browser);
}

test("each measured variable has stable pressure-specific evidence identifiers", () => {
  const run = workspace();
  const evidence = JSON.parse(run("JSON.stringify(evidence())"));
  const sample = evidence.samples.find(row => row.pressureDbar === 250);
  assert.equal(sample.SA, 31.0472);
  assert.equal(sample.CT, 10.2600);
  assert.equal(sample.evidenceIds.SA, "GSW-QC@250:SA");
  assert.equal(evidence.computedGradients.SA.length, 5);
  const section = evidence.computedGradients.SA.find(row => row.fromDbar === 125);
  assert.ok(Math.abs(section.value - (sample.SA - 35.0256) / 125) < 1e-12);
});

test("exclusions break only the adjacent intervals of that variable, without bridging the gap", () => {
  const run = workspace();
  run('decide({adopted:false,note:"复核盐度"}, "暂不采用")');
  const result = JSON.parse(run("JSON.stringify(evidence())"));
  assert.deepEqual(result.computedGradients.SA.map(x => [x.fromDbar,x.toDbar]), [[10,50],[50,125],[600,1000]]);
  assert.equal(result.computedGradients.CT.length, 5);
  assert.equal(result.decisions[0].note, "复核盐度");
  assert.equal(result.samples[3].SA, 31.0472);
  run("view.window=250");
  assert.equal(run('gradients("SA").length'), 2);
  assert.equal(run('gradients("CT").length'), 3);
  run('decide({adopted:true}, "恢复采用")');
  assert.equal(run('gradients("SA").length'), 3);
});

test("a saved annotation survives reloading and remains confined to its source profile", () => {
  const disk = new Map();
  const first = workspace(disk);
  first('decide({note:"与源表核对"}, "保存复核意见")');
  const reopened = workspace(disk);
  assert.equal(reopened("evidence().reviewNote"), "与源表核对");
  reopened('view.cast="reference"');
  assert.equal(reopened("evidence().reviewNote"), "");
  assert.equal(reopened("evidence().samples[3].evidenceIds.SA"), "GSW-REF@250:SA");
});
