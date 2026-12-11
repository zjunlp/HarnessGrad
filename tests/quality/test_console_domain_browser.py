"""Desktop browser coverage of Console domain forms with intercepted requests."""
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

from console.uat.dropdowns import choose_option
from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"
HOST = "http://console.test"
RUN_ID = "a" * 32
BASE_HARNESSES = ["loop", "codex", "miniswe", "opencode"]
CODEX_INSTALLATION = {"version": "0.175.0", "adapter_version": "0.7.0", "verified": True}
CODEX_SHA = "f" * 64
DOMAIN_PREFLIGHT = {"ok": True, "installation": CODEX_INSTALLATION | {"sha256": CODEX_SHA}}


def pi_run(**fields):
    return {"id": RUN_ID, "runner": "pi", "insights": {"drafts": {}, "active_jobs": []}, **fields}


def run_catalogue_row(record):
    return {key: value for key, value in record.items() if key != "insights"}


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


def serve(page, api, *, web_search=None, plugin_availability=None, delayed_goal_editor=None, versions=None):
    def handle(route):
        address = urlparse(route.request.url)
        if address.netloc != "console.test":
            return route.abort()
        path = address.path
        if path == "/api/domain/base-harnesses" and route.request.method == "GET":
            return route.fulfill(json={"harnesses": BASE_HARNESSES, "installations": {"codex": {
                "default_mode": "fixed", "modes": {"fixed": [CODEX_INSTALLATION] if versions is None else versions},
            }}})
        if path == "/api/domain/plugin-availability" and route.request.method == "GET":
            if callable(plugin_availability):
                return plugin_availability(route, parse_qs(address.query))
            return route.fulfill(json=plugin_availability or {"available": 0, "official_available": 0, "reasons": {}})
        if path.startswith("/api/domain"):
            return api(route, path)
        if path == "/api/settings" and web_search is not None:
            return route.fulfill(json={"domain_models": {"web_search": web_search}})
        if path.startswith("/api/"):
            return route.fulfill(json={})
        asset = static_path(path, root=STATIC)
        if asset is None:
            return route.fulfill(status=404)
        if delayed_goal_editor is not None and asset.name.startswith("GoalMarkdownEditor-") and asset.suffix == ".js":
            delayed_goal_editor.append((route, asset))
            return
        mime = {".html": "text/html", ".css": "text/css", ".js": "text/javascript"}
        route.fulfill(content_type=mime.get(asset.suffix, "text/plain"), body=asset.read_bytes())

    page.route("**/*", handle)
    page.goto(HOST + "/domain.html", wait_until="domcontentloaded" if delayed_goal_editor is not None else "load")


def assert_centered_composer(page):
    main = page.locator("#console-main")
    header = main.locator(".page-head").bounding_box()
    composer = main.locator("#domain-create")
    playwright.expect(composer).to_be_in_viewport(ratio=1)
    viewport = main.bounding_box()
    form = composer.bounding_box()
    region_center = (header["y"] + header["height"] + viewport["y"] + viewport["height"]) / 2
    assert form["y"] + form["height"] / 2 == pytest.approx(region_center, abs=24)


def test_domain_form_layout_and_navigation_guard(workspace):
    page, language = workspace
    serve(page, lambda route, _: route.fulfill(json={}), web_search=False,
          plugin_availability={"available": 202, "official_available": 0, "reasons": {"network": 16}})
    goal = page.locator("#domain-goal")
    harness = page.locator("#domain-harness")
    advanced = page.locator("#domain-advanced-button")
    dialog = page.locator("#domain-advanced")
    start = page.locator("#domain-start")
    reference_text = page.locator("#domain-source-text")
    summaries = page.locator("#domain-create-form > .card ul")

    playwright.expect(harness).to_be_visible()
    playwright.expect(harness).to_contain_text("Codex 0.175.0")
    playwright.expect(harness).to_have_attribute("data-value", "codex")
    playwright.expect(page.locator("#domain-create-form").get_by_role("combobox")).to_have_count(0)
    playwright.expect(page.get_by_text("Base Harness", exact=True)).to_be_hidden()
    playwright.expect(goal).to_have_attribute("role", "textbox")
    playwright.expect(goal).to_have_attribute("contenteditable", "true")
    playwright.expect(goal).to_have_attribute("aria-multiline", "true")
    playwright.expect(goal).to_have_attribute("aria-required", "true")
    playwright.expect(start).to_be_disabled()
    playwright.expect(dialog).to_be_hidden()
    playwright.expect(reference_text).to_be_hidden()
    playwright.expect(page.locator("#domain-plugin-availability")).to_be_hidden()
    playwright.expect(page.locator("#domain-preview-web-search")).to_be_hidden()
    playwright.expect(summaries).to_have_count(0)
    assert_centered_composer(page)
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
    playwright.expect(dialog).to_have_accessible_name("Advanced settings" if language == "en" else "进阶设置")
    playwright.expect(dialog.get_by_role("button", name="Done" if language == "en" else "完成", exact=True)).to_be_visible()
    playwright.expect(reference_text).to_be_visible()
    playwright.expect(dialog.locator("#domain-request-timeout")).to_have_value("600")
    assert dialog.evaluate("element => element.matches(':modal') && !element.querySelector('details')")
    playwright.expect(dialog).to_have_css("transform", "none")
    dialog_box = dialog.bounding_box()
    assert dialog_box["x"] + dialog_box["width"] / 2 == pytest.approx(page.viewport_size["width"] / 2, abs=1)
    assert dialog_box["y"] + dialog_box["height"] / 2 == pytest.approx(page.viewport_size["height"] / 2, abs=1)
    assert harness.bounding_box() == pytest.approx(picker_box, abs=1)
    assert start.bounding_box() == pytest.approx(start_box, abs=1)
    playwright.expect(page.locator("#domain-create-form button[type=submit]")).to_have_count(1)
    playwright.expect(start.locator("svg")).to_be_visible()
    playwright.expect(page.get_by_role("button", name="Initialize only" if language == "en" else "仅初始化")).to_have_count(0)
    plugins = page.locator("#domain-plugin-availability")
    plugin_label = plugins.get_by_text("Available plugins" if language == "en" else "可用插件", exact=True)
    plugin_count = plugins.get_by_text("202", exact=True)
    playwright.expect(plugin_count).to_be_visible()
    label_box, count_box = plugin_label.bounding_box(), plugin_count.bounding_box()
    assert 0 <= count_box["x"] - label_box["x"] - label_box["width"] <= 16
    playwright.expect(plugins).to_contain_text(
        "16 require internet access while answering" if language == "en" else "16 个要求答题时联网"
    )
    playwright.expect(page.locator("#domain-preview-web-search")).to_contain_text(
        "Not configured on the server" if language == "en" else "服务端未配置"
    )
    playwright.expect(page.locator("#domain-capabilities")).to_be_in_viewport(ratio=1)
    network = page.locator("#domain-network")
    playwright.expect(network).to_be_disabled()
    playwright.expect(network).to_have_attribute("aria-describedby", "domain-network-hint")
    page.locator("#domain-external").check()
    playwright.expect(network).to_be_enabled()
    page.locator("#domain-external").uncheck()
    playwright.expect(network).to_be_disabled()
    page.keyboard.press("Escape")
    playwright.expect(reference_text).to_be_hidden()
    playwright.expect(advanced).to_be_focused()
    assert harness.bounding_box() == pytest.approx(picker_box, abs=1)
    assert start.bounding_box() == pytest.approx(start_box, abs=1)

    goal.fill("Keep this form draft")
    advanced.click()
    reference_text.fill("Keep this reference")
    page.keyboard.press("Escape")
    playwright.expect(summaries.get_by_role("listitem")).to_have_text(
        "1 references" if language == "en" else "1 份参考资料"
    )

    target_language = "zh" if language == "en" else "en"
    page.locator("#shell-open-settings").click()
    choose_option(page.locator("#sh-language"), target_language)
    playwright.expect(page.locator("html")).to_have_attribute("lang", "zh-CN" if target_language == "zh" else "en")
    playwright.expect(page.locator("#sh-set")).to_be_visible()
    playwright.expect(goal).to_have_text("Keep this form draft")
    playwright.expect(harness).to_have_attribute("data-value", "codex")
    page.keyboard.press("Escape")
    advanced.click()
    playwright.expect(reference_text).to_have_value("Keep this reference")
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
    playwright.expect(goal).to_have_text("Keep this form draft")
    advanced.click()
    playwright.expect(reference_text).to_have_value("Keep this reference")
    page.keyboard.press("Escape")

    runs_link.click()
    leave.click()
    playwright.expect(page).to_have_url(HOST + "/#/runs")
    page.evaluate("history.back()")
    playwright.expect(goal.locator(".cm-placeholder")).to_be_visible()
    advanced.click()
    playwright.expect(reference_text).to_have_value("")
    page.keyboard.press("Escape")
    goal.fill("Do not discard when cancelling browser Forward")
    page.wait_for_function("() => !window.dispatchEvent(new Event('beforeunload', {cancelable: true}))")
    history_length = page.evaluate("history.length")
    page.evaluate("history.forward()")
    playwright.expect(stay).to_be_focused()
    assert page.url == HOST + "/domain.html"
    page.keyboard.press("Escape")
    playwright.expect(leave_dialog).to_be_hidden()
    playwright.expect(goal).to_have_text("Do not discard when cancelling browser Forward")
    page.evaluate("history.forward()")
    leave.click()
    playwright.expect(page).to_have_url(HOST + "/#/runs")
    assert page.evaluate("history.length") == history_length


def test_advanced_dialog_keeps_keyboard_focus_and_submit_reachable(workspace):
    page, language = workspace
    page.set_viewport_size({**page.viewport_size, "height": 720})
    page.emulate_media(reduced_motion="reduce")
    posts = []

    def respond(route, path):
        if route.request.method == "POST":
            posts.append(path)
        return route.fulfill(json={})

    serve(page, respond)
    expect = playwright.expect
    goal = page.locator("#domain-goal")
    advanced = page.locator("#domain-advanced-button")
    dialog = page.locator("#domain-advanced")
    close = dialog.get_by_role("button", name="Close advanced settings" if language == "en" else "关闭进阶设置")
    done = dialog.get_by_role("button", name="Done" if language == "en" else "完成", exact=True)
    submit = page.locator("#domain-start")
    main = page.locator("#console-main")

    assert_centered_composer(page)
    goal.fill("Review the submitted workflow")
    expect(submit).to_be_enabled()
    advanced.press("Enter")
    expect(close).to_be_in_viewport(ratio=1)
    expect(done).to_be_in_viewport(ratio=1)
    assert dialog.evaluate("element => element.contains(document.activeElement)")
    reference = dialog.locator("#domain-source-text")
    reference.fill("Preserve this reference")
    alpha = dialog.locator("#domain-alpha")
    alpha.fill("0.1")
    summaries = page.locator("#domain-create-form > .card ul")
    expect(summaries).to_contain_text("+1 adjusted" if language == "en" else "+1 项参数已调整")
    reset = dialog.get_by_role("button", name="Restore all advanced settings"
                               if language == "en" else "恢复所有进阶设置的默认值")
    reset.click()
    expect(alpha).to_have_value("0.05")
    expect(reference).to_be_empty()
    expect(reset).to_have_count(0)
    expect(goal).to_have_text("Review the submitted workflow")
    expect(dialog.locator("#domain-train, #domain-validation, #domain-pool")).to_have_count(0)
    for field in ("rules", "sources"):
        width = dialog.locator(f"#domain-{field}").bounding_box()["width"]
        assert width == pytest.approx(reference.bounding_box()["width"], abs=1)
    alpha.fill("0.6")
    done.click()
    expect(dialog).to_be_visible()
    expect(alpha).to_be_focused()
    expect(alpha).to_have_attribute("aria-invalid", "true")
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(advanced).to_be_focused()
    expect(page.locator("#domain-advanced-error")).to_be_visible()
    assert posts == []
    advanced.press("Enter")
    expect(alpha).to_have_value("0.6")
    alpha.fill("0.05")
    reference.fill("Preserve this reference")
    page.locator("#domain-base-dir").focus()
    expect(page.locator("#domain-base-dir")).to_be_in_viewport(ratio=1)
    assert dialog.locator("#domain-advanced-fields").evaluate("element => element.scrollTop > 0")
    assert main.evaluate("element => element.scrollTop === 0")
    expect(done).to_be_in_viewport(ratio=1)
    done.click()
    expect(dialog).to_be_hidden()
    expect(advanced).to_be_focused()
    expect(page.locator("#domain-advanced-error")).to_be_hidden()
    assert posts == []
    advanced.press("Enter")
    expect(reference).to_have_value("Preserve this reference")
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(advanced).to_be_focused()
    expect(submit).to_be_in_viewport(ratio=1)
    assert_centered_composer(page)


def test_domain_goal_styles_markdown_and_submits_the_edited_source(workspace):
    page, language = workspace
    posts = []
    record = pi_run(stage="build", active=False)

    def api(route, path):
        if route.request.method == "POST":
            posts.append((path, route.request.post_data_json))
            return route.fulfill(json=DOMAIN_PREFLIGHT if path == "/api/domain/preview" else record)
        if path.endswith("/records"):
            return route.fulfill(json={"rows": [], "next_page": None})
        return route.fulfill(json={"runs": []} if path == "/api/domain" else record)

    delayed = []
    with page.expect_request("**/dist/assets/GoalMarkdownEditor-*.js"):
        serve(page, api, delayed_goal_editor=delayed)
    goal = page.locator("#domain-goal")
    expect = playwright.expect
    goal.focus()
    page.keyboard.insert_text("Plain text draft")
    expect(goal).to_have_value("Plain text draft")
    goal.press("Home")
    goal.press("ArrowRight")
    [(route, asset)] = delayed
    route.fulfill(content_type="text/javascript", body=asset.read_bytes())

    expect(goal).to_have_attribute("contenteditable", "true")
    expect(goal).to_be_focused()
    expect(goal).to_have_text("Plain text draft")
    page.keyboard.insert_text("+")
    expect(goal).to_have_text("P+lain text draft")

    markdown = "# Ocean timing\n\n- Compare **readings**\n- Record units\n\n```python\nlevel = 2\n```\n"
    goal.press("Control+a")
    goal.evaluate("""(editor, text) => {
        const clipboard = new DataTransfer();
        clipboard.setData('text/plain', text);
        editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }));
    }""", markdown)
    heading = goal.locator(".markdown-heading").filter(has_text="Ocean timing").first
    expect(heading).to_be_visible()
    assert heading.evaluate("node => parseFloat(getComputedStyle(node).fontSize)") > goal.evaluate(
        "node => parseFloat(getComputedStyle(node).fontSize)"
    )
    expect(goal.locator(".markdown-list-mark")).to_have_count(2)
    strong = goal.locator(".markdown-strong").filter(has_text="readings")
    expect(strong).to_be_visible()
    assert strong.evaluate("node => Number(getComputedStyle(node).fontWeight)") > goal.evaluate(
        "node => Number(getComputedStyle(node).fontWeight)"
    )
    expect(goal.locator(".markdown-code-block").filter(has_text="level = 2").first).to_be_visible()
    expect(goal.get_by_text("P+lain text draft", exact=True)).to_have_count(0)

    goal.press("Control+Home")
    goal.press("End")
    page.keyboard.insert_text(" checks")
    expect(heading).to_contain_text("Ocean timing checks")
    goal.press("Control+Enter" if language == "en" else "Meta+Enter")
    expect(page).to_have_url(f"{HOST}/domain.html?run={RUN_ID}")
    expect(page.locator("#domain-run-work-area")).to_be_visible()
    assert [path for path, _ in posts] == ["/api/domain/preview", "/api/domain"]
    assert posts[0][1]["harness_version"] == CODEX_INSTALLATION["version"]
    assert posts[1][1] == posts[0][1] | {"installation_sha256": CODEX_SHA}
    assert posts[1][1]["config"]["goal"] == markdown.replace("# Ocean timing", "# Ocean timing checks", 1)


def test_domain_version_drives_plugin_availability_preflight_and_launch(workspace):
    page, language = workspace
    selected = {"version": "0.174.0", "adapter_version": "0.6.0", "verified": True}
    versions = [CODEX_INSTALLATION | {"version": "0.176.0", "verified": False}, CODEX_INSTALLATION, selected]
    record = pi_run(stage="build", active=False)
    posts = []
    plugin_versions = []

    def api(route, path):
        if route.request.method == "POST":
            posts.append((path, route.request.post_data_json))
            if path == "/api/domain/preview":
                result = DOMAIN_PREFLIGHT if len(posts) == 1 else {
                    "ok": True, "installation": selected | {"sha256": CODEX_SHA},
                }
                return route.fulfill(json=result)
        if path.endswith("/records"):
            return route.fulfill(json={"rows": [], "next_page": None})
        return route.fulfill(json={"runs": []} if path == "/api/domain" and route.request.method == "GET" else record)

    def plugins(route, query):
        plugin_versions.extend(query["version"])
        return route.fulfill(json={"available": 1, "official_available": 1, "reasons": {}})

    serve(page, api, plugin_availability=plugins, versions=versions)
    expect = playwright.expect
    picker = page.get_by_role("combobox", name="Codex version" if language == "en" else "Codex 版本")
    expect(picker).to_have_attribute("value", "0.175.0")
    expect(picker).not_to_contain_text("0.7.0")
    picker.click()
    option = page.get_by_role("option").filter(has_text="Codex 0.174.0")
    expect(option).to_contain_text("Adapter 0.6.0" if language == "en" else "适配器 0.6.0")
    choose_option(picker, "0.174.0")
    expect(picker).to_have_attribute("value", "0.174.0")
    with page.expect_request(lambda req: "/plugin-availability?" in req.url and "version=0.174.0" in req.url):
        page.locator("#domain-advanced-button").click()
    expect(page.locator("#domain-plugin-availability")).to_contain_text("1")
    assert plugin_versions == ["0.174.0"]
    page.keyboard.press("Escape")
    page.locator("#domain-goal").fill("Normalize measured tides to meters.")
    start = page.locator("#domain-start")
    start.click()
    expect(page.locator("#domain-preview-message")).to_be_visible()
    assert [path for path, _ in posts] == ["/api/domain/preview"]
    start.click()
    expect(page).to_have_url(f"{HOST}/domain.html?run={RUN_ID}")
    expect(page.locator("#domain-run-work-area")).to_be_visible()
    assert [path for path, _ in posts] == ["/api/domain/preview", "/api/domain/preview", "/api/domain"]
    assert posts[0][1] == posts[1][1]
    assert posts[1][1]["harness_version"] == "0.174.0"
    assert posts[2][1] == posts[1][1] | {"installation_sha256": CODEX_SHA}


@pytest.mark.parametrize("available", [False, True], ids=["no-installations", "explicit-unverified"])
def test_domain_requires_an_installed_version_before_launch(workspace, available):
    page, language = workspace
    versions = [CODEX_INSTALLATION | {"verified": False}] if available else []
    serve(page, lambda route, _: route.fulfill(json={}), versions=versions)
    page.locator("#domain-goal").fill("Normalize measured tides to meters.")
    start = page.locator("#domain-start")
    expect = playwright.expect
    expect(start).to_be_disabled()
    if available:
        picker = page.locator("#domain-harness")
        expect(picker).to_have_attribute("value", "")
        choose_option(picker, CODEX_INSTALLATION["version"])
        expect(start).to_be_enabled()
    else:
        expect(page.locator("#domain-create")).to_contain_text(
            "Install Codex on the Console server" if language == "en" else "请先在 Console 服务端安装 Codex"
        )


def test_domain_shows_live_codex_preflight_and_can_cancel_it(workspace):
    page, language = workspace
    en = language == "en"
    detail_path = f"/api/domain/{RUN_ID}"
    record = {
        **pi_run(),
        "stage": "preflight", "active": True,
        "base_harness_name": "codex", "base_harness_cli_version": "0.175.0",
        "job": {"operation": "preflight", "started_at": 1700000000},
        "command": {"action": "run", "status": "running", "can_pause": True},
    }
    posts = []

    def respond(route, path):
        if route.request.method == "POST":
            posts.append(path)
            if path == "/api/domain/preview":
                return route.fulfill(json=DOMAIN_PREFLIGHT)
            if path == detail_path + "/pause":
                record.update(stage="preflight_cancelled", active=False, job=None,
                              command={"action": "run", "status": "paused"})
            return route.fulfill(status=202, json=record)
        if path == detail_path + "/records":
            return route.fulfill(json={"rows": [], "next_page": None})
        return route.fulfill(json=record if path in {detail_path, detail_path + "/summary"} else {"runs": []})

    serve(page, respond)
    page.locator("#domain-goal").fill("Normalize measured tides to meters.")
    page.locator("#domain-start").click()
    expect = playwright.expect
    expect(page).to_have_url(f"{HOST}/domain.html?run={RUN_ID}")
    expect(page.locator("#domain-stage-name")).to_have_text(
        "Checking the answer model in Codex" if en else "正在用 Codex 检查答题模型"
    )
    expect(page.locator("#domain-job-elapsed")).to_be_visible()
    expect(page.locator("#domain-base-harness")).to_contain_text("Codex 0.175.0")
    expect(page.locator("#domain-work-sections button")).to_have_count(6)
    page.get_by_role("button", name="Cancel answer model check" if en else "取消答题模型预检").click()
    expect(page.locator("#domain-stage-name")).to_have_text("Answer model check cancelled" if en else "已取消答题模型预检")
    expect(page.locator("#domain-resume")).to_be_hidden()
    assert posts == ["/api/domain/preview", "/api/domain", detail_path + "/pause"]


def test_domain_reports_cause_when_codex_answer_model_check_fails(workspace):
    page, language = workspace
    posts = []

    def api(route, path):
        if route.request.method != "POST":
            return route.fulfill(json={"runs": []})
        posts.append(path)
        if posts == ["/api/domain/preview", "/api/domain/preview"]:
            return route.fulfill(json=DOMAIN_PREFLIGHT)
        probe = {"ok": False, "protocol": "responses", "code": "timeout"} if path == "/api/domain" else {
            "ok": False, "protocol": "responses", "code": "model_unavailable", "status": 404,
            "detail": "PRIVATE_DO_NOT_RENDER",
        }
        return route.fulfill(status=400, json={
            "error": "domain-actor-model-probe-failed", "field": "operator", "actor_profile_editable": True,
            "actor_probe": probe,
        })

    serve(page, api)
    page.locator("#domain-goal").fill("Evaluate this Harness against representative file tasks.")
    start = page.locator("#domain-start")
    error = page.locator("#domain-preview-message")
    start.click()
    en = language == "en"
    expect = playwright.expect
    expect(error).to_contain_text("The answer model failed the Codex runtime check" if en else "答题模型未通过 Codex 运行检查")
    expect(error).to_contain_text("Responses API")
    expect(error).to_contain_text("HTTP 404")
    expect(error).to_contain_text("Settings → Models" if en else "设置 → 模型")
    expect(page.locator("body")).not_to_contain_text("PRIVATE_DO_NOT_RENDER")
    assert posts == ["/api/domain/preview"]

    entry = page.locator("#domain-preview-error").get_by_role(
        "button", name="Open model settings" if en else "打开模型设置",
    )
    entry.click()
    settings = page.locator("#sh-set")
    expect(settings).to_be_visible()
    expect(settings.locator('[data-section="models"]')).to_have_attribute("aria-current", "page")
    expect(settings.get_by_role("button", name="Customize Harness" if en else "定制 Harness", exact=True)).to_have_attribute("aria-pressed", "true")
    expect(settings.locator('[data-edit="domain_actor"]')).to_be_focused()
    page.keyboard.press("Escape")
    expect(settings).to_be_hidden()
    expect(entry).to_be_focused()

    start.click()
    expect(error).to_contain_text("The model test timed out." if en else "模型测试超时。")
    expect(start).to_be_enabled()
    assert posts == ["/api/domain/preview", "/api/domain/preview", "/api/domain"]


def test_domain_launch_checks_current_payload_and_shows_safe_failure(workspace):
    page, language = workspace
    observed = []
    goal_text = "Private goal\nCase: compare two readings after converting them to the same unit."
    record = {
        **pi_run(),
        "title": "Integration review", "stage": "incomplete",
        "issue": "PRIVATE_DO_NOT_RENDER",
        "created_at": 1700000000, "updated_at": 1700003600, "active": False,
        "validation": {"score": 0.75}, "data_counts": {"train": 3, "validation": 2},
    }

    def api(route, path):
        method = route.request.method
        if method == "POST":
            body = route.request.post_data_json
            observed.append((path, body))
            if path == "/api/domain/preview":
                previews = sum(request_path == "/api/domain/preview" for request_path, _ in observed)
                if previews == 1:
                    return route.fulfill(status=400, json={
                        "error": "domain-harness-unprepared", "field": "config.harness",
                        "detail": "PRIVATE_DO_NOT_RENDER",
                    })
                if previews == 2:
                    return route.fulfill(status=404, content_type="text/plain", body="not found")
                if previews == 3:
                    return  # Leave this preview in flight until the form changes.
                return route.fulfill(json=DOMAIN_PREFLIGHT | {"web_search": True})
            return route.fulfill(json=record)
        if path.endswith("/records"):
            return route.fulfill(json={"rows": [], "next_page": None})
        return route.fulfill(json={"runs": [run_catalogue_row(record)]} if path == "/api/domain" else record)

    serve(page, api)
    goal = page.locator("#domain-goal")
    harness = page.locator("#domain-harness")
    advanced = page.locator("#domain-advanced-button")
    dialog = page.locator("#domain-advanced")
    start = page.locator("#domain-start")
    questions = page.locator("#domain-questions")
    fraction = page.locator("#domain-fraction")
    error = page.locator("#domain-preview-message")
    advanced.click()
    playwright.expect(questions).to_have_value("")
    playwright.expect(questions).to_have_attribute("min", "2")
    playwright.expect(fraction).to_have_value("")
    page.keyboard.press("Escape")
    goal.fill("   ")
    playwright.expect(start).to_be_disabled()
    playwright.expect(goal).not_to_have_attribute("aria-invalid", "true")
    playwright.expect(error).to_be_hidden()
    playwright.expect(questions).to_be_hidden()
    assert not observed

    goal.fill(goal_text)
    start.click()
    playwright.expect(error).to_contain_text("prepared installation" if language == "en" else "运行环境")
    assert observed[0][1]["base_harness"] == "codex"
    assert observed[0][1]["config"]["harness"] == "base_harness/codex"
    assert observed[0][1]["config"]["data"] == {}
    assert observed[0][1]["config"]["sources"] == []
    assert observed[0][1]["config"]["execution"]["request_timeout_s"] == 600
    assert observed[0][1]["config"]["task_brief_source"] is True
    assert observed[0][1]["config"]["goal"] == goal_text
    assert "description" not in observed[0][1]["config"]["protocol"]
    assert "web_research" not in observed[0][1]["config"]
    assert observed[0][1]["config"]["protocol"]["external_knowledge"] is False
    assert observed[0][1]["config"]["protocol"]["network"] == "none"
    playwright.expect(page.locator("body")).not_to_contain_text("PRIVATE_DO_NOT_RENDER")
    playwright.expect(harness).not_to_have_attribute("aria-invalid", "true")
    playwright.expect(page.locator("#domain-preview-field")).to_have_count(0)
    playwright.expect(dialog).to_be_hidden()

    start.click()
    playwright.expect(error).to_have_text("Request failed." if language == "en" else "请求失败。")
    with page.expect_request("**/api/domain/preview"):
        start.click()
    playwright.expect(start).to_be_disabled()
    playwright.expect(page.locator("#domain-create-status")).to_have_text(
        "Checking configuration…" if language == "en" else "正在检查配置…"
    )
    advanced.click()
    with page.expect_event("requestfailed", predicate=lambda req: req.url.endswith("/api/domain/preview")):
        page.locator("#domain-title").fill("Temporary run name")
    assert [path for path, _ in observed] == ["/api/domain/preview"] * 3
    assert observed[-1][1]["base_harness"] == "codex"

    page.locator("#domain-title").fill("  Integration review  ")
    page.locator("#domain-base-dir").fill("/local")
    page.locator("#domain-sources").fill("/local/assessment.md")
    page.locator("#domain-source-text").fill("Coverage includes numeric comparison.")
    questions.fill("1")
    page.keyboard.press("Escape")
    start.click()
    playwright.expect(dialog).to_be_visible()
    playwright.expect(questions).to_be_focused()
    playwright.expect(questions).to_have_attribute("aria-describedby", "domain-questions-error")
    playwright.expect(page.locator("#domain-questions-error")).to_be_visible()
    playwright.expect(error).to_be_hidden()
    assert len(observed) == 3
    questions.fill("12")
    playwright.expect(page.locator("#domain-questions-error")).to_be_hidden()
    fraction.fill("100")
    page.keyboard.press("Escape")
    start.click()
    playwright.expect(fraction).to_be_focused()
    playwright.expect(page.locator("#domain-fraction-error")).to_be_visible()
    assert len(observed) == 3
    fraction.fill("65")
    page.locator("#domain-rules").fill("Compare the readings in the same unit.")
    alpha = page.locator("#domain-alpha")
    playwright.expect(alpha).to_have_css("appearance", "textfield")
    alpha.fill("0.03125")
    alpha.press("ArrowUp")
    alpha.press("ArrowDown")
    playwright.expect(alpha).to_have_value("0.03125")
    playwright.expect(fraction).to_have_value("65")
    page.locator("#domain-external").check()
    page.locator("#domain-network").check()
    playwright.expect(page.locator("#domain-final-test-limit")).to_have_count(0)
    page.evaluate("window.domainBrowserDocument = true")
    page.keyboard.press("Escape")
    start.click()
    page.wait_for_url(f"{HOST}/domain.html?run={RUN_ID}")
    assert page.evaluate("window.domainBrowserDocument") is True
    assert [path for path, _ in observed[-2:]] == ["/api/domain/preview", "/api/domain"]
    assert observed[-1][1] == observed[-2][1] | {"installation_sha256": CODEX_SHA}
    assert observed[-1][1]["title"] == "Integration review"
    assert observed[-1][1]["base_dir"] == "/local"
    assert observed[-1][1]["mode"] == "run"
    assert observed[-1][1]["base_harness"] == "codex"
    config = observed[-1][1]["config"]
    assert config["harness"] == "base_harness/codex"
    assert config["sources"] == [
        {"id": "source-1", "path": "/local/assessment.md"},
        {"id": "reference-text", "text": "Coverage includes numeric comparison."},
    ]
    assert config["task_brief_source"] is True
    assert config["goal"] == goal_text
    assert config["protocol"]["description"] == "Compare the readings in the same unit."
    assert config["data"] == {"questions": 12, "validation_fraction": 0.65}
    assert config["execution"]["trials"] == 1
    assert config["acceptance"]["alpha"] == 0.03125
    assert "web_research" not in config
    assert config["protocol"]["external_knowledge"] is True
    assert config["protocol"]["network"] == "internet"
    playwright.expect(page.locator("#domain-overview")).to_have_text("Integration review")
    playwright.expect(page.locator("#domain-run-work-area")).to_be_visible()
    playwright.expect(page.locator("#domain-run-issue")).to_contain_text(
        "The workflow ended before meeting the completion criteria." if language == "en"
        else "定制流程结束时尚未满足完成条件。"
    )
    page.locator("#domain-run-list-button").click()
    history = page.locator("#domain-runs a[aria-current=page]")
    playwright.expect(history).to_contain_text("Integration review")
    playwright.expect(history).to_contain_text("75%")
    playwright.expect(history.locator("time")).to_have_attribute("datetime", "2023-11-14T23:13:20.000Z")
    playwright.expect(history.locator(".domain-run-stage")).to_have_attribute("data-tone", "failed")
    history.locator("time").hover()
    tip = page.get_by_role("tooltip").filter(has_text=("Updated" if language == "en" else "更新于"))
    playwright.expect(tip).to_be_visible()
    assert tip.evaluate("node => node.matches(':popover-open')")
    page.locator("#domain-overview").hover()
    playwright.expect(tip).to_be_hidden()
    playwright.expect(page.locator("body")).not_to_contain_text("Private goal")
    playwright.expect(page.locator("body")).not_to_contain_text("PRIVATE_DO_NOT_RENDER")

    page.locator("#domain-new").click()
    goal.fill("Start a new task")
    advanced.click()
    questions.fill("6")
    page.keyboard.press("Escape")
    start.click()
    page.wait_for_url(f"{HOST}/domain.html?run={RUN_ID}")
    assert [path for path, _ in observed[-2:]] == ["/api/domain/preview", "/api/domain"]
    assert observed[-1][1] == observed[-2][1] | {"installation_sha256": CODEX_SHA}
    assert observed[-1][1]["mode"] == "run"
    assert observed[-1][1]["base_harness"] == "codex"
    assert observed[-1][1]["config"]["harness"] == "base_harness/codex"
    assert observed[-1][1]["config"]["data"] == {"questions": 6}
    assert "web_research" not in observed[-1][1]["config"]


def test_domain_pending_requests_keep_controls_and_known_run_in_place(workspace):
    page, language = workspace
    routes = {}
    detail_path = f"/api/domain/{RUN_ID}"
    cold_id = "b" * 32
    record = {
        **pi_run(title="Known run", stage="edit", active=False),
        "validation": {"score": 0.8},
        "progress": {"completed_comparisons": 1, "adopted_candidates": 1},
    }

    def api(route, path):
        if path.endswith("/records"):
            query = parse_qs(urlparse(route.request.url).query)
            rows = [{"id": "compare-1", "title": "Candidate 1 adopted", "status": "adopted"}]
            return route.fulfill(json={"rows": rows if query["section"] == ["evaluation"] else [], "next_page": None})
        routes[(route.request.method, path)] = route

    serve(page, api)
    goal = page.locator("#domain-goal")
    start = page.locator("#domain-start")
    playwright.expect(goal).to_have_attribute("contenteditable", "true")
    goal.fill("Temporary draft")
    box = start.bounding_box()
    with page.expect_request("**/api/domain/preview"):
        start.click()
    playwright.expect(page.locator("#domain-create-status")).to_have_text(
        "Checking configuration…" if language == "en" else "正在检查配置…"
    )
    assert start.bounding_box() == box
    with page.expect_request(lambda req: req.method == "POST" and req.url.endswith("/api/domain")):
        routes[("POST", "/api/domain/preview")].fulfill(json=DOMAIN_PREFLIGHT)
    playwright.expect(page.locator("#domain-create-status")).to_have_text(
        "Submitting…" if language == "en" else "正在提交…"
    )
    assert start.bounding_box() == box
    routes[("POST", "/api/domain")].fulfill(status=503, json={"error": "domain-create-failed"})
    playwright.expect(page.locator("#domain-preview-message")).to_be_visible()
    goal.fill("")

    disclosure = page.locator("#domain-run-list-button")
    rows = page.locator("#domain-runs")
    with page.expect_request("**/api/domain"):
        disclosure.click()
    playwright.expect(page.locator("#domain-list-status")).to_be_visible()
    routes[("GET", "/api/domain")].fulfill(json={"runs": [run_catalogue_row(record)]})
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
    playwright.expect(page.locator("#domain-detail-loading")).to_be_visible()
    playwright.expect(page.locator("#domain-resume")).to_be_hidden()
    routes[("GET", "/api/domain")].fulfill(json={"runs": [run_catalogue_row(record)]})
    routes[("GET", detail_path)].fulfill(json={**record, "title": "Refreshed run"})
    playwright.expect(page.locator("#domain-overview")).to_have_text("Refreshed run")
    playwright.expect(page.locator("#domain-resume")).to_be_enabled()

    page.locator("#domain-work-evaluation").click()
    comparison = page.locator("#domain-evaluation-card .run-record")
    playwright.expect(comparison).to_contain_text("Candidate 1 adopted")
    comparison_box = comparison.bounding_box()
    with page.expect_request("**" + detail_path + "/resume"):
        page.locator("#domain-resume").click()
    playwright.expect(page.locator("#domain-action-status")).to_be_visible()
    assert comparison.bounding_box() == comparison_box
    routes[("POST", detail_path + "/resume")].fulfill(json={**record, "title": "Refreshed run"})
    playwright.expect(page.locator("#domain-action-status")).to_be_hidden()

    cold_path = f"/api/domain/{cold_id}"
    with page.expect_request("**" + cold_path):
        page.goto(HOST + f"/domain.html?run={cold_id}")
    playwright.expect(page.locator("#domain-detail")).to_have_attribute("aria-busy", "true")
    playwright.expect(page.locator("#domain-run-id")).to_contain_text(cold_id[:10])
    assert cold_id not in page.locator("#domain-run-id").inner_text()
    playwright.expect(page.locator("#domain-run-work-area")).to_have_count(0)
    routes[("GET", cold_path)].fulfill(json=pi_run(
        id=cold_id, stage="plan", data_counts={"train": 0, "validation": 0},
    ))
    playwright.expect(page.locator("#domain-stage-status")).to_have_text(
        "Planning the next action" if language == "en" else "计划下一步"
    )
    playwright.expect(page.locator("#domain-work-activity")).to_have_attribute("aria-pressed", "true")
    metrics = page.get_by_role("group", name="Run results so far" if language == "en" else "当前运行成果")
    playwright.expect(metrics).to_contain_text("None published yet" if language == "en" else "尚未发布")

    with page.expect_request("**" + cold_path):
        page.locator("#domain-refresh").click()
    routes[("GET", cold_path)].fulfill(json=pi_run(
        id=cold_id, stage="frozen", validation={"score": 0.8},
        data_counts={"train": 9, "validation": 5},
    ))
    playwright.expect(page.locator("#domain-stage-status")).to_have_text(
        "Harness frozen" if language == "en" else "Harness 已冻结"
    )
    playwright.expect(metrics).to_contain_text("80%")
    playwright.expect(metrics).to_contain_text("Published questions" if language == "en" else "已发布题目")
    playwright.expect(metrics).to_contain_text("Training 9" if language == "en" else "训练 9")
    playwright.expect(metrics).to_contain_text("Validation 5" if language == "en" else "验证 5")
    playwright.expect(page.locator("#domain-actions")).to_be_hidden()


def test_domain_history_loads_each_pi_runs_original_input_on_demand(workspace):
    page, language = workspace
    older = "b" * 32
    records = [
        pi_run(title="Recent run", stage="incomplete", active=False),
        pi_run(id=older, title="Earlier run", stage="frozen", active=False),
    ]
    prompts = {
        RUN_ID: "  # First task\n\n- Report **salinity**.\n<sample>Read as text</sample>\n",
        older: "# Earlier task\nCompare coastal readings.\n",
    }
    prompt_reads = []

    def api(route, path):
        if path == "/api/domain":
            return route.fulfill(json={"runs": [run_catalogue_row(record) for record in records]})
        for record in records:
            detail_path = f"/api/domain/{record['id']}"
            if path == detail_path:
                return route.fulfill(json=record)
            if path == detail_path + "/records":
                query = parse_qs(urlparse(route.request.url).query)
                if query.get("id") == ["config"]:
                    return route.fulfill(json={"id": "config", "title": "Run configuration"})
                return route.fulfill(json={"rows": [], "next_page": None})
            if path == detail_path + "/prompt":
                run_id = record["id"]
                prompt_reads.append(run_id)
                if run_id == older and prompt_reads.count(older) == 1:
                    return route.fulfill(status=503, json={"error": "domain-state-unavailable"})
                return route.fulfill(json={"prompt": prompts[run_id]})
        return route.fulfill(status=404, json={"error": "not-found"})

    page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async value => { window.copiedPrompt = value; } }
    });""")
    serve(page, api)
    expect = playwright.expect
    config = page.get_by_role("button", name="Run configuration" if language == "en" else "本次配置", exact=True)
    opener = page.get_by_role("button", name="View original input" if language == "en" else "查看原始输入")
    dialog = page.get_by_role("dialog", name="Original input" if language == "en" else "原始输入")
    content = dialog.locator("#domain-prompt-text")
    preview = page.locator("#domain-task-input-preview")

    def open_run(record):
        page.locator("#domain-run-list-button").click()
        page.locator(f'#domain-runs [data-run-id="{record["id"]}"] a').click()
        expect(page.locator("#domain-overview")).to_have_text(record["title"])

    open_run(records[0])
    expect(preview).to_have_count(0)
    assert prompt_reads == []
    config.click()
    expect(preview).to_contain_text("First task")
    assert prompt_reads == [RUN_ID]
    opener.click()
    expect(content).to_be_visible()
    assert content.text_content() == prompts[RUN_ID]
    expect(content.locator("sample")).to_have_count(0)
    dialog.get_by_role("button", name="Copy original input" if language == "en" else "复制原始输入").click()
    page.wait_for_function("window.copiedPrompt !== undefined")
    assert page.evaluate("window.copiedPrompt") == prompts[RUN_ID]
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(opener).to_be_focused()

    open_run(records[1])
    expect(preview).to_have_count(0)
    assert prompt_reads == [RUN_ID]
    config.click()
    expect(preview).not_to_contain_text("First task")
    opener.click()
    expect(dialog.get_by_role("status")).to_have_text(
        "Could not load the original input." if language == "en" else "无法读取原始输入。"
    )
    dialog.get_by_role("button", name="Retry" if language == "en" else "重试").click()
    expect(content).to_be_visible()
    assert content.text_content() == prompts[older]
    assert prompt_reads == [RUN_ID, older, older]


def test_domain_history_excludes_removed_runs_and_keeps_pi_preflight_failures(workspace):
    page, language = workspace
    en = language == "en"
    removed_id = "b" * 32
    run = pi_run(
        title="Pi answer model check", stage="preflight_failed", active=False,
        actor_probe={"ok": False, "protocol": "responses", "code": "model_unavailable", "status": 404},
        actor_profile_editable=True,
    )

    def respond(route, path):
        if path == "/api/domain":
            return route.fulfill(json={"runs": [run_catalogue_row(run)]})
        if path == f"/api/domain/{removed_id}":
            return route.fulfill(status=404, json={"error": "domain-run-not-found"})
        if path == f"/api/domain/{RUN_ID}":
            return route.fulfill(json=run)
        return route.fulfill(json={"rows": [], "next_page": None})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={removed_id}")
    expect = playwright.expect
    expect(page.locator("#domain-detail").get_by_role("alert")).to_have_text(
        "Run not found." if en else "找不到此运行。"
    )
    expect(page.locator("#domain-run-work-area")).to_have_count(0)
    expect(page.locator("#domain-resume")).to_be_hidden()
    disclosure = page.locator("#domain-run-list-button")
    disclosure.click()
    rows = page.locator("#domain-runs")
    expect(rows.locator(f'li[data-run-id="{removed_id}"]')).to_have_count(0)
    expect(rows.get_by_role("link")).to_have_count(1)
    rows.get_by_role("link", name="Pi answer model check").click()
    expect(page.locator("#domain-overview")).to_have_text(run["title"])
    expect(page.locator("#domain-stage-name")).to_have_text(
        "Answer model check failed" if en else "答题模型预检失败"
    )
    expect(page.locator("#domain-actor-probe-issue")).to_contain_text("HTTP 404")
    expect(page.locator("#domain-resume")).to_be_hidden()


def test_domain_history_filters_and_reflects_inline_run_rename(workspace):
    page, language = workspace
    en = language == "en"
    detail_path = f"/api/domain/{RUN_ID}"
    record = pi_run(title="Ocean tide stations", stage="edit", active=False)
    archived = pi_run(id="b" * 32, title="Ocean salinity", stage="frozen", active=False)
    unnamed_id = "abcdef" * 5 + "12"
    unnamed = pi_run(id=unnamed_id, stage="build", active=True)
    archive_path = "/api/domain/" + archived["id"]
    renamed = []
    history_requests = 0

    def respond(route, path):
        nonlocal history_requests
        if path in (detail_path + "/rename", archive_path + "/rename"):
            assert route.request.method == "POST"
            body = route.request.post_data_json
            renamed.append((path, body))
            row = record if path == detail_path + "/rename" else archived
            row.update(title=body["title"])
            return route.fulfill(json=row)
        if path == detail_path:
            return route.fulfill(json=record)
        if path == "/api/domain":
            history_requests += 1
            if history_requests == 1:
                return route.fulfill(status=503, json={"error": "synthetic-list-failure"})
            return route.fulfill(json={"runs": [run_catalogue_row(row) for row in (record, archived, unnamed)]})
        if path == detail_path + "/records":
            return route.fulfill(json={"rows": [], "next_page": None})
        return route.fulfill(json={})

    serve(page, respond)
    expect = playwright.expect
    disclosure = page.locator("#domain-run-list-button")
    runs = page.locator("#domain-runs")
    search = page.get_by_role("searchbox", name="Search runs" if en else "搜索运行")
    filters = page.locator("#domain-run-status")
    disclosure.click()
    retry = page.locator("#domain-history-retry")
    expect(retry).to_be_visible()
    retry.click()
    expect(runs.get_by_role("link")).to_have_count(3)
    expect(runs.locator(f'li[data-run-id="{unnamed_id}"]')).to_contain_text("#" + unnamed_id[-8:])
    choose_option(filters, "frozen")
    expect(runs.get_by_role("link")).to_have_count(1)
    expect(runs.get_by_role("link")).to_contain_text("Ocean salinity")
    archive_row = runs.locator(f'li[data-run-id="{archived["id"]}"]')
    archive_row.locator(".domain-run-rename").click()
    archive_name = archive_row.get_by_role("textbox", name="Run name" if en else "运行名称")
    expect(archive_name).to_be_focused()
    expect(archive_name).to_have_value("Ocean salinity")
    archive_name.fill("Discarded title")
    archive_name.press("Escape")
    expect(archive_row.locator(".domain-run-rename")).to_be_focused()
    assert renamed == []
    archive_row.locator(".domain-run-rename").click()
    archive_name.fill("  Ocean salinity archive ")
    archive_name.press("Enter")
    expect(archive_row.get_by_role("link")).to_contain_text("Ocean salinity archive")
    expect(disclosure).to_have_attribute("aria-expanded", "true")
    expect(page).to_have_url(HOST + "/domain.html")

    choose_option(filters, "all")
    search.fill("TIDE")
    expect(runs.get_by_role("link")).to_have_count(1)
    runs.get_by_role("link").click()
    heading = page.locator("#domain-overview")
    expect(heading).to_have_text("Ocean tide stations")
    disclosure.click()
    current_row = runs.locator(f'li[data-run-id="{RUN_ID}"]')
    current_row.locator(".domain-run-rename").click()
    current_name = current_row.get_by_role("textbox", name="Run name" if en else "运行名称")
    current_name.fill("Coastal model evaluation")
    current_name.press("Enter")
    expect(heading).to_have_text("Coastal model evaluation")
    expect(disclosure).to_have_attribute("aria-expanded", "true")
    search.fill("coastal")
    expect(runs.locator("a[aria-current=page]")).to_contain_text("Coastal model evaluation")
    disclosure.click()

    rename = page.get_by_role("button", name="Rename run" if en else "重命名运行", exact=True)
    rename.click()
    name = page.get_by_role("textbox", name="Run name" if en else "运行名称")
    expect(name).to_be_focused()
    name.fill("Coastal evaluation")
    name.press("Enter")
    expect(heading).to_have_text("Coastal evaluation")
    expect(page).to_have_url(HOST + f"/domain.html?run={RUN_ID}")
    assert renamed == [
        (archive_path + "/rename", {"title": "Ocean salinity archive"}),
        (detail_path + "/rename", {"title": "Coastal model evaluation"}),
        (detail_path + "/rename", {"title": "Coastal evaluation"}),
    ]


def test_domain_run_polls_summary_until_the_workflow_changes(workspace):
    page, language = workspace
    detail_path = f"/api/domain/{RUN_ID}"
    requests = []
    record = {**pi_run(stage="train", active=True, detail_revision="1"),
              "references": [{"id": "source-1", "status": "loaded"}],
              "job": {"operation": "train", "completed": 0, "total": 4, "started_at": 1700000000}}

    def respond(route, path):
        if path == detail_path:
            requests.append(path)
            return route.fulfill(json=record)
        if path == detail_path + "/summary":
            requests.append(path)
            summary = {key: value for key, value in record.items() if key != "references"}
            return route.fulfill(json=summary)
        if path == detail_path + "/records":
            query = parse_qs(urlparse(route.request.url).query)
            rows = [{"id": "source-1", "title": "Tide data", "status": "acquired", "kind": "reference"}]
            return route.fulfill(json={
                "rows": rows if query["section"] == ["sources"] and record["references"] else [],
                "next_page": None,
            })
        return route.fulfill(json={"runs": []})

    page.add_init_script("Date.now = () => 1700000000000 + window.elapsedMs; window.elapsedMs = 62000")
    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    progress = page.locator("#domain-job-progress")
    elapsed = page.locator("#domain-job-elapsed")
    playwright.expect(progress).to_have_attribute("value", "0")
    elapsed_label = "Elapsed" if language == "en" else "已用时"
    playwright.expect(elapsed).to_have_text(f"{elapsed_label} 01:02")
    page.evaluate("window.elapsedMs += 1000")
    playwright.expect(elapsed).to_have_text(f"{elapsed_label} 01:03")
    with page.expect_request("**" + detail_path + "/summary"):
        record["job"]["completed"] = 1
    playwright.expect(progress).to_have_attribute("value", "1")
    assert requests.count(detail_path) == 1
    page.locator("#domain-work-sources").click()
    source = page.locator("#domain-sources-card .run-record")
    playwright.expect(source).to_contain_text("Tide data")

    with page.expect_request("**" + detail_path):
        record.update(stage="incomplete", detail_revision="2", job=None, active=False, references=[])
    playwright.expect(progress).to_be_hidden()
    playwright.expect(elapsed).to_have_count(0)
    playwright.expect(source).to_have_count(0)


def test_domain_run_loads_published_tasks_and_evaluations_on_demand(workspace):
    page, language = workspace
    en = language == "en"
    detail_path = f"/api/domain/{RUN_ID}"
    observed = []
    record = pi_run(
        stage="frozen", active=False, data_counts={"train": 1, "validation": 1},
        progress={"completed_comparisons": 2, "adopted_candidates": 1}, plugin_bundle={"status": "ready"},
    )

    def respond(route, path):
        if path == detail_path:
            return route.fulfill(json=record)
        if path == detail_path + "/records":
            query = parse_qs(urlparse(route.request.url).query)
            section = query["section"][0]
            purpose = query.get("purpose", [None])[0]
            number = int(query["page"][0])
            observed.append((section, purpose, number))
            if section == "tasks":
                rows = [
                    {"id": "case-train", "title": "Public training task", "status": "published", "purpose": "train"},
                    {"id": "case-valid", "title": "Public validation task", "status": "published", "purpose": "validation"},
                ]
                if purpose:
                    rows = [row for row in rows if row["purpose"] == purpose]
                return route.fulfill(json={"rows": rows, "next_page": None, "total": len(rows),
                                           "facets": {"purpose": ["train", "validation"]}})
            assert section == "evaluation"
            return route.fulfill(json={"rows": [
                {"id": f"comparison-{number}", "title": f"Candidate comparison {number}", "status": "completed"},
            ], "next_page": 2 if number == 1 else None, "total": 2})
        return route.fulfill(json={"runs": []})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    expect = playwright.expect
    tasks = page.locator("#domain-tasks-card")
    tasks_tab = page.locator("#domain-work-tasks")
    evaluations_tab = page.locator("#domain-work-evaluation")
    delivery_tab = page.locator("#domain-work-delivery")
    evaluations = page.locator("#domain-evaluation-card")
    expect(tasks_tab).to_be_visible()
    expect(evaluations_tab).to_be_visible()
    expect(delivery_tab).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#domain-delivery-card")).to_be_visible()
    expect(tasks).to_be_hidden()
    expect(evaluations).to_be_hidden()
    assert observed == []

    tasks_tab.click()
    expect(page.locator("#domain-delivery-card")).to_be_hidden()
    expect(tasks.locator(".run-record")).to_have_count(2)
    expect(tasks).to_contain_text("Public training task")
    choose_option(tasks.get_by_role("combobox", name="All splits" if en else "全部用途"), "validation")
    expect(tasks.locator(".run-record")).to_have_count(1)
    expect(tasks.locator(".run-record")).to_contain_text("Public validation task")

    evaluations_tab.click()
    expect(evaluations).to_contain_text("Candidate comparison 1")
    evaluations.get_by_role("button", name="Next" if en else "下一页", exact=True).click()
    expect(evaluations).to_contain_text("Candidate comparison 2")
    assert observed == [("tasks", None, 1), ("tasks", "validation", 1),
                        ("evaluation", None, 1), ("evaluation", None, 2)]


def test_domain_run_shows_reference_status_in_sources(workspace):
    page, language = workspace
    en = language == "en"
    run_path = f"/api/domain/{RUN_ID}"
    record = pi_run(stage="sources")
    records = [
        {"id": "source-1", "title": "guide.md", "status": "failed", "kind": "reference"},
        {"id": "source-2", "title": "tide.nc", "status": "queued", "kind": "reference"},
        {"id": "task-brief", "title": "Task description", "status": "acquired", "kind": "reference"},
    ]

    def respond(route, path):
        if path == run_path:
            return route.fulfill(json=record)
        if path == run_path + "/records":
            query = parse_qs(urlparse(route.request.url).query)
            assert query["section"] == ["sources"]
            if query.get("id") == ["source-1"]:
                return route.fulfill(json=records[0] | {"blocks": [{
                    "label": {"en": "Error", "zh": "错误"},
                    "text": {"en": "Reference could not be opened.", "zh": "无法打开资料文件。"},
                }]})
            return route.fulfill(json={"rows": records, "next_page": None, "total": 3})
        return route.fulfill(json={"runs": []})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}&section=sources")
    rows = page.locator("#domain-sources-card .run-record")
    expect = playwright.expect
    expect(rows).to_have_count(3)
    for row, item in zip(rows.all(), records):
        expect(row).to_contain_text(item["title"])
        expect(row.locator(".run-status")).to_have_attribute("data-status", item["status"])
    rows.filter(has_text="guide.md").click()
    expect(page.locator("#run-inspector")).to_contain_text("Reference could not be opened." if en else "无法打开资料文件。")


def test_frozen_domain_bundle_shows_live_status_download_and_retry(workspace):
    page, language = workspace
    en = language == "en"
    detail_path = f"/api/domain/{RUN_ID}"
    download_path = f"{detail_path}/plugin-bundle"
    record = {
        **pi_run(stage="frozen", active=False), "plugin_bundle": {"status": "ready"},
        "base_harness_name": "codex", "base_harness_cli_version": "0.174.0", "base_harness_adapter_version": "0.6.0",
        "frozen_outcome": {
            "base_harness": {"name": "codex", "version": "0.6.0", "sha256": "a" * 64},
            "stop_basis": "no_supported_plan", "target": 0.9, "target_met": False,
            "plugin_changes": {
                "added": ["unit-check@1.0.0"], "removed": ["obsolete@0.1.0"],
                "modified": [{"from": "demo@0.1.0", "to": "demo@0.2.0"}],
            },
        },
    }
    retries = []

    def respond(route, path):
        if path == download_path:
            record["plugin_bundle"] = {
                "status": "package_unavailable", "ref": "unit-check@1.0.0", "reason": "archive_invalid",
            }
            return route.fulfill(status=409, json={"error": "domain-plugin-bundle-unavailable"})
        if path == f"{detail_path}/resume" and route.request.method == "POST":
            retries.append(route.request.post_data_json)
            record["plugin_bundle"] = {"status": "ready"}
            return route.fulfill(json=record)
        return route.fulfill(json=record if path == detail_path else {"runs": []})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    playwright.expect(page.locator("#domain-work-delivery")).to_have_attribute("aria-pressed", "true")
    section = page.get_by_role("region", name="Plugin bundle" if en else "插件包")
    status = section.get_by_role("status")
    download = section.get_by_role("link", name="Download plugin bundle" if en else "下载插件包")
    retry = section.get_by_role("button", name="Retry packaging" if en else "重新打包")
    playwright.expect(status).to_have_text("Ready to download" if en else "可下载")
    playwright.expect(page.locator("#domain-control-rail")).to_have_attribute("data-frozen", "true")
    playwright.expect(download).to_have_attribute("href", download_path)
    playwright.expect(download).to_have_attribute("download", "")

    outcome = page.get_by_role("region", name="Run result" if en else "运行结果")
    for location in [outcome, page.locator("#domain-base-harness")]:
        playwright.expect(location).to_contain_text("Codex 0.174.0")
        playwright.expect(location).to_contain_text("Adapter 0.6.0" if en else "适配器 0.6.0")
    playwright.expect(outcome).to_contain_text("90%")
    playwright.expect(outcome).to_contain_text("Missed" if en else "未达标")
    playwright.expect(outcome).to_contain_text("demo@0.1.0 → demo@0.2.0")
    playwright.expect(outcome).to_contain_text("obsolete@0.1.0")

    download.click()
    playwright.expect(status).to_have_text("Unavailable" if en else "不可用")
    playwright.expect(section).to_contain_text("unit-check@1.0.0")
    playwright.expect(section).to_contain_text("damaged" if en else "损坏")
    playwright.expect(download).to_have_count(0)

    retry.click()
    playwright.expect(status).to_have_text("Ready to download" if en else "可下载")
    assert retries == [{}]
    playwright.expect(retry).to_have_count(0)
    playwright.expect(download).to_be_visible()


def test_domain_resume_reports_missing_scoring_models_and_preserves_the_run(workspace):
    page, language = workspace
    en = language == "en"
    detail_path = f"/api/domain/{RUN_ID}"
    record = pi_run(stage="main_blocked", active=False, insights={"drafts": {"approved": 2}, "active_jobs": []})
    retries = []

    def respond(route, path):
        if path == f"{detail_path}/resume" and route.request.method == "POST":
            retries.append(route.request.post_data_json)
            if len(retries) == 1:
                return route.fulfill(status=503, json={
                    "error": "domain-judge-models-unavailable",
                    "missing": ["HG_CUSTOMIZATION_JUDGE_MODEL", "HG_CUSTOMIZATION_JUDGE_REVIEW_API_KEY",
                                "internal-error-detail"],
                })
            record.update(stage="train", active=True)
            return route.fulfill(json=record)
        if path == detail_path + "/records":
            return route.fulfill(json={"rows": [], "next_page": None})
        return route.fulfill(json=record if path in {detail_path, f"{detail_path}/summary"} else {"runs": []})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    retry = page.locator("#domain-resume")
    request_error = page.locator("#domain-request-error")
    playwright.expect(page.locator("#domain-stage-name")).to_have_text(
        "Waiting for a Main Agent decision" if en else "等待主 Agent 重新决策"
    )
    drafts = page.get_by_role("group", name="Draft status" if en else "题稿状态")
    playwright.expect(drafts).to_contain_text("2")
    retry.click()
    playwright.expect(request_error).to_contain_text("Scoring model (Model name)" if en else "评分模型 (模型名称)")
    playwright.expect(request_error).to_contain_text("Review model (API key)" if en else "复评模型 (API 密钥)")
    playwright.expect(request_error).not_to_contain_text("internal-error-detail")
    entry = page.get_by_role("button", name="Open model settings" if en else "打开模型设置", exact=True)
    entry.click()
    settings = page.locator("#sh-set")
    playwright.expect(settings.locator('[data-section="models"]')).to_have_attribute("aria-current", "page")
    page.keyboard.press("Escape")
    playwright.expect(entry).to_be_focused()

    retry.click()
    playwright.expect(request_error).to_be_hidden()
    playwright.expect(page.locator("#domain-stage-name")).to_have_text("Training trial" if en else "训练试跑")
    playwright.expect(drafts).to_contain_text("2")
    playwright.expect(page).to_have_url(HOST + f"/domain.html?run={RUN_ID}")
    assert retries == [{}, {}]


def test_domain_shows_controller_start_failure_without_treating_it_as_an_agent_decision(workspace):
    page, language = workspace
    en = language == "en"
    detail_path = f"/api/domain/{RUN_ID}"
    failure = {"id": 1, "event": "control", "status": "failed", "at": 1700000000,
               "fields": {"action": "resume", "code": "spawn_failed"}}
    record = pi_run(
        stage="build", active=False, activity={"latest": failure, "available": True},
        command={"action": "resume", "status": "failed", "error_code": "spawn"},
    )

    def respond(route, path):
        if path == detail_path + "/activity":
            return route.fulfill(json={"events": [failure], "before": None, "available": True})
        return route.fulfill(json=record if path == detail_path else {"runs": []})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    expect = playwright.expect
    expect(page.locator("#domain-stage-name")).to_have_text("Writing questions" if en else "构题")
    expect(page.locator("#domain-run-issue")).to_have_text(
        "The Console could not start the controller." if en else "Console 无法启动后台控制进程。"
    )
    expect(page.locator("#domain-resume")).to_be_enabled()
    expect(page.locator("#domain-work-activity")).to_have_attribute("aria-pressed", "true")
    page.get_by_role("button", name="All details" if en else "全部明细", exact=True).click()
    timeline = page.locator("#domain-activity-history-content")
    expect(timeline).to_contain_text(
        "The process could not be started" if en else "进程未能启动"
    )


def test_domain_pause_and_replace_one_reference(workspace):
    page, language = workspace
    en = language == "en"
    detail_path = f"/api/domain/{RUN_ID}"
    record = {**pi_run(stage="build", active=True, detail_revision="1"),
              "command": {"action": "run", "status": "running", "can_pause": True}}
    controls = []

    def respond(route, path):
        if route.request.method == "POST":
            controls.append((path, route.request.post_data_json))
            if path == detail_path + "/pause":
                record.update(active=False, detail_revision="2", outcome="needs_material",
                              command={"action": "run", "status": "paused"},
                              references=[{"id": "guide", "label": "Field notes", "status": "loaded"},
                                          {"id": "appendix", "label": "Data file", "status": "failed",
                                           "retryable": True, "replaceable": True}])
            elif path == detail_path + "/retry-reference":
                record.update(detail_revision="3")
                record["references"][1] = {"id": "appendix", "label": "Data file", "status": "loaded"}
            else:
                pytest.fail(f"unexpected mutation: {path}")
            return route.fulfill(json=record)
        if path == detail_path + "/records":
            query = parse_qs(urlparse(route.request.url).query)
            refs = record.get("references", []) if query["section"] == ["sources"] else []
            return route.fulfill(json={"rows": [
                {"id": ref["id"], "title": ref["label"], "kind": "reference",
                 "status": "acquired" if ref["status"] == "loaded" else "failed"} for ref in refs
            ], "next_page": None})
        return route.fulfill(json=record if path in {detail_path, detail_path + "/summary"} else {"runs": []})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    page.locator("#domain-pause").click()
    playwright.expect(page.locator("#domain-stage-status")).to_contain_text("Paused" if en else "已暂停")
    playwright.expect(page.locator("#domain-material-issue")).to_be_visible()
    page.get_by_role("button", name="Provide materials" if en else "补充资料", exact=True).click()
    sources = page.locator("#domain-sources-card")
    label = "Resolve failed references" if en else "处理失败资料"
    sources.get_by_role("button", name=f"{label} (1)").click()
    references = sources.get_by_role("dialog", name=label)
    replace = references.get_by_role("button", name="Replace reference" if en else "更换资料")
    playwright.expect(replace).to_have_count(1)
    replace.click()
    references.get_by_role("textbox", name="Reference text" if en else "参考文本").fill("A new reliable reference.")
    references.get_by_role("button", name="Replace and retry" if en else "更换并重试").click()
    playwright.expect(references.get_by_role("status")).to_have_text(
        "No references need attention." if en else "没有需要处理的参考资料。"
    )
    references.get_by_role("button", name="Close" if en else "关闭", exact=True).click()
    playwright.expect(sources.locator(".run-record [data-status=acquired]")).to_have_count(2)
    assert controls == [
        (detail_path + "/pause", {}),
        (detail_path + "/retry-reference",
         {"source_id": "appendix", "replacement": {"text": "A new reliable reference."}}),
    ]


def test_domain_run_layout_stays_aligned_when_sidebar_collapses(workspace):
    page, language = workspace
    detail_path = f"/api/domain/{RUN_ID}"
    record = pi_run(title="Ocean Harness", stage="edit", active=False)

    def respond(route, path):
        route.fulfill(json=record if path == detail_path else {"rows": [], "next_page": None})

    page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async value => { window.copiedRunId = value; } }
    });""")
    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    expect = playwright.expect
    hero = page.locator("#domain-control-rail")
    heading = page.get_by_role("heading", level=1)
    header = page.locator(".page-head").filter(has=heading)
    panel = page.locator("#domain-run-work-area")
    shell = page.locator("#console-main")
    resume = hero.locator("#domain-resume")
    expect(heading).to_have_count(1)
    expect(heading.locator("#domain-overview")).to_have_text("Ocean Harness")
    expect(resume).to_be_enabled()
    expect(page.locator("#domain-resume")).to_have_count(1)
    copy_id = page.locator("#domain-run-id").get_by_role(
        "button", name="Copy run ID" if language == "en" else "复制运行 ID",
    )
    expect(copy_id).to_be_visible()
    copy_id.click()
    page.wait_for_function("window.copiedRunId !== undefined")
    assert page.evaluate("window.copiedRunId") == RUN_ID
    expect(page.locator("#domain-work-sections button")).to_have_count(6)
    page.emulate_media(reduced_motion="reduce")

    def assert_aligned():
        expect(resume).to_be_in_viewport()
        hero_box = hero.bounding_box()
        header_box = header.bounding_box()
        panel_box = panel.bounding_box()
        shell_box = shell.bounding_box()
        assert hero_box["x"] == pytest.approx(header_box["x"], abs=1)
        assert hero_box["width"] == pytest.approx(header_box["width"], abs=1)
        assert panel_box["x"] == pytest.approx(header_box["x"], abs=1)
        assert panel_box["width"] == pytest.approx(header_box["width"], abs=1)
        assert hero_box["x"] + hero_box["width"] / 2 == pytest.approx(shell_box["x"] + shell_box["width"] / 2, abs=10)
        assert hero_box["y"] + hero_box["height"] < panel_box["y"]
        assert shell.evaluate("element => element.scrollWidth <= element.clientWidth")

    assert_aligned()
    page.set_viewport_size({"width": 1920, "height": 900})
    assert_aligned()
    toggle = page.locator("#sidebar-toggle")
    toggle.click()
    expect(toggle).to_have_attribute("aria-expanded", "false")
    assert_aligned()
