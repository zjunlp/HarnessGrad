"""Focused contract checks for the standalone submission mock."""
from __future__ import annotations

import importlib.util
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch
import time

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("hg_mock_submissions", ROOT / "console/uat/mock_submissions.py")
MOCK = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MOCK)


class MockContractTests(unittest.TestCase):
    def test_scenario_rows_match_v1_required_shape(self):
        required = {"name", "dataset", "split", "side", "sampling", "rounds", "trials", "tasks", "available", "reason", "expected_minutes"}
        self.assertEqual(len(MOCK.SCENARIOS), 3)
        self.assertTrue(any(row["available"] is False for row in MOCK.SCENARIOS))
        for row in MOCK.SCENARIOS:
            self.assertTrue(required <= row.keys())

    def test_named_rejection_cases_and_invalid_score_are_separate(self):
        archive = b"test archive bytes"
        cases = {
            "reject-unsafe-path.zip": "unsafe-path",
            "reject-unsafe-entry.zip": "unsafe-entry",
            "reject-payload-too-large.zip": "payload-too-large",
            "reject-manifest-invalid.zip": "manifest-invalid",
            "reject-smoke-failed.zip": "smoke-failed",
        }
        for filename, expected in cases.items():
            status, body = MOCK.STORE.create({"scenario": "demo-valid"}, (filename, archive))
            self.assertEqual(body["error"]["code"], expected)
            self.assertIn(status, (400, 413))
        for filename in ("reject-payload-too-large.zip", "reject-archive-too-large.zip"):
            status, body = MOCK.STORE.create({"scenario": "demo-valid"}, (filename, archive))
            self.assertEqual(body["error"]["code"], filename.removeprefix("reject-").removesuffix(".zip"))
            self.assertEqual(status, 413)
        result = MOCK.result_for("demo-invalid")
        self.assertGreater(result["pools"]["dev"]["invalid"], 0)
        self.assertIsNone(result["pools"]["dev"]["score"])
        self.assertTrue(result["warnings"])

    def test_every_frozen_error_code_has_a_frontend_translation(self):
        contract = (ROOT / "docs/harness-submission-api.md").read_text(encoding="utf-8")
        section = contract.split("## 6. 错误码词表", 1)[1].split("\n---", 1)[0]
        codes = set(re.findall(r"^\| `([^`]+)` \|", section, re.MULTILINE))
        source = (ROOT / "console/frontend/src/pages/experiments/submission.ts").read_text(encoding="utf-8")
        mapping = source.split("const problems:", 1)[1].split("\n};", 1)[0]
        mapped = {code: json.loads(messages) for code, messages in re.findall(
            r'^\s*"([^"]+)": (\[\[.+\]\]),$', mapping, re.MULTILINE)}
        # 26 request-time codes plus the three failure-time ones §1 lists for a
        # `failed` submission (`internal-error`, `sandbox-unavailable`, `run-refused`).
        self.assertEqual(len(codes), 29)
        self.assertEqual(set(mapped), codes)
        for code, (title, guidance) in mapped.items():
            with self.subTest(code=code):
                for english, chinese in (title, guidance):
                    self.assertTrue(english.strip())
                    self.assertRegex(chinese, r'[\u4e00-\u9fff]')

    def test_state_is_monotonic_and_result_counts_are_honest(self):
        status, accepted = MOCK.STORE.create({"scenario": "demo-invalid"}, ("valid.tar.gz", b"unique-state"))
        self.assertEqual(status, 202)
        ident = accepted["submission_id"]
        item = MOCK.STORE.items[ident]
        before = item["created_ts"]
        observed = []
        for offset in (0.0, MOCK.STEP_SECONDS * 0.5, MOCK.STEP_SECONDS * 1.1, MOCK.STEP_SECONDS * 2.1):
            item["created_ts"] = before - offset
            observed.append(MOCK.STORE.view(ident)["status"])
        self.assertEqual(observed, ["queued", "queued", "running", "scored"])
        result = MOCK.result_for("demo-invalid")
        for pool in result["pools"].values():
            self.assertEqual(pool["n"], pool["measured"] + pool["invalid"])
            if pool["invalid"]:
                self.assertIsNone(pool["score"])

    def test_failed_fixture_has_no_result(self):
        status, accepted = MOCK.STORE.create({"scenario": "demo-valid"}, ("demo-failed.tar.gz", b"unique-failed"))
        self.assertEqual(status, 202)
        item = MOCK.STORE.items[accepted["submission_id"]]
        item["created_ts"] -= MOCK.STEP_SECONDS * 2.1
        detail = MOCK.STORE.view(accepted["submission_id"])
        self.assertEqual(detail["status"], "failed")
        self.assertIsNone(detail["result"])
        self.assertEqual(detail["error"]["code"], "sandbox-unavailable")

    def test_filename_fixtures_cover_all_archive_rejection_codes(self):
        archive_codes = MOCK.REJECTION_CODES & {
            "bad-archive", "payload-too-large", "too-many-entries", "archive-too-large",
            "unsafe-path", "unsafe-entry", "ambiguous-root", "manifest-missing",
            "manifest-invalid", "entrypoint-missing", "backend-unsupported", "install-missing",
            "env-kind-unsupported", "smoke-failed"}
        for index, code in enumerate(sorted(archive_codes)):
            status, body = MOCK.STORE.create({"scenario": "demo-valid"}, (f"reject-{code}.tar.gz", f"bytes-{index}".encode()))
            self.assertEqual(body["error"]["code"], code)
            self.assertIn(status, (400, 413))

    def test_tree_identity_is_explicitly_mocked(self):
        status, body = MOCK.STORE.create({"scenario": "demo-valid"}, ("identity.tar.gz", b"unique-identity"))
        self.assertEqual(status, 202)
        self.assertTrue(body["tree_sha256"].startswith("mock:"))

    def test_query_boundary_rejects_unknown_duplicate_and_range(self):
        for raw in ("unknown=x", "limit=1&limit=2"):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    MOCK.checked_query(raw, {"limit", "cursor"})
        self.assertEqual(MOCK.checked_query("limit=10&cursor=id", {"limit", "cursor"}),
                         {"limit": "10", "cursor": "id"})

    def test_serves_app_and_api_on_one_origin_and_rejects_cross_origin_upload(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "dist").mkdir()
            (root / "dist/index.html").write_text("<title>Mock SPA fixture</title>", encoding="utf-8")
            with patch.object(MOCK, "STATIC", root), ThreadingHTTPServer(("127.0.0.1", 0), MOCK.Handler) as httpd:
                thread = Thread(target=httpd.serve_forever)
                thread.start()
                port = httpd.server_port
                http = HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    http.request("GET", "/submit.html?demo=1")
                    response = http.getresponse()
                    self.assertEqual((response.status, response.read()), (200, b"<title>Mock SPA fixture</title>"))
                    origin = f"http://127.0.0.1:{port}"
                    http.request("GET", "/api/scenarios", headers={"Origin": origin})
                    response = http.getresponse()
                    self.assertEqual((response.status, json.loads(response.read())["items"]), (200, MOCK.SCENARIOS))
                    other_port = 1 if port != 1 else 2
                    http.request("POST", "/api/submissions", headers={"Origin": f"http://127.0.0.1:{other_port}"})
                    response = http.getresponse()
                    self.assertEqual(response.status, 403)
                    self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
                    self.assertEqual(json.loads(response.read())["error"]["code"], "origin-forbidden")
                finally:
                    http.close()
                    httpd.shutdown()
                    thread.join()


if __name__ == "__main__":
    unittest.main()
