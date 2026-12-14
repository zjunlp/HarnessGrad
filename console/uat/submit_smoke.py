#!/usr/bin/env python3
"""Desktop browser UAT for the built Console and its same-origin submission mock."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

if __name__ == "__main__" and not __package__:
    from dropdowns import choose_option, dropdown_popup
else:
    from console.uat.dropdowns import choose_option, dropdown_popup

ROOT = Path(__file__).resolve().parents[2]
MOCK = ROOT / "console" / "uat" / "mock_submissions.py"
SPA = ROOT / "console" / "static" / "dist" / "index.html"


@contextmanager
def mock_service():
    env = {**os.environ, "HG_MOCK_SUBMISSION_STEP_SECONDS": "0.16"}
    with subprocess.Popen(
        [sys.executable, str(MOCK), "--port", "0"],
        cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    ) as process:
        try:
            with selectors.DefaultSelector() as ready:
                ready.register(process.stdout, selectors.EVENT_READ)
                if not ready.select(timeout=5):
                    raise RuntimeError("Mock server did not announce its address.")
            message = process.stdout.readline()
            if not message.startswith("mock submissions on "):
                stderr = process.stderr.read() if process.poll() is not None else ""
                raise RuntimeError(f"Mock server did not start: {message or stderr}")
            yield message.split()[3]
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def archive(name, data=b"mock archive"):
    return {"name": name, "mimeType": "application/gzip", "buffer": data}


def prepare(page, fixture, scenario="demo-valid"):
    choose_option(page.locator("#scenario"), scenario)
    page.set_input_files("#archive", fixture)


def confirm(page, status):
    page.locator("#submit").click()
    expect(page.locator("#submit-confirm-dialog")).to_be_visible()
    page.locator("#submit-confirm").click()
    expect(page.locator("#state-card")).to_have_attribute("data-status", status, timeout=12_000)


def desktop_checks(base, evidence_dir, checks, screenshots, errors):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        context.add_init_script("localStorage.setItem('hg.language', 'zh')")
        mock_authority = urlsplit(base).netloc
        context.route("**/*", lambda route: route.continue_()
                      if urlsplit(route.request.url).netloc == mock_authority else route.abort())

        def open_page(query=""):
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(f"{base}/launch.html?view=archive" + ("&" + query[1:] if query else ""))
            expect(dropdown_popup(page.locator("#scenario")).locator('[role="option"]')).to_have_count(4)
            return page

        page = open_page()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        expect(page.locator("#submit-demo")).to_have_count(0)
        screenshot = evidence_dir / "submit-1440.png"
        page.screenshot(path=str(screenshot), full_page=True)
        screenshots.append(str(screenshot))
        checks.append("initial-1440")

        dropzone = page.locator("#dropzone")
        dropzone.focus()
        with page.expect_file_chooser() as chooser:
            dropzone.press("Enter")
        chooser.value.set_files(archive("keyboard.tar.gz", b"keyboard"))
        expect(page.locator("#file-name")).to_have_text("keyboard.tar.gz")
        expect(page.locator("#submit")).to_be_disabled()
        checks.append("keyboard-upload")

        page = open_page()
        prepare(page, archive("valid.tar.gz", b"normal-lifecycle"))
        uploads = []
        page.on("request", lambda request: uploads.append(request.url)
                if request.method == "POST" and urlsplit(request.url).path == "/api/submissions" else None)
        opener = page.locator("#submit")
        dialog = page.locator("#submit-confirm-dialog")
        opener.click()
        expect(dialog).to_contain_text("valid.tar.gz")
        expect(dialog).to_contain_text("demo-valid")
        page.locator("#submit-cancel").click()
        expect(dialog).to_be_hidden()
        expect(opener).to_be_focused()
        opener.click()
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
        expect(opener).to_be_focused()
        assert not uploads
        checks.append("confirm-cancel")

        confirm(page, "scored")
        assert uploads == [f"{base}/api/submissions"]
        receipt = parse_qs(urlsplit(page.url).query)["submission"][0]
        assert receipt.startswith("sub-")
        checks.append("normal-lifecycle")
        page.reload()
        expect(page.locator("#state-card")).to_have_attribute("data-status", "scored")
        expect(page.locator("#state-line")).to_contain_text(receipt)
        assert uploads == [f"{base}/api/submissions"]
        checks.append("restore-receipt")
        page.goto(f"{base}/submit.html?submission={receipt}")
        expect(page.locator("#state-line")).to_contain_text(receipt)
        expect(page.locator("#state-card")).to_have_attribute("data-status", "scored")
        checks.append("legacy-receipt")

        page = open_page()
        prepare(page, archive("demo-invalid.tar.gz", b"invalid"), "demo-invalid")
        confirm(page, "scored")
        expect(page.locator(".submit-pool")).to_have_count(3)
        expect(page.locator(".submit-warning")).to_have_count(1)
        expect(page.locator(".submit-tasks tbody tr")).to_have_count(9)
        dev_score = page.get_by_role("table", name="dev").get_by_role("row").filter(has_text="分数")
        expect(dev_score.get_by_role("cell").last).to_have_text("—")
        checks.append("invalid-enrichment")

        page = open_page()
        prepare(page, archive("demo-failed.tar.gz", b"failed"))
        confirm(page, "failed")
        expect(page.locator("#state-error")).to_contain_text("沙箱")
        expect(page.locator("#result-root pre")).to_contain_text("mock driver started")
        checks.append("failed-lifecycle")

        page = open_page()
        prepare(page, archive("unavailable.tar.gz"), "demo-unavailable")
        expect(page.locator("#submit")).to_be_disabled()
        expect(page.locator("#scenario-note")).to_contain_text("数据集")
        checks.append("unavailable")

        for filename, data, message in [
            ("bad.txt", b"bad", "请选择 tar.gz、tar 或 zip 归档。"),
            ("too-big.tar.gz", b"x" * (21 * 1024 * 1024), "20 MiB"),
        ]:
            page = open_page()
            prepare(page, archive(filename, data))
            expect(page.locator("#submit-file-error")).to_contain_text(message)
            expect(page.locator("#submit")).to_be_disabled()
            checks.append(f"client-{filename}")

        for code, label in {
            "unsafe-path": "包里有越界路径",
            "unsafe-entry": "包里有不允许的条目类型",
            "payload-too-large": "包太大",
            "manifest-invalid": "harness.json 无效",
            "smoke-failed": "smoke 未通过",
        }.items():
            page = open_page()
            prepare(page, archive(f"reject-{code}.tar.gz", code.encode()))
            confirm(page, "rejected")
            expect(page.locator("#state-error")).to_contain_text(label)
            checks.append(f"reject-{code}")

        page = open_page("?demo=1")
        requests = []
        page.on("request", lambda request: requests.append(request.method))
        expect(page.locator("#submit-demo [data-demo]")).to_have_count(4)
        page.locator('[data-demo="scored"]').click()
        expect(page.locator("#state-card")).to_have_attribute("data-status", "scored")
        assert "POST" not in requests
        checks.append("demo-no-upload")
        context.close()
        browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path("/tmp/hg-submit-ui-browser-evidence.json"))
    parser.add_argument("--evidence-dir", type=Path, default=Path("/tmp/hg-submit-ui-browser-evidence"))
    args = parser.parse_args()
    checks, screenshots, errors = [], [], []
    result = {"checks": checks, "screenshots": screenshots, "errors": errors}
    try:
        if not SPA.is_file():
            raise RuntimeError("Build the Console with npm --prefix console/frontend run build before running UAT.")
        args.evidence_dir.mkdir(parents=True, exist_ok=True)
        with mock_service() as base:
            result["mock_port"] = urlsplit(base).port
            desktop_checks(base, args.evidence_dir, checks, screenshots, errors)
        assert not errors, errors
        result["status"] = "pass"
    except Exception as error:
        result.update(status="failed", error=f"{type(error).__name__}: {error}")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    output = json.dumps(result, ensure_ascii=False, indent=2)
    args.out.write_text(output + "\n", encoding="utf-8")
    print(output)
    return 0 if result["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
