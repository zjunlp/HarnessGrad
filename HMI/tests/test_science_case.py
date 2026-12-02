"""Cross-check the actual browser snapshot with the science tool's independent reduction."""
import copy
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import unittest

SCIENCE = Path(__file__).resolve().parents[1] / "prototype" / "science"
spec = importlib.util.spec_from_file_location("science_case_tools", SCIENCE / "tools.py")
domain = importlib.util.module_from_spec(spec)
spec.loader.exec_module(domain)


@unittest.skipUnless(shutil.which("node"), "Node is needed to generate actual frontend snapshots")
class PhotometryReviewTests(unittest.TestCase):
    def snapshot(self, excluded):
        js = """
const a = require('./analysis.js');
const f = a.readCsv(require('node:fs').readFileSync('frames.csv','utf8'));
process.stdout.write(JSON.stringify(a.context(f,JSON.parse(process.argv[1]),1)));
"""
        out = subprocess.check_output(["node", "-e", js, json.dumps(excluded)], cwd=SCIENCE, text=True)
        return json.loads(out)

    def test_browser_claims_match_recomputed_outputs(self):
        for excluded, expected in (([], -1.0), (["F06"], 2.0)):
            context = self.snapshot(excluded)
            domain.validate(context)
            result = domain.call(context,"science_recompute",{})
            self.assertAlmostEqual(result["summary"]["depth_percent"],expected)
            self.assertEqual(result["remainingFlags"], [] if excluded else ["F06"])
            row = domain.call(context,"science_evidence",{"evidence_id":"FRAME-F06"})["evidence"]
            self.assertEqual(row["relativeFlux"],1.16)
            self.assertEqual(row["adopted"],not excluded)

    def test_range_preview_preserves_the_applied_summary(self):
        context = self.snapshot([])
        context["selectedRange"] = ["F05", "F06"]
        response = domain.call(context, "science_recompute", {})
        self.assertAlmostEqual(response["summary"]["depth_percent"], -1.0)
        self.assertEqual(response["rangePreview"]["operation"], "exclude")
        expected, _ = domain.reduce_frames(context["selectedRange"])
        self.assertEqual(response["rangePreview"]["summaryIfApplied"], expected)
        for invalid in (["F03", "F06"], ["F03", "F04"], ["F06", "F05"]):
            context["selectedRange"] = invalid
            with self.assertRaises(ValueError):
                domain.validate(context)

    def test_partial_data_and_corrupt_inputs(self):
        outside = ["F01","F02","F03","F10","F11","F12"]
        context = self.snapshot(outside)
        self.assertIsNone(domain.call(context,"science_recompute",{})["summary"]["depth_percent"])
        with self.assertRaises(ValueError):
            domain.call(context,"science_evidence",{"evidence_id":"FRAME-F99"})
        for key, value in (("target_e",6000),("adopted",False)):
            bad = copy.deepcopy(context)
            entry = next(e for e in bad["evidence"] if e["id"]=="FRAME-F06")
            entry[key]=value
            with self.assertRaises(ValueError):
                domain.validate(bad)
        bad=copy.deepcopy(context)
        next(e for e in bad["evidence"] if e["id"]=="ART-SUMMARY")["csv"]="invented"
        with self.assertRaises(ValueError):
            domain.validate(bad)
