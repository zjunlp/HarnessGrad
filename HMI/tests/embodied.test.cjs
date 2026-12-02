const {test} = require("node:test");
const assert = require("node:assert/strict");
const {Simulation} = require("../prototype/embodied/simulation.js");

test("moving a barrier cancels the approved route and the replacement reaches the tray", () => {
  const sim = new Simulation();
  assert.equal(sim.plan.actions.length, 10);
  assert.equal(sim.context(null, 5).preview.projectedCell, "D5");
  assert.equal(sim.receipts.length, 0);
  assert.ok(sim.confirm());
  assert.ok(sim.moveBlocker());
  assert.equal(sim.phase, "计划已失效");
  assert.equal(sim.step(), false);
  assert.equal(sim.confirm(), false);
  assert.ok(sim.planRoute());
  assert.equal(sim.plan.actions.length, 14);
  assert(sim.plan.actions.some(a => a.to === "B5"));
  assert(!sim.plan.actions.some(a => a.to === "D5"));
  assert.ok(sim.confirm());
  while (sim.step()) {}
  assert.equal(sim.boxes.B, "D9");
  assert.equal(sim.boxes.A, "B3");
  assert.equal(sim.phase, "已送达");
  assert.equal(sim.receipts.length, 14);
  assert.equal(sim.receipts.at(-1).kind, "place");
  assert.equal(sim.step(), false);
});

test("target correction rebinds planning, preserves receipts and allows replanning while carrying", () => {
  const sim = new Simulation();
  assert.ok(sim.selectTarget("A"));
  assert.equal(sim.fresh(), false);
  sim.planRoute();
  sim.confirm();
  while (!sim.carrying) assert.ok(sim.step());
  assert.equal(sim.carrying, "A");
  assert.equal(sim.selectTarget("B"), false);
  sim.pause();
  const executed = sim.receipts.length;
  sim.moveBlocker();
  assert.equal(sim.step(), false);
  sim.planRoute();
  assert(!sim.plan.actions.some(a => a.kind === "pick"));
  assert.equal(sim.receipts.length, executed);
  sim.confirm();
  while (sim.step()) {}
  assert.equal(sim.boxes.A, "D9");
  assert.equal(sim.boxes.B, "D3");
  const first = sim.receipts[0].id;
  sim.reset();
  assert.equal(sim.episode, 2);
  assert(!sim.context().evidence.some(e => e.id === first));
});

test("an occupied barrier destination cannot change the live scene or invalidate its plan", () => {
  const sim = new Simulation();
  sim.confirm();
  while (sim.position !== "D5") assert.ok(sim.step());
  const rev = sim.revision;
  assert.equal(sim.moveBlocker(), false);
  assert.equal(sim.revision,rev);
  assert(sim.fresh());
});
