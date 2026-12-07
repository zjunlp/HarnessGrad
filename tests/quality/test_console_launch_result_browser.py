"""Offline browser coverage for launch confirmation and the diagnostics handoff."""
from pathlib import Path
from urllib.parse import unquote, urlparse

import pytest

from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"


def serve_static(route, path):
    file = static_path(path, root=STATIC)
    if file is None:
        return route.fulfill(status=404, body="not found")
    mime = {".html": "text/html", ".css": "text/css", ".js": "text/javascript"}.get(file.suffix, "text/plain")
    return route.fulfill(status=200, content_type=mime, body=file.read_bytes())


@pytest.mark.parametrize("language,labels", [
    ("zh", ("查看运行", "查看启动日志")),
    ("en", ("View run", "View launch log")),
])
@pytest.mark.parametrize("viewport", [
    pytest.param({"width": 1280, "height": 900}, id="desktop"),
    pytest.param({"width": 397, "height": 727}, id="compact"),
])
def test_successful_launch_links_run_and_bounded_log_without_server_path(language, labels, viewport):
    run_id = 'console-run-<&"'
    fixture = {
        "datasets": [{"name": "fixture", "kind": "fixture"}],
        "harnesses": ["loop"], "candidates": [], "improvers": [], "methods": [],
        "task_models": ["mock"], "meta_models": [],
        "defaults": {"dataset": "fixture", "harness": "loop", "method": "none",
                     "task_backend": "mock", "task_model": "mock", "rounds": 0},
    }
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        context = browser.new_context(viewport=viewport)
        theme = "dark" if language == "zh" else "light"
        context.add_init_script(f"localStorage.setItem('hg.language', '{language}')")
        context.add_init_script(f"localStorage.setItem('hg.theme', '{theme}')")

        def serve(route):
            request = route.request
            path = unquote(urlparse(request.url).path)
            if path == "/api/launch/form":
                return route.fulfill(json=fixture)
            if path == "/api/launch/preview":
                return route.fulfill(json={"argv": ["python3", "driver.py"],
                                           "preflight": {"ok": True}})
            if path == "/api/runs" and request.method == "POST":
                return route.fulfill(status=202, json={
                    "run_id": run_id,
                    "log": "/private/server/console-secret.log",
                    "argv": ["python3", "driver.py", "--run-id", run_id],
                })
            if path == f"/api/runs/{run_id}/launch-log":
                return route.fulfill(json={"text": "synthetic launch failed\n", "truncated": False})
            if path.startswith("/api/"):
                return route.fulfill(status=404, json={"error": "not-found"})
            return serve_static(route, path)

        context.route("**/*", serve)
        page = context.new_page()
        page.goto("http://console.test/launch.html")
        page.locator("#go").wait_for(state="visible")
        page.wait_for_function("() => !document.querySelector('#go').disabled")
        state = page.locator("#state")
        playwright.expect(state).to_have_attribute("data-tone", "ok")
        playwright.expect(state).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        page.locator("#go").click()
        page.locator("#launch-confirm").click()

        run_link = page.get_by_role("link", name=labels[0])
        run_link.wait_for()
        assert run_link.get_attribute("href") == f"/index.html#/runs/console-run-%3C%26%22"
        assert "/private/server" not in page.locator("#result").inner_text()
        assert run_id in page.locator("#result").inner_text()
        assert run_link.is_visible()
        assert page.locator("#result").evaluate(
            "el => el.parentElement.parentElement.scrollLeft") == 0
        assert page.locator("#result").evaluate(
            "el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }")

        page.get_by_role("button", name=labels[1]).click()
        playwright.expect(page.locator("#launched-log")).to_contain_text("synthetic launch failed")
        context.close()
        browser.close()


def test_edit_during_installation_preview_reuses_check_and_refusal_refreshes_it():
    sha = "a" * 64
    fixture = {
        "datasets": [{"name": "fixture"}], "harnesses": ["pi"],
        "installations": {"pi": {"default_mode": "editable", "modes": {
            "editable": [{"version": "1.6.0", "verified": True}], "fixed": []}}},
        "defaults": {"dataset": "fixture", "harness": "pi", "task_model": "mock"},
    }
    installation = {"version": "1.6.0", "mode": "editable", "verified": True, "sha256": sha}
    preview = {"argv": ["python3", "driver.py"], "preflight": {"ok": True}, "installation": installation}
    requests, first = [], []
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page.add_init_script("localStorage.setItem('hg.theme', 'light')")

        def serve(route):
            path = urlparse(route.request.url).path
            if path == "/api/launch/form":
                return route.fulfill(json=fixture)
            if path == "/api/launch/preview":
                requests.append(route.request.post_data_json)
                if len(requests) == 1:
                    first.append(route)
                    return
                return route.fulfill(json=preview)
            if path == "/api/runs" and route.request.method == "POST":
                assert route.request.post_data_json["installation_sha256"] == sha
                return route.fulfill(status=400, json={"error": "installation-unavailable"})
            return serve_static(route, path)

        page.route("**/*", serve)
        with page.expect_request("**/api/launch/preview"):
            page.goto("http://console.test/launch.html")
        opener = page.locator("#go")
        placement = "el => el.getBoundingClientRect().top + el.closest('main').scrollTop"
        before_preview = opener.evaluate(placement)
        state = page.locator("#state")
        playwright.expect(state).to_have_attribute("data-tone", "wait")
        playwright.expect(state).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        page.locator("#f-jobs").fill("2")
        page.wait_for_timeout(350)  # Let the debounce finish while the first check remains pending.
        assert len(requests) == 1 and not requests[0]["installation_sha256"]
        with page.expect_request("**/api/launch/preview") as updated:
            first[0].fulfill(json=preview)
        assert updated.value.post_data_json["jobs"] == 2
        assert updated.value.post_data_json["installation_sha256"] == sha

        playwright.expect(opener).to_be_enabled()
        assert opener.evaluate(placement) == pytest.approx(before_preview, abs=1)
        page.locator("#go").click()
        assert "editable / 1.6.0" in page.locator("#launch-confirm-summary").inner_text()
        with page.expect_request("**/api/launch/preview") as refreshed:
            page.locator("#launch-confirm").click()
        assert not refreshed.value.post_data_json["installation_sha256"]
        browser.close()


def test_launch_dialog_requires_current_preview_and_only_submits_once():
    host = "https://configuration-host.invalid"
    key = "synthetic-key"
    form = {
        "datasets": [{"name": "fixture"}], "harnesses": ["loop"],
        "defaults": {"dataset": "fixture", "harness": "loop", "task_backend": "openai",
                     "task_base_url": host, "task_model": "fixture-solver"},
    }
    launches = []
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page.add_init_script("localStorage.setItem('hg.language', 'en')")
        page.add_init_script("localStorage.setItem('hg.theme', 'light')")

        def serve(route):
            request = route.request
            path = urlparse(request.url).path
            if path == "/api/launch/form":
                return route.fulfill(json=form)
            if path == "/api/launch/preview":
                return route.fulfill(json={
                    "argv": ["python3", "driver.py", "--gpu-budget", "8"],
                    "preflight": {"ok": True},
                    "scope": {
                        "dataset": "fixture", "side": "train", "split": "declared", "sampling": "all",
                        "task_count": None, "rounds": 0, "trials_per_task": 1,
                        "jobs": request.post_data_json["jobs"],
                        "solver": {"backend": "openai", "model": "fixture-solver", "wire": "responses"},
                        "editor": {"method": "none", "improver": "none", "active": False},
                    },
                    "env": {"HG_AGENT_BASE_URL": host, "HG_AGENT_API_KEY": key},
                })
            if path == "/api/runs" and request.method == "POST":
                launches.append(route)
                return
            return serve_static(route, path)

        page.route("**/*", serve)
        page.goto("http://console.test/launch.html")
        page.locator("#f-task-api-key").fill(key)
        opener = page.locator("#go")
        dialog = page.get_by_role("dialog", name="Confirm launch")
        cancel = dialog.get_by_role("button", name="Cancel")
        confirm = dialog.get_by_role("button", name="Start experiment")
        summary = dialog.locator("#launch-confirm-summary")
        page.locator("#launch-confirm-dialog").evaluate("""modal => {
          modal.addEventListener("focusin", () => {
            window.readySummaryAtFocus = modal.querySelector("#launch-confirm-summary")?.textContent ?? "";
          }, { once: true });
        }""")
        opener.click()
        playwright.expect(cancel).to_be_focused()
        assert "fixture-solver" in page.evaluate("window.readySummaryAtFocus")
        text = summary.inner_text()

        def scope_value(label):
            return summary.locator("dl > div").filter(has=page.get_by_text(label, exact=True)).locator("dd")

        for label, value in (
            ("Dataset and scope", "fixture / train / declared / all"),
            ("Harness", "loop"),
            ("Task count", "Not determined"),
            ("Rounds", "0"),
            ("Trials per task", "1"),
            ("Concurrent jobs", "1"),
            ("Shared execution slots", "8"),
            ("Editor", "No model editing"),
        ):
            playwright.expect(scope_value(label)).to_have_text(value)
        solver = scope_value("Solver")
        playwright.expect(solver.get_by_text("openai / fixture-solver", exact=True)).to_be_visible()
        playwright.expect(solver.get_by_text("Responses", exact=True)).to_be_visible()
        playwright.expect(summary.get_by_role("button", name="About the execution budget")).to_be_visible()
        assert key not in text and host not in text
        page.keyboard.press("Escape")
        playwright.expect(dialog).to_be_hidden()
        playwright.expect(opener).to_be_focused()
        opener.click()
        cancel.press("Enter")
        playwright.expect(dialog).to_be_hidden()
        playwright.expect(opener).to_be_focused()
        assert not launches

        opener.click()
        page.locator("#f-jobs").evaluate("""el => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(el, "2");
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }""")
        playwright.expect(dialog).to_be_hidden()
        page.locator("#launch-confirm-form").evaluate("el => el.requestSubmit()")
        assert not launches

        opener.click()
        playwright.expect(scope_value("Concurrent jobs")).to_have_text("2")
        with page.expect_request("**/api/runs") as request:
            confirm.click()
        assert request.value.post_data_json["jobs"] == 2
        assert request.value.post_data_json["task_api_key"] == key
        playwright.expect(dialog).to_be_hidden()
        playwright.expect(page.locator("#result")).to_be_focused()
        state = page.locator("#state")
        playwright.expect(state).to_have_attribute("data-tone", "wait")
        page.locator("#f-jobs").fill("3")
        budget = page.locator("#scope dl").filter(has=page.get_by_text("Concurrent jobs", exact=True))
        playwright.expect(budget).to_contain_text("3")
        playwright.expect(opener).to_be_disabled()
        page.locator("#launch-confirm-form").evaluate("el => el.requestSubmit()")
        assert len(launches) == 1
        launches[0].fulfill(status=202, json={"run_id": "confirmed-fixture"})
        playwright.expect(page.locator("#result")).to_contain_text("confirmed-fixture")
        playwright.expect(opener).to_be_enabled()
        jobs = page.locator("#f-jobs")
        jobs.fill("0")
        jobs.blur()
        playwright.expect(state).to_have_attribute("data-tone", "input")
        playwright.expect(state).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        playwright.expect(jobs).to_have_attribute("aria-invalid", "true")
        playwright.expect(page.locator("#f-jobs-error")).to_have_text("Enter a whole number from 1 to 64.")
        playwright.expect(opener).to_be_disabled()
        browser.close()
