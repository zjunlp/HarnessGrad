"""Exercise the actual newline-delimited MCP process using a v1 review fixture."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SERVER = Path(__file__).resolve().parents[1] / "prototype" / "ocean_mcp.py"


def snapshot():
    rows = []
    for pressure, ct, sa in [(10, 20.0, 34.7), (50, 18.0, 34.8), (125, 12.25, 35.0), (250, 10.0, 34.9)]:
        rows.append({"pressureDbar": pressure, "CT": ct, "SA": sa,
                     "evidenceIds": {v: f"TEST@{pressure}:{v}" for v in ("CT", "SA")}})
    return {"schema": "ocean-profile-review/v1", "profile": {"id": "TEST"}, "revision": 5,
            "pressureWindowDbar": [10, 125], "units": {"pressureDbar": "dbar", "CT": "°C", "SA": "g/kg",
            "CTGradient": "°C/dbar", "SAGradient": "(g/kg)/dbar"}, "samples": rows, "otherValuesAdoptedByDefault": True,
            "decisions": [{"pressureDbar": 50, "variable": "SA", "adopted": False, "note": "需核对盐度"},
                          {"pressureDbar": 10, "variable": "CT", "adopted": True, "note": "对照温度"}],
            "computedGradients": {"CT": [{"fromDbar": 10, "toDbar": 50, "value": 9876}]}}


def request(req_id, method, **params):
    result = {"jsonrpc": "2.0", "method": method, "params": params}
    if req_id is not None:
        result["id"] = req_id
    return result


def call(req_id, name, **kwargs):
    return request(req_id, "tools/call", name=name, arguments=kwargs)


def gradient(req_id, start, end, variable):
    return call(req_id, "ocean_gradient", from_dbar=start, to_dbar=end, variable=variable)


class OceanStdioTests(unittest.TestCase):
    def run_stdio(self, messages, context=None, version="2025-06-18", check=True):
        frames = [request(1, "initialize", protocolVersion=version, capabilities={}, clientInfo={"name": "test", "version": "1"}),
                  request(None, "notifications/initialized"), *messages]
        lines = [frame if isinstance(frame, str) else json.dumps(frame) for frame in frames]
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "snapshot.json"
            data = json.dumps(context if context is not None else snapshot(), ensure_ascii=False)
            source.write_text(data, encoding="utf-8")
            proc = subprocess.run([sys.executable, "-I", "-B", str(SERVER), str(source)],
                                  input="\n".join(lines) + "\n", capture_output=True, text=True,
                                  timeout=5, cwd=tmp, check=check)
            self.assertEqual(source.read_text(encoding="utf-8"), data)
            self.assertEqual(list(Path(tmp).iterdir()), [source])
        return proc, [json.loads(row) for row in proc.stdout.splitlines()]

    def by_id(self, messages, version="2025-06-18"):
        proc, rows = self.run_stdio(messages, version=version)
        self.assertEqual(proc.stderr, "")
        self.assertEqual([row["id"] for row in rows], [1] + [m["id"] for m in messages if "id" in m])
        self.assertTrue(all(row["jsonrpc"] == "2.0" for row in rows))
        return {row["id"]: row for row in rows}

    def value(self, reply):
        result = reply["result"]
        self.assertIs(result["isError"], False)
        return json.loads(result["content"][0]["text"])

    def test_discovery_and_handshake(self):
        for version in ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "unknown-future"):
            with self.subTest(version=version):
                rows = self.by_id([request(None, "notifications/cancelled"), request(2, "ping"),
                                   request("list", "tools/list")], version=version)
                expected = "2025-11-25" if version == "unknown-future" else version
                self.assertEqual(rows[1]["result"]["protocolVersion"], expected)
                self.assertEqual(rows[1]["result"]["capabilities"], {"tools": {}})
                self.assertEqual(rows[2]["result"], {})
                tools = {t["name"]: t["inputSchema"] for t in rows["list"]["result"]["tools"]}
                self.assertEqual(set(tools), {"ocean_sample", "ocean_gradient"})
                self.assertEqual(tools["ocean_gradient"]["required"], ["from_dbar", "to_dbar", "variable"])

    def test_reference_overlay_belongs_to_the_selected_sample(self):
        data = snapshot()
        data.update(selectedPressureDbar=125, variable="SA")
        data["referenceComparison"] = {"pressureDbar": 125, "variable": "SA", "unit": "g/kg",
                                       "observedValue": 35.0, "referenceValue": 34.75, "observedMinusReference": .25}
        requests = [call(2, "ocean_sample", pressure_dbar=125, variable="SA"),
                    call(3, "ocean_sample", pressure_dbar=125, variable="CT")]
        _, rows = self.run_stdio(requests, data)
        self.assertEqual(self.value(rows[1])["reference_comparison"], data["referenceComparison"])
        self.assertNotIn("reference_comparison", self.value(rows[2]))
        data["referenceComparison"]["observedMinusReference"] = 2.5
        proc, _ = self.run_stdio([], data, check=False)
        self.assertNotEqual(proc.returncode, 0)

    def test_evidence_and_gradient_recomputed_from_raw(self):
        rows = self.by_id([call(2, "ocean_sample", pressure_dbar=50, variable="SA"),
                           call(3, "ocean_sample", pressure_dbar=250, variable="CT"),
                           gradient(4, 10, 50, "CT"), gradient(5, 50, 125, "CT")])
        first = self.value(rows[2])
        self.assertEqual((first["raw_value"], first["unit"], first["pressure_dbar"]), (34.8, "g/kg", 50))
        self.assertEqual((first["evidence_id"], first["adopted"], first["note"], first["revision"]),
                         ("TEST@50:SA", False, "需核对盐度", 5))
        self.assertIs(self.value(rows[3])["in_pressure_window"], False)
        layer = self.value(rows[4])
        self.assertEqual(layer["value"], -0.05)
        self.assertEqual(layer["unit"], "°C/dbar")
        self.assertEqual((layer["from"]["evidence_id"], layer["from"]["note"]), ("TEST@10:CT", "对照温度"))
        self.assertEqual((layer["to"]["evidence_id"], layer["to"]["adopted"]), ("TEST@50:CT", True))
        self.assertAlmostEqual(self.value(rows[5])["value"], (12.25-18.0)/75)
        context = snapshot()
        context["decisions"] = []
        _, frames = self.run_stdio([gradient(2, 10, 50, "SA")], context=context)
        sa_layer = self.value(frames[-1])
        self.assertAlmostEqual(sa_layer["value"], (34.8 - 34.7) / 40)
        self.assertEqual(sa_layer["unit"], "(g/kg)/dbar")

    def test_domain_errors_and_unsupported_requests(self):
        rows = self.by_id([gradient(2, 10, 50, "SA"), gradient(3, 125, 250, "CT"),
                           gradient(4, 10, 125, "CT"), gradient(5, 125, 50, "CT"),
                           call(6, "ocean_sample", pressure_dbar=25, variable="CT"),
                           call(7, "ocean_sample", pressure_dbar=True, variable="CT"),
                           call(8, "ocean_sample", pressure_dbar=10, variable="TEMP"),
                           call(9, "unregistered"), request(10, "resources/list"),
                           gradient(11, 50, 50, "CT"), call(12, "ocean_sample", pressure_dbar=10),
                           request(13, "ping")])
        for req_id, fragment in {2: "TEST@50:SA", 3: "[10, 125] dbar", 4: "adjacent", 5: "increasing", 6: "25 dbar",
                                 7: "finite", 8: "CT", 11: "adjacent", 12: "variable"}.items():
            with self.subTest(req_id=req_id):
                self.assertTrue(rows[req_id]["result"]["isError"])
                self.assertIn(fragment, rows[req_id]["result"]["content"][0]["text"])
        self.assertEqual(rows[9]["error"]["code"], -32602)
        self.assertEqual(rows[10]["error"]["code"], -32601)
        self.assertEqual(rows[13]["result"], {})

    def test_bad_json_recovery_and_ambiguous_snapshot(self):
        _, rows = self.run_stdio(["broken-json", request(2, "ping")])
        self.assertEqual((rows[1]["id"], rows[1]["error"]["code"]), (None, -32700))
        self.assertEqual(rows[2]["result"], {})
        context = snapshot()
        context["samples"][1]["pressureDbar"] = 10
        proc, frames = self.run_stdio([], context=context, check=False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("increase strictly", proc.stderr)
        self.assertEqual(frames, [])


if __name__ == "__main__":
    unittest.main()
