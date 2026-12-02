"""Run each new browser-generated snapshot through HTTP, fixture CLI and its real MCP process."""

import json
import shutil
import subprocess
import unittest

from test_bridge import CliFixtureTestCase, SERVER_PATH, exchange


NODE = shutil.which("node")
DESKS = {
    "embodied": {
        "javascript": """
            const {Simulation} = require('./embodied/simulation.js');
            const sim = new Simulation();
            console.log(JSON.stringify(sim.context(sim.id('BOX-B'))));
        """,
        "tool": "embodied_plan",
        "arguments": {"step": 3},
    },
    "science": {
        "javascript": """
            const science = require('./science/analysis.js');
            const csv = require('node:fs').readFileSync('./science/frames.csv', 'utf8');
            console.log(JSON.stringify(science.context(science.readCsv(csv))));
        """,
        "tool": "science_evidence",
        "arguments": {"evidence_id": "FRAME-F06"},
    },
    "logic": {
        "javascript": """
            const model = require('./logic/model.js');
            console.log(JSON.stringify(model.snapshot('reverse', ['H1','H2'], '01', 0)));
        """,
        "tool": "logic_assignment",
        "arguments": {"evidence_id": "LOG:reverse:ROW:01"},
    },
}


@unittest.skipUnless(NODE, "Node.js is required to construct native frontend snapshots")
class MultiDomainTests(CliFixtureTestCase):
    def test_frontend_snapshots_reach_only_their_registered_tools(self):
        for domain, desk in DESKS.items():
            with self.subTest(domain=domain):
                result = subprocess.run([NODE, "-e", desk["javascript"]], cwd=SERVER_PATH.parent,
                                        capture_output=True, text=True, timeout=5, check=True)
                context = json.loads(result.stdout)
                operation = {"name": desk["tool"], "arguments": desk["arguments"]}
                payload = json.dumps({"request": json.dumps(operation), "context": context}).encode()
                for provider in ("codex", "claude"):
                    with self.subTest(provider=provider):
                        status, raw = exchange("POST", f"/api/{domain}/{provider}", payload)
                        self.assertEqual(status, 200, raw)
                        self.assertNotIn(b"internal_only", raw)
                        answer = json.loads(raw)
                        self.assertEqual((answer["provider"], answer["domain"]), (provider, domain))
                        labels = [event["label"] for event in answer["events"]]
                        self.assertIn("开始调用 " + desk["tool"], labels)
                        self.assertIn("工具回执 " + desk["tool"], labels)
                        value = json.loads(answer["text"])
                        if domain == "embodied":
                            self.assertEqual(value["plannedAction"], {"kind": "pick", "from": "D3", "to": "D3"})
                            self.assertFalse(value["executed"])
                        elif domain == "science":
                            self.assertEqual(value["evidence"]["id"], "FRAME-F06")
                            self.assertEqual(value["evidence"]["quality"], "COSMIC")
                        else:
                            self.assertEqual(value["id"], "LOG:reverse:ROW:01")
                            self.assertTrue(value["counterexample"])
                # Identical input must not be interpreted as evidence from a different workbench.
                target = next(other for other in DESKS if other != domain)
                self.assertEqual(exchange("POST", f"/api/{target}/codex", payload)[0], 400)
                self.assertEqual(exchange("POST", "/api/codex", payload)[0], 400)


if __name__ == "__main__":
    unittest.main()
