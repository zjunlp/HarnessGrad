"""Check that the review tools distinguish a preview, invalid plan and observed execution."""
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import unittest


DOMAIN = Path(__file__).resolve().parents[1] / "prototype" / "embodied"
spec = importlib.util.spec_from_file_location("embodied_case_tools", DOMAIN / "tools.py")
tools = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tools)


@unittest.skipUnless(shutil.which("node"), "Requires Node to generate the browser simulator's real snapshots")
class EmbodiedEvidenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        script = """
const {Simulation} = require(process.argv[1]);
const s = new Simulation();
const original = s.context(null, 5);
s.moveBlocker();
const stale = s.context();
s.planRoute(); s.confirm();
for (let step=0; step<3; step++) s.step();
console.log(JSON.stringify([original, stale, s.context()]));
"""
        cls.original, cls.stale, cls.live = json.loads(subprocess.check_output(
            ["node", "-e", script, str(DOMAIN / "simulation.js")], text=True))

    def test_future_action_has_no_receipt(self):
        plan = tools.call(self.original, "embodied_plan", {"step": 3})
        self.assertEqual(self.original["preview"]["projectedCell"], "D5")
        self.assertFalse(plan["executed"])
        self.assertNotIn("receipt", plan)
        self.assertFalse(plan["canStep"])

    def test_changed_obstacle_blocks_the_previously_planned_action(self):
        plan = tools.call(self.stale, "embodied_plan", {})
        self.assertEqual(plan["currentObstacleCrossings"], [5])
        self.assertFalse(plan["current"])
        self.assertFalse(plan["canStep"])

    def test_actual_pick_is_bound_to_current_plan_and_object(self):
        plan = tools.call(self.live, "embodied_plan", {"step": 3})
        receipt = plan["receipt"]
        self.assertEqual(receipt["kind"], "pick")
        self.assertEqual(receipt["carrying"], "B")
        self.assertEqual(receipt["planId"], plan["planId"])
        self.assertTrue(plan["current"])
        self.assertEqual(plan["plannedActions"], 14)
        self.assertEqual(plan["currentObstacleCrossings"], [])
        box = tools.call(self.live, "embodied_scene", {"object_id":"B"})
        self.assertEqual(box["observation"]["cell"], "D3")
        with self.assertRaises(ValueError):
            tools.call(self.live, "embodied_plan", {"step": True})

    def test_free_tile_blocker_is_valid_and_occupied_tile_is_rejected(self):
        script = """
const {Simulation} = require(process.argv[1]);
const s = new Simulation();
s.moveBlocker("D2");
const stale = s.context();
s.planRoute();
console.log(JSON.stringify([stale, s.context()]));
"""
        stale, fresh = json.loads(subprocess.check_output(
            ["node", "-e", script, str(DOMAIN / "simulation.js")], text=True))
        self.assertEqual(tools.call(stale, "embodied_plan", {})["currentObstacleCrossings"], [1])
        self.assertEqual(tools.call(fresh, "embodied_scene", {})["scene"]["blocker"], "D2")
        self.assertEqual(tools.call(fresh, "embodied_plan", {})["currentObstacleCrossings"], [])
        fresh["scene"]["blocker"] = fresh["scene"]["cart"]
        with self.assertRaises(ValueError):
            tools.validate(fresh)
