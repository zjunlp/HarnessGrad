"""Offline desktop checks for submission controls during delayed reads."""
from urllib.parse import urlparse

import pytest

from console.uat.dropdowns import dropdown_popup
from test_console_launch_result_browser import serve_static

playwright = pytest.importorskip("playwright.sync_api")


def top(locator):
    return locator.evaluate("el => el.getBoundingClientRect().top + el.closest('main').scrollTop")


@pytest.mark.parametrize("state", ["scored", "failed"])
def test_delayed_prefill_and_receipt_keep_controls_and_evidence_in_place(state):
    held = {}
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as error:
            pytest.skip(f"Chromium unavailable: {error}")
        page = browser.new_page(viewport={"width": 1280, "height": 900}, locale="en-US")
        page.add_init_script("localStorage.setItem('hg.language', 'en')")

        def serve(route):
            path = urlparse(route.request.url).path
            if path == "/api/health":
                return route.fulfill(json={})
            if path == "/api/scenarios":
                return route.fulfill(json={"items": [
                    {"name": "offline-fixture", "dataset": "offline", "side": "train", "available": True}
                ]})
            if path == "/api/runs/fixture":
                return route.fulfill(json={"rounds": [{"tokens": 12, "calls": 2}]})
            if path in {
                "/api/harness/archive", "/api/submissions/fixture", "/api/submissions/fixture/log",
                "/api/runs/fixture/rounds/0/traces",
            }:
                held[path] = route
                return
            if path.startswith("/api/"):
                return route.fulfill(status=404, json={"error": "not-found"})
            return serve_static(route, path)

        page.route("**/*", serve)
        with page.expect_request("**/api/harness/archive?candidate=alpha"), page.expect_request("**/api/submissions/fixture"):
            page.goto("http://console.test/submit.html?candidate=alpha&submission=fixture")
        row = page.locator("#file-row")
        scenario = page.locator("#scenario")
        title = page.locator("#submission-status-heading")
        playwright.expect(row).to_contain_text("Preparing candidate archive")
        playwright.expect(title).to_be_visible()
        playwright.expect(dropdown_popup(scenario).locator('[role="option"]')).to_have_count(2)
        before_prefill = top(scenario)
        held["/api/harness/archive"].fulfill(content_type="application/gzip", body=b"synthetic archive")
        playwright.expect(row.locator("#file-name")).to_have_text("alpha.tar.gz")
        assert top(scenario) == pytest.approx(before_prefill, abs=1)

        before_receipt = top(title)
        detail = {"submission_id": "fixture", "run_id": "fixture", "status": state,
                  "evidence": {"log": "/api/submissions/fixture/log"}}
        if state == "scored":
            detail["result"] = {"pools": {"dev": {"n": 1, "invalid": 1, "score": None}}}
            pending_path = "/api/runs/fixture/rounds/0/traces"
        else:
            detail["error"] = {"code": "sandbox-unavailable"}
            pending_path = "/api/submissions/fixture/log"
        with page.expect_request(lambda request: urlparse(request.url).path == pending_path):
            held["/api/submissions/fixture"].fulfill(json=detail)
        playwright.expect(page.locator("#state-card")).to_have_attribute("data-status", state)
        assert top(title) == pytest.approx(before_receipt, abs=1)
        links = page.get_by_role("heading", name="Evidence links")
        before_evidence = top(links)
        if state == "scored":
            held[pending_path].fulfill(json={"tasks": [{"name": "fixture.jsonl", "score": None}]})
            playwright.expect(page.locator(".submit-tasks tbody tr")).to_have_count(1)
        else:
            held[pending_path].fulfill(content_type="text/plain", body="synthetic failure log")
            playwright.expect(page.get_by_text("View log tail", exact=True)).to_be_visible()
        assert top(links) == pytest.approx(before_evidence, abs=1)
        browser.close()
