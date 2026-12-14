"""Offline regression for model suggestions rendered by the Console."""
import os
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from console.uat.dropdowns import choose_option
from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(os.environ.get("HG_MODEL_SUGGESTIONS_STATIC", Path(__file__).resolve().parents[2] / "console" / "static"))


@pytest.mark.parametrize("theme,highlight", [
    ("light", "rgb(229, 241, 233)"),
    ("dark", "rgb(36, 63, 51)"),
])
def test_model_suggestions_use_theme_and_keep_free_text(theme, highlight):
    fixture = {
        "datasets": [{"name": "fixture"}],
        "harnesses": ["loop"],
        "methods": [{"name": "gepa"}],
        "improvers": [{"name": "fixture-cli", "kind": "cli", "model": "editor-base"}],
        "task_models": ["model-base", "model-fast", "model-large"],
        "meta_models": ["editor-base", "editor-fast"],
        "defaults": {"task_backend": "openai", "task_model": "model-base"},
    }

    def serve(route):
        url = urlsplit(route.request.url)
        if url.netloc != "console.test":
            return route.abort()
        if url.path == "/api/launch/form":
            return route.fulfill(json=fixture)
        if url.path == "/api/runs/console-fixture/baseline":
            return route.fulfill(json={"status": "ready", "score": 0, "version": "authored", "tasks": {"t1": 0},
                "config": {"dataset": "fixture", "harness": "loop", "harness_mode": "", "harness_version": "",
                           "task_backend": "openai", "task_model": "custom/vendor:model", "task_base_url": "",
                           "sampling": "all", "jobs": 1, "trials": 1}})
        if url.path == "/api/launch/preview":
            return route.fulfill(json={"argv": [], "preflight": {"ok": True}})
        if url.path.startswith("/api/"):
            return route.fulfill(json={})
        file = static_path(url.path, root=STATIC)
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        page = browser.new_page(locale="en-US", viewport={"width": 1440, "height": 900})
        page.add_init_script(f"localStorage.setItem('hg.theme', '{theme}')")
        page.route("**/*", serve)
        page.goto("http://console.test/launch.html")
        expect = playwright.expect
        panel = page.evaluate("""() => {
            const probe = document.body.appendChild(document.createElement('span'));
            probe.style.backgroundColor = 'var(--surface-glass)';
            const color = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return color;
        }""")
        assert panel != "rgba(0, 0, 0, 0)"
        solver = page.get_by_role("combobox", name="Solver model", exact=True)
        solver_list = page.get_by_role("listbox", name="Solver model", exact=True)
        expect(solver).to_have_value("model-base")
        solver.click()
        expect(solver_list).to_be_visible()
        expect(solver_list).to_have_css("background-color", panel)

        solver.fill("MODEL-F")
        match = solver_list.get_by_role("option", name="model-fast")
        expect(solver_list.get_by_role("option")).to_have_count(1)
        solver.press("ArrowDown")
        expect(match).to_have_css("background-color", highlight)
        expect(match).to_have_attribute("aria-selected", "true")
        expect(solver).to_have_attribute("aria-activedescendant", match.get_attribute("id"))
        with page.expect_request(lambda request: urlsplit(request.url).path == "/api/launch/preview"
                                 and request.post_data_json["task_model"] == "model-fast"):
            solver.press("Enter")
        expect(solver).to_have_value("model-fast")
        expect(solver).to_be_focused()
        expect(solver_list).to_be_hidden()

        solver.click()
        expect(solver_list).to_be_visible()
        solver.press("Escape")
        expect(solver).to_have_value("model-fast")
        expect(solver_list).to_be_hidden()
        with page.expect_request(lambda request: urlsplit(request.url).path == "/api/launch/preview"
                                 and request.post_data_json["task_model"] == "custom/vendor:model"):
            solver.fill("custom/vendor:model")
        expect(solver_list).to_be_hidden()

        page.goto("http://console.test/launch.html?baseline=console-fixture")
        page.locator("#improve-baseline").click()
        choose_option(page.locator("#f-method"), "gepa")
        editor = page.get_by_role("textbox", name="Editor model", exact=True)
        expect(editor).to_have_attribute("placeholder", "editor-base")
        expect(editor).to_have_value("editor-base")
        editor.click()
        expect(page.locator("#f-improver-model-options")).to_have_count(0)
        assert editor.get_attribute("list") is None
        with page.expect_request(lambda request: urlsplit(request.url).path == "/api/launch/preview"
                                 and request.post_data_json["improver_model"] == "editor-fast"):
            editor.fill("editor-fast")
        with page.expect_request(lambda request: urlsplit(request.url).path == "/api/launch/preview"
                                 and request.post_data_json["improver_model"] == "editor-base"):
            editor.clear()
        browser.close()


def test_harness_switch_keeps_solver_and_editor_defaults_independent():
    form = {
        "datasets": [{"name": "fixture"}, {"name": "demo"}],
        "harnesses": ["loop", "deepseek-harness", "codex"],
        "methods": [{"name": "sica_ci"}],
        "improvers": [{"name": "dsh", "kind": "cli", "model": "editor-only"},
                      {"name": "codex", "kind": "cli", "model": ""}],
        "defaults": {"dataset": "fixture", "task_backend": "openai", "task_model": "deepseek-test",
                     "task_base_url": "https://gateway.invalid/v1", "task_api_key_set": True},
    }
    previews = []

    def serve(route):
        request = route.request
        path = urlsplit(request.url).path
        if path == "/api/launch/form":
            return route.fulfill(json=form)
        if path == "/api/launch/preview":
            previews.append(request.post_data_json)
            return route.fulfill(json={"argv": [], "preflight": {"ok": True}})
        if path.startswith("/api/"):
            return route.fulfill(json={})
        file = static_path(path, root=STATIC)
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        page = browser.new_page(locale="zh-CN")
        page.route("**/*", serve)
        page.goto("http://console.test/launch.html")
        harness = page.locator("#f-harness")
        model = page.locator("#f-task-model")
        endpoint = page.locator("#f-task-base-url")
        key = page.locator("#f-task-api-key")
        expect = playwright.expect
        expect(page.locator("#f-dataset")).to_have_attribute("value", "demo")
        expect(page.locator("#fill-demo")).to_have_count(0)
        expect(model).to_have_value("mock")
        expect(page.locator("#f-jobs")).to_have_value("1")
        expect(page.locator('input[value="evaluate"]')).to_be_checked()
        choose_option(page.locator("#f-dataset"), "fixture")
        choose_option(harness, "deepseek-harness")
        expect(model).to_have_value("deepseek-test")
        expect(endpoint).to_have_value("https://gateway.invalid/v1")
        key.fill("synthetic-key")
        choose_option(harness, "codex")
        expect(key).to_have_value("")
        assert not key.get_attribute("placeholder")
        expect(endpoint).to_have_value("https://api.openai.com/v1")
        expect(model).to_have_value("gpt-5.4")
        model.fill("custom-solver")
        page.locator('input[value="improve"]').check()
        choose_option(page.locator("#f-method"), "sica_ci")
        editor = page.locator("#f-improver-model")
        expect(editor).to_have_value("editor-only")
        editor.fill("invalid model")
        expect(page.locator("#go")).to_be_disabled()
        expect(editor).to_have_attribute("aria-invalid", "true")
        editor.fill("custom-editor")
        choose_option(page.locator("#f-improver"), "codex")
        expect(editor).to_have_value("")
        expect(model).to_have_value("custom-solver")
        editor.click()
        expect(page.locator("#f-improver-model-options")).to_have_count(0)
        expect(editor).to_have_attribute("placeholder", "使用 Codex CLI 默认模型")
        for bad in ('"sample-id"', "sample model", "--model=sample", "https://example.invalid"):
            editor.fill(bad)
            expect(editor).to_have_attribute("aria-invalid", "true")
            expect(page.locator("#f-improver-model-error")).to_contain_text("模型 ID")
            expect(page.locator("#go")).to_be_disabled()
        with page.expect_request(lambda request: request.url.endswith("/api/launch/preview")
                                 and request.post_data_json.get("improver_model") == "vendor/Model-X:v1") as preview:
            editor.fill("  vendor/Model-X:v1  ")
        assert preview.value.post_data_json["task_model"] == "custom-solver"
        expect(page.locator("#go")).to_be_enabled()
        with page.expect_request(lambda request: request.url.endswith("/api/launch/preview")
                                 and request.post_data_json.get("improver") == "codex"
                                 and request.post_data_json.get("improver_model") == ""):
            editor.clear()
        expect(editor).to_have_value("")
        expect(editor).to_have_attribute("placeholder", "使用 Codex CLI 默认模型")
        editor.fill("custom-codex")
        choose_option(page.locator("#f-improver"), "dsh")
        expect(editor).to_have_value("editor-only")
        assert all("task_api_key" not in item for item in previews)
        page.locator('input[value="evaluate"]').check()
        expect(harness).to_have_attribute("value", "codex")
        expect(model).to_have_value("custom-solver")
        expect(page.locator("#f-dataset")).to_have_attribute("value", "fixture")
        choose_option(harness, "loop")
        expect(model).to_have_value("mock")
        expect(endpoint).to_have_count(0)
        scope = page.locator("#scope")
        solver = scope.locator("dl > div").filter(has=page.get_by_text("求解模型", exact=True)).locator("dd")
        expect(solver).to_have_text("mock")
        source = page.locator("#f-task-backend")
        choose_option(source, "openai")
        expect(scope.get_by_text("模型 API", exact=True)).to_be_visible()
        expect(solver).to_have_text("deepseek-test")
        model.clear()
        expect(solver).to_have_text("未设置")
        choose_option(source, "url")
        expect(scope.get_by_text("已有服务 URL", exact=True)).to_be_visible()
        expect(solver).to_have_text("未设置")
        model.fill("local/Model-X:v1")
        expect(solver).to_have_text("local/Model-X:v1")
        browser.close()


def test_editor_and_solver_discover_select_and_submit_separate_models():
    catalogue = {
        "datasets": [{"name": "demo"}], "harnesses": ["loop"], "methods": [{"name": "sica_ci"}],
        "improvers": [{"name": "dsh", "kind": "cli", "model": "cli-default", "models": ["cli-default"]},
                      {"name": "codex", "kind": "cli", "models": ["from-cache"]}],
        "defaults": {"dataset": "demo"},
    }
    previews, reads, submissions = [], [], []
    checks = []
    local = {"state": "idle", "active_runs": 0}

    def serve(route):
        request = route.request
        path = urlsplit(request.url).path
        if path == "/api/launch/form":
            return route.fulfill(json=catalogue)
        if path.startswith("/api/launch/editor-defaults/"):
            editor = path.rsplit("/", 1)[-1]
            checks.append(editor)
            if editor == "dsh" and checks.count(editor) == 1:
                return route.fulfill(json={"ok": False, "error": "editor-key-missing"})
            return route.fulfill(json={"ok": True})
        if path == "/api/launch/preview":
            previews.append(request.post_data_json)
            return route.fulfill(json={"argv": [], "preflight": {"ok": True}})
        if path == "/api/model-service/discover":
            payload = request.post_data_json
            reads.append(payload)
            if "unlisted" in payload["url"]:
                return route.fulfill(json={"error": "unavailable"}, status=409)
            names = ["solver-one"] if "solver" in payload["url"] else ["model-A", "model-B"]
            return route.fulfill(json={"models": names})
        if path == "/api/editor-model-service":
            return route.fulfill(json={"available": True, "installed": True, "root": "/fixture",
                "device": "1", "memory": 0.4, "directories": ["tiny"], "service": local})
        if path == "/api/editor-model-service/start":
            assert request.post_data_json == {"directory": "tiny"}
            local.update(state="ready", model="tiny", directory="tiny", id="local-id", url="http://localhost:8001/v1")
            return route.fulfill(json=local)
        if path == "/api/editor-model-service/status":
            return route.fulfill(json=local)
        if path == "/api/runs" and request.method == "POST":
            submissions.append(request.post_data_json)
            return route.fulfill(json={"run_id": "console-fixture", "argv": [], "log": ""})
        if path.startswith("/api/"):
            return route.fulfill(json={})
        file = static_path(path, root=STATIC)
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(locale="zh-CN", viewport={"width": 1380, "height": 980})
        page.route("**/*", serve)
        page.goto("http://console.test/launch.html")
        field = page.locator
        expect = playwright.expect
        choose_option(field("#f-task-backend"), "url")
        field("#f-task-base-url").fill("http://solver.test")
        field("#f-task-api-key").fill("solver-secret")
        expect(field("#f-task-model")).to_have_value("solver-one")
        page.locator('input[value="improve"]').check()
        choose_option(field("#f-method"), "sica_ci")
        source = field("#f-meta-source")
        model = field("#f-improver-model")
        expect(source).to_have_attribute("value", "cli")
        expect(source).to_contain_text("使用默认配置")
        note = page.get_by_text("沿用所选改进 Harness 的模型服务和登录凭据。", exact=True)
        expect(note).to_be_visible()
        status = field("#editor-default-status")
        expect(status).to_contain_text("未检测到 DSH 凭据")
        page.get_by_role("button", name="重新检测").click()
        expect(status).to_contain_text("已检测到 DSH 默认配置，尚未验证连接")
        expect(model).to_have_value("cli-default")
        choose_option(field("#f-improver"), "codex")
        expect(status).to_contain_text("已检测到 Codex 默认配置")
        assert checks == ["dsh", "dsh", "codex"]
        model.click()
        field("#f-improver-model-options [role=option]").click()
        expect(model).to_have_value("from-cache")
        assert all("solver" in r["url"] for r in reads)
        choose_option(source, "url")
        expect(note).to_have_count(0)
        expect(status).to_have_count(0)
        choose_option(source, "cli")
        expect(status).to_contain_text("已检测到 Codex 默认配置")
        assert checks[-2:] == ["codex", "codex"]
        choose_option(source, "url")
        field("#f-meta-base-url").fill("http://unlisted.test/v1")
        expect(page.get_by_text("未读到模型", exact=False)).to_be_visible()
        model.fill("manual")
        choose_option(source, "vllm")
        field("#f-editor-local-directory").click()
        field("#f-editor-local-directory-options [role=option]").click()
        with page.expect_request(lambda r: r.url.endswith("/api/launch/preview")
                                 and r.post_data_json.get("meta_service_id") == "local-id") as preview:
            field("#start-editor-model-service").click()
        assert preview.value.post_data_json["improver_model"] == "tiny"
        assert not submissions
        choose_option(source, "api")
        field("#f-meta-base-url").fill("https://editor.test/v1")
        field("#f-meta-api-key").fill("old-key")
        field("#f-meta-base-url").fill("https://editor.test/v2")
        expect(field("#f-meta-api-key")).to_have_value("")
        field("#f-meta-api-key").fill("editor-secret")
        model.click()
        field("#f-improver-model-options [role=option]").filter(has_text="model-B").click()
        expect(model).to_have_value("model-B")
        assert reads[-1] == {"source": "api", "url": "https://editor.test/v2", "key": "editor-secret"}
        expect(field("#f-task-model")).to_have_value("solver-one")
        field("#go").click()
        with page.expect_request(lambda r: r.url.endswith("/api/runs") and r.method == "POST") as sent:
            field("#launch-confirm").click()
        body = sent.value.post_data_json
        assert body["meta_api_key"] == "editor-secret" and body["task_api_key"] == "solver-secret"
        assert body["meta_source"] == "api" and body["improver_model"] == "model-B"
        assert "meta_service_id" not in body
        assert not any("meta_api_key" in r or "task_api_key" in r for r in previews)
        assert "editor-secret" not in repr(previews)
        browser.close()
