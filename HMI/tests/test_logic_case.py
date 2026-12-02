import importlib.util
import json
from pathlib import Path
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1] / "prototype" / "logic"
SPEC = importlib.util.spec_from_file_location("logic_tested_tools", ROOT / "tools.py")
tools = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tools)


class LogicToolsTests(unittest.TestCase):
    def test_each_premise_combination_matches_frontend(self):
        script = """
const model=require(process.argv[1]), sets=[];
for(const [key, ex] of Object.entries(model.cases)) {
  for(let mask=0;mask<(1<<ex.premises.length);mask++){
    const active=ex.premises.filter((_,i)=>mask&(1<<i)).map(p=>p.id);
    sets.push(model.snapshot(key,active,"0".repeat(ex.atoms.length),mask));
  }
}
console.log(JSON.stringify(sets));
"""
        raw = subprocess.check_output(["node", "-e", script, str(ROOT / "model.js")], text=True)
        for ctx in json.loads(raw):
            with self.subTest(exercise=ctx["exercise"], revision=ctx["revision"]):
                tools.validate(ctx)
                result = tools.call(ctx, "logic_check", {})
                for name in ("verdict", "admitted", "counterexamples"):
                    self.assertEqual(result[name], ctx["result"][name])
                for row in ctx["evidence"]:
                    answer = tools.call(ctx, "logic_assignment", {"evidence_id": row["id"]})
                    self.assertEqual(answer["values"], row["values"])
                    self.assertEqual(answer["counterexample"], row["counterexample"])
        ctx = json.loads(raw)[0]
        ctx["evidence"][0]["counterexample"] = not ctx["evidence"][0]["counterexample"]
        with self.assertRaisesRegex(ValueError, "disagree"):
            tools.validate(ctx)


if __name__ == "__main__":
    unittest.main()
