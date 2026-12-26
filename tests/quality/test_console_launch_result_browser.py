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


def test_archive_selects_the_solver_and_library_reuses_versions_and_saved_candidates():
    versions = [
        {"id": "root", "parent": None, "number": "v1.0", "label": "Initial", "origin": {},
         "ref": "library:loop:root", "library": "Loop"},
        {"id": "child", "parent": "root", "number": "v1.1", "label": "Shorter", "origin": {},
         "ref": "library:loop:child", "library": "Loop"},
    ]
    fixture = {
        "datasets": [{"name": "fixture"}], "harnesses": ["loop"],
        "candidates": [{"name": "older"}], "library_versions": versions[:1],
        "defaults": {"dataset": "fixture", "harness": "loop", "task_backend": "mock", "task_model": "mock"},
    }
    previews = []

    def serve(route):
        path = urlparse(route.request.url).path
        if path == "/api/launch/form":
            return route.fulfill(json=fixture)
        if path == "/api/harness/libraries":
            return route.fulfill(json={"libraries": [{"id": "loop", "name": "Loop", "versions": versions}]})
        if path == "/api/harness/import":
            return route.fulfill(status=201, json={"candidate": "my-upload"})
        if path == "/api/launch/preview":
            previews.append(route.request.post_data_json["harness"])
            return route.fulfill(json={
                "argv": ["python3", "driver.py", "--expected-harness-sha256", "a" * 64,
                         "--expected-harness-filesystem-sha256", "b" * 64],
                "preflight": {"ok": True},
            })
        if path.startswith("/api/"):
            return route.fulfill(status=404, json={"error": "not-found"})
        return serve_static(route, path)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        page = browser.new_page(viewport={"width": 397, "height": 727})
        page.route("**/*", serve)
        page.goto("http://console.test/launch.html")
        expect = playwright.expect
        selector = page.locator("#f-harness")
        go = page.locator("#go")
        expect(selector).to_have_attribute("value", "loop")
        page.locator("input[name=harness-source][value=import]").check()
        expect(selector).to_have_count(0)
        expect(go).to_be_disabled()
        page.locator("#archive").set_input_files({"name": "agent.zip", "mimeType": "application/zip", "buffer": b"zip"})
        expect(page.locator("#selected-import strong")).to_have_text("my-upload")
        expect(page.locator("#reimport")).to_be_visible()
        expect(selector).to_have_count(0)
        expect(go).to_be_enabled()
        assert previews[-1] == "candidate:my-upload"

        page.locator("input[name=harness-source][value=library]").check()
        selector.click()
        menu = page.locator("#launch-versions")
        menu.locator("input").fill("v1.1")
        expect(menu.locator(".picker-tree")).to_contain_text("Initial")
        menu.locator('[data-source="library:loop:child"]').click()
        expect(selector).to_have_attribute("value", "library:loop:child")
        expect(selector).to_contain_text("v1.1 Shorter")
        expect(page.locator("#scope")).to_contain_text("v1.1 Shorter")
        expect(go).to_be_enabled()
        assert previews[-1] == "library:loop:child"
        selector.click()
        menu.locator('[data-filter="saved"]').click()
        expect(menu.locator('[data-source="candidate:my-upload"]')).to_be_visible()
        menu.locator('[data-source="candidate:older"]').click()
        expect(selector).to_have_attribute("value", "candidate:older")
        expect(go).to_be_enabled()
        assert previews[-1] == "candidate:older"
        browser.close()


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
    name = 'demo · 验证 <v1> & loop'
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
                assert "experiment_name" not in request.post_data_json
                return route.fulfill(json={"argv": ["python3", "driver.py"],
                                           "preflight": {"ok": True}})
            if path == "/api/runs" and request.method == "POST":
                assert "experiment_name" not in request.post_data_json
                return route.fulfill(status=202, json={
                    "run_id": run_id,
                    "experiment_name": name,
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
        assert not page.locator("#submit-boundary-title").count()
        playwright.expect(page.locator("#f-experiment-name")).to_have_count(0)
        page.locator("#go").click()
        playwright.expect(page.locator("#launch-confirm-summary")).not_to_contain_text(
            "实验名称" if language == "zh" else "Experiment name")
        page.locator("#launch-confirm").click()

        run_link = page.get_by_role("link", name=labels[0])
        run_link.wait_for()
        assert run_link.get_attribute("href") == f"/index.html#/runs/console-run-%3C%26%22"
        assert "/private/server" not in page.locator("#result").inner_text()
        assert run_id in page.locator("#result").inner_text()
        assert name in page.locator("#result").inner_text()
        assert run_link.is_visible()
        assert page.locator("#result").evaluate(
            "el => el.parentElement.parentElement.scrollLeft") == 0
        assert page.locator("#result").evaluate(
            "el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }")

        page.get_by_role("button", name=labels[1]).click()
        playwright.expect(page.locator("#launched-log")).to_contain_text("synthetic launch failed")
        context.close()
        browser.close()


def test_baseline_result_refreshes_active_drivers_without_clearing_other_runs():
    config = dict(dataset="demo", harness="loop", harness_version="", harness_mode="", sampling="all",
                  task_backend="mock", task_model="mock", jobs=1, trials=1)
    status = "running"

    def serve(route):
        path = urlparse(route.request.url).path
        if path == "/api/health":
            live = [{"run_id": "other"}]
            if status == "running":
                live.append({"run_id": "console-measured"})
            return route.fulfill(json={"running": live})
        if path == "/api/launch/form":
            return route.fulfill(json={"datasets": [{"name": "demo"}], "harnesses": ["loop"], "defaults": config})
        if path == "/api/runs/console-measured/baseline":
            return route.fulfill(json={"config": config, "status": status, "version": "fixture",
                                       "score": 0 if status == "ready" else None, "tasks": {}})
        if path.startswith("/api/"):
            return route.fulfill(json={})
        return serve_static(route, path)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        page = browser.new_page()
        page.route("**/*", serve)
        page.goto("http://console.test/launch.html?baseline=console-measured")
        live = page.locator("#live")
        playwright.expect(live).to_contain_text("console-measured")
        status = "ready"
        playwright.expect(page.locator('section[aria-labelledby="baseline-title"] strong')).to_have_text("0.000")
        playwright.expect(live).not_to_contain_text("console-measured", timeout=1000)
        playwright.expect(live).to_contain_text("other")
        browser.close()


def test_edit_during_installation_preview_reuses_check_and_refusal_refreshes_it():
    sha = "a" * 64
    fixture = {
        "datasets": [{"name": "fixture"}], "harnesses": ["pi"],
        "installations": {"pi": {"default_mode": "fixed", "modes": {
            "editable": [{"version": "1.7.0", "verified": True}], "fixed": [{"version": "1.6.0", "verified": True}]}}},
        "defaults": {"dataset": "fixture", "harness": "pi", "task_model": "mock"},
    }
    installation = {"version": "1.6.0", "mode": "fixed", "verified": True, "sha256": sha}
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
        state = page.locator("#state")
        playwright.expect(state).to_have_attribute("data-tone", "wait")
        playwright.expect(state).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        page.locator("#f-jobs").fill("2")
        page.wait_for_timeout(350)  # Let the debounce finish while the first check remains pending.
        # Filling the budget may scroll the form. Compare the sticky action at the same scroll position.
        before_preview = opener.evaluate(placement)
        assert len(requests) == 1 and not requests[0]["installation_sha256"]
        assert requests[0]["harness_mode"] == "fixed"
        with page.expect_request("**/api/launch/preview") as updated:
            first[0].fulfill(json=preview)
        assert updated.value.post_data_json["jobs"] == 2
        assert updated.value.post_data_json["installation_sha256"] == sha

        playwright.expect(opener).to_be_enabled()
        assert opener.evaluate(placement) == pytest.approx(before_preview, abs=1)
        page.locator("#go").click()
        assert "fixed / 1.6.0" in page.locator("#launch-confirm-summary").inner_text()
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
        dialog = page.get_by_role("dialog", name="Confirm baseline evaluation")
        cancel = dialog.get_by_role("button", name="Cancel")
        confirm = dialog.get_by_role("button", name="Confirm evaluation")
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
            ("Solver Harness", "loop"),
            ("Task count", "Not determined"),
            ("Concurrent jobs", "1"),
        ):
            playwright.expect(scope_value(label)).to_have_text(value)
        for label in ("Trials per task", "Improvement rounds", "Improvement method", "Editor Harness", "Editor model"):
            playwright.expect(scope_value(label)).to_have_count(0)
        playwright.expect(summary.get_by_role("button", name="About the execution budget")).to_be_visible()
        for panel in (page.locator("#scope"), summary):
            solver = panel.locator("dl > div").filter(has=page.get_by_text("Solver model", exact=True))
            playwright.expect(solver.locator("dd")).to_have_text("fixture-solver")
            playwright.expect(panel.get_by_text("Model API", exact=True)).to_be_visible()
            for label in ("Advanced information", "Global evaluation concurrency limit", "Shared execution slots"):
                playwright.expect(panel.get_by_text(label, exact=True)).to_have_count(0)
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
        assert request.value.post_data_json["trials"] == 1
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
