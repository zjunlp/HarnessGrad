"""Desktop browser coverage of Console domain forms with intercepted requests."""
import json
from pathlib import Path
from urllib.parse import urlparse

import pytest

from console.uat.dropdowns import OPTION_VALUES, choose_option
from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"
HOST = "http://console.test"
RUN_ID = "a" * 32
BASE_HARNESSES = ["loop", "codex", "miniswe", "opencode"]


@pytest.fixture(params=[(1280, "en"), (1440, "zh")], ids=["1280-en", "1440-zh"])
def workspace(request):
    width, language = request.param
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        try:
            context = browser.new_context(viewport={"width": width, "height": 900})
            context.add_init_script(f"localStorage.setItem('hg.language', '{language}')")
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            yield page, language
            assert not errors, errors
        finally:
            browser.close()


def serve(page, api):
    def handle(route):
        address = urlparse(route.request.url)
        if address.netloc != "console.test":
            return route.abort()
        path = address.path
        if path == "/api/domain/base-harnesses" and route.request.method == "GET":
            return route.fulfill(json={"harnesses": BASE_HARNESSES})
        if path.startswith("/api/domain"):
            return api(route, path)
        if path.startswith("/api/"):
            return route.fulfill(json={})
        asset = static_path(path, root=STATIC)
        if asset is None:
            return route.fulfill(status=404)
        mime = {".html": "text/html", ".css": "text/css", ".js": "text/javascript"}
        route.fulfill(content_type=mime.get(asset.suffix, "text/plain"), body=asset.read_bytes())

    page.route("**/*", handle)
    page.goto(HOST + "/domain.html")


def test_domain_json_keeps_independent_drafts(workspace):
    page, language = workspace
    serve(page, lambda route, _: route.fulfill(json={}))
    goal = page.locator("#domain-goal")
    harness = page.locator("#domain-harness")
    advanced = page.locator("#domain-advanced > summary")
    start = page.locator("#domain-start")
    editor = page.locator("#domain-config-json")
    back = page.locator("#domain-show-form")
    edit_json = page.locator("#domain-show-json")
    regenerate = page.locator("#domain-regenerate-json")
    dialog = page.locator("#domain-regenerate-dialog")

    playwright.expect(harness).to_be_visible()
    playwright.expect(harness).to_have_attribute("role", "combobox")
    playwright.expect(harness).to_have_accessible_name(
        "Select a starting Harness" if language == "en" else "选择起始 Harness"
    )
    playwright.expect(harness).to_have_text("Codex", use_inner_text=True)
    playwright.expect(page.get_by_text("Base Harness", exact=True)).to_be_hidden()
    playwright.expect(harness).to_have_attribute("value", "codex")
    playwright.expect(harness).to_be_enabled()
    playwright.expect(page.locator("input#domain-harness")).to_have_count(0)
    assert not page.locator("#domain-advanced").evaluate("details => details.open")
    assert page.evaluate(OPTION_VALUES, "#domain-harness") == ["codex", "loop", "miniswe", "opencode"]
    goal_box = goal.bounding_box()
    picker_box = harness.bounding_box()
    advanced_box = advanced.bounding_box()
    start_box = start.bounding_box()
    assert goal_box["y"] + goal_box["height"] <= picker_box["y"]
    assert picker_box["width"] <= 128
    picker_center = picker_box["y"] + picker_box["height"] / 2
    settings_center = advanced_box["y"] + advanced_box["height"] / 2
    start_center = start_box["y"] + start_box["height"] / 2
    assert picker_center == pytest.approx(settings_center, abs=2)
    assert picker_center == pytest.approx(start_center, abs=2)
    assert advanced_box["x"] + advanced_box["width"] <= picker_box["x"]
    assert 0 <= start_box["x"] - (picker_box["x"] + picker_box["width"]) <= 16

    advanced.click()
    playwright.expect(edit_json).to_be_visible()
    assert harness.bounding_box() == pytest.approx(picker_box, abs=1)
    assert start.bounding_box() == pytest.approx(start_box, abs=1)
    advanced.click()
    playwright.expect(edit_json).to_be_hidden()
    assert harness.bounding_box() == pytest.approx(picker_box, abs=1)
    assert start.bounding_box() == pytest.approx(start_box, abs=1)

    goal.fill("Original form goal")
    choose_option(harness, "loop")
    playwright.expect(harness).to_have_text("Loop", use_inner_text=True)
    advanced.click()
    edit_json.click()
    playwright.expect(harness).to_be_hidden()
    advanced.click()
    playwright.expect(editor).to_be_visible()
    assert json.loads(editor.input_value())["goal"] == "Original form goal"
    assert json.loads(editor.input_value())["harness"] == "base_harness/loop"
    back.click()
    goal.fill("Updated form goal")
    choose_option(harness, "miniswe")
    advanced.click()
    edit_json.click()
    generated = json.loads(editor.input_value())
    assert generated["goal"] == "Updated form goal"
    assert generated["harness"] == "base_harness/miniswe"

    edited = {**generated, "goal": "Private JSON goal", "plugins": {"library": "/local/plugins"}}
    editor.fill(json.dumps(edited))
    back.click()
    playwright.expect(goal).to_have_value("Updated form goal")
    goal.fill("Newest form goal")
    edit_json.click()
    assert json.loads(editor.input_value()) == edited
    regenerate.click()
    playwright.expect(dialog).to_be_visible()
    scroll_at_dialog = page.locator("#console-main").evaluate("element => element.scrollTop")
    dialog.locator("button[value=cancel]").click()
    assert json.loads(editor.input_value()) == edited
    assert page.locator("#console-main").evaluate("element => element.scrollTop") == scroll_at_dialog
    regenerate.click()
    dialog.locator("button[value=replace]").click()
    playwright.expect(page.locator("#domain-json-origin")).to_have_text(
        "Generated from the form." if language == "en" else "由表单生成。"
    )
    assert json.loads(editor.input_value())["goal"] == "Newest form goal"
    assert "plugins" not in json.loads(editor.input_value())

    imported = editor.input_value()
    page.locator("#domain-config-file").set_input_files({
        "name": "task.json", "mimeType": "application/json", "buffer": imported.encode(),
    })
    playwright.expect(page.locator("#domain-json-origin")).to_have_text(
        "Imported JSON draft." if language == "en" else "从文件导入的 JSON 草稿。"
    )
    back.click()
    goal.fill("Later form goal")
    edit_json.click()
    playwright.expect(editor).to_have_value(imported)

    target_language = "zh" if language == "en" else "en"
    page.locator("#shell-open-settings").click()
    choose_option(page.locator("#sh-language"), target_language)
    page.locator("#sh-language-apply").click()
    playwright.expect(editor).to_have_value(imported)
    page.keyboard.press("Escape")

    leave_dialog = page.get_by_role("alertdialog")
    stay = leave_dialog.get_by_role("button", name="留在此处" if target_language == "zh" else "Stay here")
    leave = leave_dialog.get_by_role("button", name="离开" if target_language == "zh" else "Leave", exact=True)
    runs_link = page.locator('#sidebar .nav-item[href="/#/runs"]')
    runs_link.click()
    playwright.expect(leave_dialog).to_contain_text(
        "要离开此页并放弃领域配置草稿吗？" if target_language == "zh" else "Leave this page and discard your domain draft?"
    )
    playwright.expect(stay).to_be_focused()
    stay.click()
    assert page.url == HOST + "/domain.html"
    playwright.expect(editor).to_have_value(imported)

    runs_link.click()
    leave.click()
    playwright.expect(page).to_have_url(HOST + "/#/runs")
    page.evaluate("history.back()")
    playwright.expect(goal).to_have_value("")
    goal.fill("Do not discard when cancelling browser Forward")
    history_length = page.evaluate("history.length")
    page.evaluate("history.forward()")
    playwright.expect(stay).to_be_focused()
    assert page.url == HOST + "/domain.html"
    page.keyboard.press("Escape")
    playwright.expect(leave_dialog).to_be_hidden()
    playwright.expect(goal).to_have_value("Do not discard when cancelling browser Forward")
    page.evaluate("history.forward()")
    leave.click()
    playwright.expect(page).to_have_url(HOST + "/#/runs")
    assert page.evaluate("history.length") == history_length


def test_domain_launch_checks_current_payload_and_shows_safe_failure(workspace):
    page, language = workspace
    observed = []
    record = {
        "id": RUN_ID, "title": "Integration review", "stage": "incomplete",
        "failed_operation": "validate_candidate", "issue": "PRIVATE_DO_NOT_RENDER",
        "created_at": 1700000000, "updated_at": 1700003600, "active": False,
        "validation": {"score": 0.75}, "data_counts": {"train": 3, "validation": 2},
        "summary": {"source_count": 1, "import_count": 2, "questions": 12, "trials": 1},
        "final_test": "not_run",
    }

    def api(route, path):
        method = route.request.method
        if method == "POST":
            body = route.request.post_data_json
            observed.append((path, body))
            if path == "/api/domain/preview":
                harness = body.get("base_harness")
                if harness == "codex":
                    return route.fulfill(status=400, json={
                        "error": "domain-harness-unprepared", "field": "config.harness",
                        "detail": "PRIVATE_DO_NOT_RENDER",
                    })
                if harness == "miniswe":
                    return route.fulfill(status=404, content_type="text/plain", body="not found")
                if harness == "opencode":
                    return  # Leave this preview in flight until the form changes.
                return route.fulfill(json={"ok": True})
            return route.fulfill(json=record)
        return route.fulfill(json={"runs": [record]} if path == "/api/domain" else record)

    serve(page, api)
    goal = page.locator("#domain-goal")
    harness = page.locator("#domain-harness")
    advanced = page.locator("#domain-advanced > summary")
    start = page.locator("#domain-start")
    advanced_start = page.locator("#domain-start-advanced")
    error = page.locator("#domain-preview-message")
    playwright.expect(advanced_start).to_be_hidden()
    start.click()
    playwright.expect(goal).to_be_focused()
    assert not observed

    goal.fill("Private goal")
    start.click()
    playwright.expect(error).to_contain_text("prepared installation" if language == "en" else "运行环境")
    assert observed[0][1]["base_harness"] == "codex"
    assert observed[0][1]["config"]["harness"] == "base_harness/codex"
    playwright.expect(page.locator("body")).not_to_contain_text("PRIVATE_DO_NOT_RENDER")
    playwright.expect(harness).to_have_attribute("aria-invalid", "true")
    page.locator("#domain-preview-field").click()
    playwright.expect(harness).to_be_focused()
    assert not page.locator("#domain-advanced").evaluate("details => details.open")

    choose_option(harness, "miniswe")
    start.click()
    playwright.expect(error).to_contain_text("Restart" if language == "en" else "重启")
    choose_option(harness, "opencode")
    advanced.click()
    with page.expect_request("**/api/domain/preview"):
        advanced_start.click()
    playwright.expect(start).to_be_disabled()
    playwright.expect(advanced_start).to_be_disabled()
    playwright.expect(page.locator("#domain-init")).to_be_disabled()
    playwright.expect(page.locator("#domain-advanced").get_by_text(
        "Checking configuration…" if language == "en" else "正在检查配置…", exact=True
    )).to_be_visible()
    with page.expect_event("requestfailed", predicate=lambda req: req.url.endswith("/api/domain/preview")):
        choose_option(harness, "loop")
    playwright.expect(start).to_be_enabled()
    playwright.expect(advanced_start).to_be_enabled()
    assert [path for path, _ in observed] == ["/api/domain/preview"] * 3
    assert observed[-1][1]["base_harness"] == "opencode"

    page.locator("#domain-title").fill("  Integration review  ")
    page.locator("#domain-base-dir").fill("/local")
    page.evaluate("window.domainBrowserDocument = true")
    advanced_start.click()
    page.wait_for_url(f"{HOST}/domain.html?run={RUN_ID}")
    assert page.evaluate("window.domainBrowserDocument") is True
    assert [path for path, _ in observed[-2:]] == ["/api/domain/preview", "/api/domain"]
    assert observed[-1][1] == observed[-2][1]
    assert observed[-1][1]["title"] == "Integration review"
    assert observed[-1][1]["base_dir"] == "/local"
    assert observed[-1][1]["mode"] == "run"
    assert observed[-1][1]["base_harness"] == "loop"
    assert observed[-1][1]["config"]["harness"] == "base_harness/loop"
    playwright.expect(page.locator("#domain-overview")).to_have_text("Integration review")
    playwright.expect(page.locator("#domain-summary")).to_be_visible()
    playwright.expect(page.locator("#domain-run-issue")).to_contain_text(
        "Testing the candidate" if language == "en" else "用验证题测试候选"
    )
    assert page.locator("#domain-stages li").evaluate_all("steps => steps.map(step => step.dataset.state)") == [
        "completed", "completed", "failed", "pending",
    ]
    page.locator("#domain-run-list-panel > summary").click()
    history = page.locator("#domain-runs a[aria-current=page]")
    playwright.expect(history).to_contain_text("Integration review")
    playwright.expect(history).to_contain_text("75%")
    playwright.expect(history.locator("time")).to_have_attribute("datetime", "2023-11-14T23:13:20.000Z")
    playwright.expect(history.locator(".domain-run-stage")).to_have_attribute("data-tone", "failed")
    playwright.expect(page.locator("body")).not_to_contain_text("Private goal")
    playwright.expect(page.locator("body")).not_to_contain_text("PRIVATE_DO_NOT_RENDER")

    page.locator("#domain-new").click()
    goal.fill("Initialize from JSON")
    advanced.click()
    page.locator("#domain-show-json").click()
    editor = page.locator("#domain-config-json")
    generated = json.loads(editor.input_value())
    assert generated["harness"] == "base_harness/codex"
    editor.fill(json.dumps({**generated, "harness": "base_harness/opencode"}))
    page.locator("#domain-init").click()
    page.wait_for_url(f"{HOST}/domain.html?run={RUN_ID}")
    assert [path for path, _ in observed[-2:]] == ["/api/domain/preview", "/api/domain"]
    assert observed[-1][1] == observed[-2][1]
    assert observed[-1][1]["mode"] == "init"
    assert "base_harness" not in observed[-1][1]
    assert observed[-1][1]["config"]["harness"] == "base_harness/opencode"


def test_domain_pending_requests_keep_controls_and_known_run_in_place(workspace):
    page, language = workspace
    routes = {}
    detail_path = f"/api/domain/{RUN_ID}"
    cold_id = "b" * 32
    record = {
        "id": RUN_ID, "title": "Known run", "stage": "edit", "active": False, "final_test": "not_run",
        "comparison": {"adopted": True, "incumbent_score": 0.7, "candidate_score": 0.8, "gain": 0.1},
    }

    def api(route, path):
        routes[(route.request.method, path)] = route

    serve(page, api)
    goal = page.locator("#domain-goal")
    start = page.locator("#domain-start")
    goal.fill("Temporary draft")
    box = start.bounding_box()
    with page.expect_request("**/api/domain/preview"):
        start.click()
    playwright.expect(page.locator("#domain-create-status")).to_have_text(
        "Checking configuration…" if language == "en" else "正在检查配置…"
    )
    assert start.bounding_box() == box
    with page.expect_request(lambda req: req.method == "POST" and req.url.endswith("/api/domain")):
        routes[("POST", "/api/domain/preview")].fulfill(json={"ok": True})
    playwright.expect(page.locator("#domain-create-status")).to_have_text(
        "Submitting…" if language == "en" else "正在提交…"
    )
    assert start.bounding_box() == box
    routes[("POST", "/api/domain")].fulfill(status=503, json={"error": "domain-create-failed"})
    playwright.expect(page.locator("#domain-preview-message")).to_be_visible()
    goal.fill("")

    disclosure = page.locator("#domain-run-list-panel > summary")
    rows = page.locator("#domain-runs")
    with page.expect_request("**/api/domain"):
        disclosure.click()
    playwright.expect(page.locator("#domain-list-status")).to_be_visible()
    routes[("GET", "/api/domain")].fulfill(json={"runs": [record]})
    history_row = rows.locator("a")
    playwright.expect(history_row).to_contain_text("Known run")
    row_box = history_row.bounding_box()
    disclosure.click()
    with page.expect_request("**/api/domain"):
        disclosure.click()
    playwright.expect(rows).to_have_attribute("aria-busy", "true")
    assert history_row.bounding_box() == row_box
    with page.expect_request("**" + detail_path):
        history_row.click()
    playwright.expect(page.locator("#domain-overview")).to_have_text("Known run")
    playwright.expect(page.locator("#domain-step")).to_be_disabled()
    playwright.expect(page.locator("#domain-comparison-summary")).to_contain_text(
        "The candidate was adopted." if language == "en" else "已采纳候选。"
    )
    routes[("GET", "/api/domain")].fulfill(json={"runs": [record]})
    routes[("GET", detail_path)].fulfill(json={**record, "title": "Refreshed run"})
    playwright.expect(page.locator("#domain-overview")).to_have_text("Refreshed run")
    playwright.expect(page.locator("#domain-step")).to_be_enabled()

    final = page.locator("#domain-final-status")
    final_box = final.bounding_box()
    with page.expect_request("**" + detail_path + "/step"):
        page.locator("#domain-step").click()
    playwright.expect(page.locator("#domain-action-status")).to_be_visible()
    assert final.bounding_box() == final_box
    routes[("POST", detail_path + "/step")].fulfill(json={**record, "title": "Refreshed run"})
    playwright.expect(page.locator("#domain-action-status")).to_be_hidden()

    cold_path = f"/api/domain/{cold_id}"
    with page.expect_request("**" + cold_path):
        page.goto(HOST + f"/domain.html?run={cold_id}")
    playwright.expect(page.locator("#domain-detail")).to_have_attribute("aria-busy", "true")
    playwright.expect(page.locator("#domain-run-id")).to_have_text(cold_id)
    playwright.expect(page.locator("#domain-comparison-summary")).to_have_text("")
    playwright.expect(page.locator("#domain-final-status")).to_have_text("")
    routes[("GET", cold_path)].fulfill(json={"id": cold_id, "stage": "frozen", "final_test": "not_run"})
    playwright.expect(page.locator("#domain-final-form")).to_be_visible()
