"""Offline browser checks for editor provenance and loading transitions."""

from collections import deque
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"
BASE = "http://console.test"
EDITOR = BASE + "/harness.html?mode=build&candidate=base-copy"


@pytest.fixture
def editor(request):
    files = {
        "base-copy": {"first.py": "first source", "second.py": "second file"},
        "slow": {"slow.py": "slow source"},
        "fast": {"fast.py": "fast source"},
        "broken": {"broken.py": "failed load"},
        "fixture-run-r2": {"history.py": "historical source"},
    }
    requests, delayed, expected_dialogs, errors = [], {}, deque(), []
    held_paths = set(getattr(request, "param", ()))

    def serve(route):
        request = route.request
        url = urlparse(request.url)
        if url.netloc != "console.test":
            return route.abort()
        path = url.path
        params = parse_qs(url.query)
        if request.method == "POST":
            body = request.post_data_json
            requests.append((path, body))
            if path == "/api/harness/save":
                files[body["name"]] = {**files[body["from"]], **body["files"]}
                payload = {"candidate": body["name"], "trial": "fixture only"}
            elif path == "/api/harness/from-round":
                files["fixture-run-r0"] = {"copied.py": "copied round"}
                payload = {"candidate": "fixture-run-r0"}
            else:
                return route.abort()
            result = {"status": 201, "json": payload}
        elif path == "/api/harness/file":
            source, rel = params["candidate"][0], params["path"][0]
            requests.append((path, (source, rel)))
            result = {"json": {"text": files[source][rel]}}
            if source == "broken":
                result = {"status": 404, "json": {"error": "file not found"}}
            path = rel
        elif path == "/api/harness/candidates":
            result = {"json": {"rows": [{"dir": name, "files": list(paths)} for name, paths in files.items()]}}
        elif path == "/api/base":
            result = {"json": {"files": [{"path": "baseline.py"}]}}
        elif path == "/api/runs":
            result = {"json": {"rows": [{"id": "fixture-run", "rounds": 1, "kind": "study"}]}}
        elif path == "/api/runs/fixture-run":
            result = {"json": {"rounds": [{"round": 0}]}}
        elif path == "/api/workbench/capabilities":
            result = {"json": {"assistants": [
                {"kind": "codex", "supported": True, "configured": False},
                {"kind": "opencode", "supported": False, "configured": False},
            ]}}
        elif path == "/api/runs/fixture-run/history":
            result = {"json": {"rounds": [
                {"round": 1, "files": ["history.py"], "added": 1, "removed": 0, "patch": "+original preview"},
                {"round": 2, "files": ["history.py"], "added": 1, "removed": 0, "patch": "+later preview"},
            ]}}
        elif path == "/api/runs/fixture-run/range-diff":
            result = {"json": {"files": ["history.py"], "from": 1, "to": 2, "added": 1, "removed": 0, "diff": "+replacement preview"}}
        elif path.startswith("/api/"):
            result = {"json": {}}
        else:
            file = static_path(path, root=STATIC)
            if file is None:
                return route.fulfill(status=404)
            mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}.get(file.suffix)
            result = {"content_type": mime or "text/plain", "body": file.read_bytes()}
            # A separate CodeEditor stylesheet can load alongside the JS chunk.
            if file.suffix == ".js" and file.name.startswith("CodeEditor-"):
                path = "editor-module"
        if path in held_paths:
            delayed[path] = (route, result)
        else:
            return route.fulfill(**result)

    def release(path, page):
        held_paths.discard(path)
        route, result = delayed.pop(path)
        with page.expect_response(lambda response: response.url == route.request.url) as response:
            route.fulfill(**result)
        response.value.finished()
        page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")

    def answer_dialog(dialog):
        if expected_dialogs:
            kind, accept = expected_dialogs.popleft()
            if kind != dialog.type:
                errors.append(f"Expected {kind}, got {dialog.type}")
            dialog.accept() if accept else dialog.dismiss()
        else:
            errors.append(f"Unexpected {dialog.type}: {dialog.message}")
            dialog.dismiss()

    with playwright.sync_playwright() as pw:
        try:
            browser = pw.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        context = browser.new_context(locale="en-US", viewport={"width": 1440, "height": 900})
        # Deliver the delayed reply even after the app aborts its request.
        context.add_init_script("""(() => {
            const fetchJson = window.fetch.bind(window);
            window.fetch = (url, options) => {
                if (String(url).includes('candidate=slow')) {
                    const {signal, ...rest} = options;
                    return fetchJson(url, rest);
                }
                return fetchJson(url, options);
            };
        })();""")
        context.route("**/*", serve)
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", answer_dialog)
        page.goto(EDITOR)
        if "first.py" not in held_paths:
            playwright.expect(page.locator("#editor")).to_have_text("first source")
        yield page, requests, expected_dialogs, held_paths, lambda path: release(path, page)
        assert not expected_dialogs
        assert not errors, errors
        context.close()
        browser.close()


def answer_discard(page, accept):
    dialog = page.get_by_role("alertdialog")
    cancel = dialog.get_by_role("button", name="Stay here")
    playwright.expect(cancel).to_be_focused()
    (dialog.get_by_role("button", name="Leave", exact=True) if accept else cancel).click()
    playwright.expect(dialog).to_be_hidden()


def test_cancelled_switches_and_navigation_keep_save_provenance(editor):
    page, requests, dialogs, _, _ = editor
    expect = playwright.expect
    area = page.locator("#editor")
    area.fill("my unsaved code")
    code_height = page.locator(".harness-code").bounding_box()["height"]
    active_color = page.locator('#files [aria-pressed="true"]').evaluate("node => getComputedStyle(node).backgroundColor")
    page.get_by_role("button", name="Compare edits").click()
    expect(page.get_by_role("region", name="File changes")).to_be_visible()
    expect(page.get_by_role("button", name="Back to editor")).to_have_css("background-color", active_color)
    assert page.locator(".harness-code").bounding_box()["height"] == pytest.approx(code_height, abs=1)
    page.get_by_role("button", name="Back to editor").click()

    picker = page.locator("#source-picker-button")
    search = page.locator("#source-search")
    picker.click()
    expect(search).to_be_focused()
    page.locator('[data-source="fast"]').click()
    answer_discard(page, accept=False)
    expect(page.locator('#source-list [aria-pressed="true"]')).to_have_attribute("data-source", "base-copy")
    page.get_by_role("heading", name="Edit Harness").click()
    expect(search).to_be_hidden()
    picker.click()
    search.press("Escape")
    expect(search).to_be_hidden()
    expect(picker).to_be_focused()
    page.locator('[data-path="second.py"]').click()
    answer_discard(page, accept=False)
    page.locator('.nav-item[href="/domain.html"]').click()
    answer_discard(page, accept=False)
    dialogs.append(("beforeunload", False))
    page.evaluate("window.location.reload()")

    assert page.url == EDITOR
    expect(page.locator("#editing")).to_have_text("first.py")
    expect(area).to_have_text("my unsaved code")
    expect(page.locator("#dirty")).to_be_visible()
    assert requests == [("/api/harness/file", ("base-copy", "first.py"))]

    area.press("Control+s")
    dialog = page.get_by_role("dialog", name="Save as candidate")
    expect(dialog).to_be_visible()
    expect(dialog).to_have_css("transform", "none")
    original_name = dialog.locator("#name").input_value()
    confirm_save = dialog.get_by_role("button", name="Save candidate")
    button_y = confirm_save.bounding_box()["y"]
    dialog.locator("#name").fill("/")
    expect(confirm_save).to_be_disabled()
    assert confirm_save.bounding_box()["y"] == pytest.approx(button_y, abs=1)
    dialog.get_by_role("button", name="Cancel").click()
    expect(dialog).to_be_hidden()
    assert requests == [("/api/harness/file", ("base-copy", "first.py"))]

    page.locator("#save").click()
    dialog.get_by_role("button", name="Save candidate").click()
    expect(page.locator("#candidate-launch-link")).to_have_attribute("href", f"/launch.html?candidate={original_name}")
    expect(page.locator("#source-current")).to_have_text(original_name)
    assert ("/api/harness/save", {"name": original_name, "from": "base-copy", "files": {"first.py": "my unsaved code"}}) in requests


def test_source_picker_collapses_candidates_and_builtins_independently(editor):
    page, _, _, _, _ = editor
    expect = playwright.expect
    page.click("#source-picker-button")
    results = page.locator("#source-list")
    candidates = results.get_by_role("button", name="Candidates 5")
    builtins = results.get_by_role("button", name="Built-in 1")
    current = results.locator('[data-source="base-copy"]')
    loop = results.locator('[data-source="base:loop"]')
    expect(current).to_have_attribute("aria-pressed", "true")
    candidates.click()
    expect(candidates).to_have_attribute("aria-expanded", "false")
    expect(current).to_be_hidden()
    expect(loop).to_be_visible()
    builtins.press("Space")
    expect(builtins).to_have_attribute("aria-expanded", "false")
    expect(loop).to_be_hidden()
    candidates.press("Enter")
    expect(current).to_have_attribute("aria-pressed", "true")
    expect(loop).to_be_hidden()
    page.fill("#source-search", "loop")
    expect(loop).to_be_visible()
    expect(candidates).to_be_hidden()
    page.fill("#source-search", "")
    for kind, heading, option in (("candidate", candidates, current), ("builtin", builtins, loop)):
        page.locator(f'#source-picker-options [data-filter="{kind}"]').click()
        heading.click()
        expect(option).to_be_hidden()
        expect(results.locator(".picker-no-matches")).to_be_hidden()
        heading.click()
        expect(option).to_be_visible()
    expect(page.locator("#source-current")).to_have_text("base-copy")


def test_source_picker_uses_viewport_and_keyboard_dismissal(editor):
    page, _, _, _, _ = editor
    page.emulate_media(reduced_motion="reduce")
    picker = page.locator("#source-picker-button")
    popup = page.locator("#source-picker-options")
    search = popup.locator("#source-search")
    picker.evaluate("""button => Object.assign(button.style, {
        position: 'fixed', right: '8px', bottom: '8px', zIndex: '40',
    })""")
    picker.focus()
    picker.press("Enter")
    playwright.expect(search).to_be_focused()
    playwright.expect(popup).to_have_css("backdrop-filter", "blur(16px) saturate(1.35)")
    playwright.expect(popup).to_have_css("transition-duration", "0s")
    placement = popup.evaluate("""popup => {
        const {top, right, bottom, left} = popup.getBoundingClientRect();
        return [top, right, bottom, left, document.documentElement.clientWidth];
    }""")
    top, right, bottom, left, width = placement
    assert left >= 7 and top >= 7 and right <= width - 7
    assert bottom <= picker.bounding_box()["y"]
    search.press("Escape")
    playwright.expect(popup).to_be_hidden()
    playwright.expect(picker).to_be_focused()
    picker.press("Space")
    playwright.expect(search).to_be_focused()
    page.get_by_role("heading", name="Edit Harness").click()
    playwright.expect(popup).to_be_hidden()


def test_stale_requests_keep_newer_content_and_round_copy_keeps_mode(editor):
    page, requests, _, held_paths, release = editor
    expect = playwright.expect
    area = page.locator("#editor")
    held_paths.update({"slow.py", "/api/harness/save"})

    picker = page.locator("#source-picker-button")
    code = page.locator(".harness-editor:visible")
    editor_y = code.bounding_box()["y"]
    picker.click()
    with page.expect_request(lambda req: "candidate=slow" in req.url):
        page.locator('[data-source="slow"]').click()
    expect(page.locator("#source-current")).to_have_text("base-copy")
    expect(page.locator("#save")).to_be_disabled()
    expect(page.locator("#editor-status")).to_have_text("Loading file…")
    assert code.bounding_box()["y"] == pytest.approx(editor_y, abs=1)
    page.locator('[data-source="fast"]').click()
    expect(area).to_have_text("fast source")
    release("slow.py")
    expect(page.locator("#source-current")).to_have_text("fast")
    expect(area).to_have_text("fast source")

    area.fill("new fast code")
    picker.click()
    page.locator('[data-source="broken"]').click()
    answer_discard(page, accept=True)
    expect(page.locator("#editor-status")).to_contain_text("file not found")
    expect(page.locator("#source-current")).to_have_text("fast")
    expect(area).to_have_text("new fast code")
    expect(page.locator("#dirty")).to_be_visible()

    page.locator("#save").click()
    with page.expect_request(lambda req: req.url.endswith("/api/harness/save")):
        page.get_by_role("button", name="Save candidate").click()
    area.fill("edit made during save")
    release("/api/harness/save")
    expect(page.locator("#trial-preview")).to_be_visible()
    expect(page.locator("#save")).to_be_enabled()
    expect(page.locator("#source-current")).to_have_text("fast")
    expect(area).to_have_text("edit made during save")
    expect(page.locator("#dirty")).to_be_visible()
    assert ("/api/harness/save", {"name": "fast-copy", "from": "fast", "files": {"fast.py": "new fast code"}}) in requests

    menu = page.locator(".harness-source-menu")
    expect(menu).to_be_hidden()
    picker.click()
    run_path = "/api/runs/fixture-run"
    held_paths.add(run_path)
    with page.expect_request(lambda req: req.url.endswith(run_path)):
        page.locator('[data-source="run:fixture-run"]').click()
    expect(menu.get_by_text("Loading rounds…")).to_be_visible()
    menu_height = menu.bounding_box()["height"]
    release(run_path)
    round_button = page.locator('[data-copy="fixture-run"][data-round="0"]')
    expect(round_button).to_be_visible()
    assert menu.bounding_box()["height"] == pytest.approx(menu_height, abs=1)
    round_button.click()
    answer_discard(page, accept=False)
    assert all(path != "/api/harness/from-round" for path, _ in requests)
    expect(area).to_have_text("edit made during save")

    round_button.click()
    answer_discard(page, accept=True)
    expect(page).to_have_url(BASE + "/harness.html?candidate=fixture-run-r0")
    expect(area).to_have_text("copied round")
    expect(page.locator('.nav-item[href="/harness.html"]')).to_have_attribute("aria-current", "page")
    assert requests.count(("/api/harness/from-round", {"run": "fixture-run", "round": 0})) == 1


@pytest.mark.parametrize("editor", [("first.py", "/api/workbench/capabilities", "editor-module")], indirect=True)
def test_pending_editor_and_assistant_reserve_space(editor):
    page, _, _, _, release = editor
    expect = playwright.expect
    page.set_viewport_size({"width": 1280, "height": 950})
    expect(page.locator("#editor-status")).to_have_text("Loading file…")
    assistant = page.locator("#assistant-panel")
    assistant_y = assistant.bounding_box()["y"]
    release("first.py")
    expect(page.get_by_text("Loading editor…", exact=True)).to_be_visible()
    assert assistant.bounding_box()["y"] == pytest.approx(assistant_y, abs=1)
    release("editor-module")
    expect(page.locator("#editor")).to_have_text("first source")
    assert assistant.bounding_box()["y"] == pytest.approx(assistant_y, abs=1)

    page.set_viewport_size({"width": 1440, "height": 950})
    expect(page.locator("#assistant-capability-status")).to_have_text("Checking editor configuration…")
    thread = page.get_by_role("log", name="Assistant messages")
    expect(thread).to_have_css("overflow-y", "auto")
    thread_height = thread.bounding_box()["height"]
    composer = page.locator("#instruction")
    composer_y = composer.bounding_box()["y"]
    release("/api/workbench/capabilities")
    expect(page.get_by_role("button", name="Refresh availability")).to_be_visible()
    assert composer.bounding_box()["y"] == pytest.approx(composer_y, abs=1)
    assert thread.bounding_box()["height"] == pytest.approx(thread_height, abs=1)
    page.set_viewport_size({"width": 1440, "height": 720})
    assert 128 < thread.bounding_box()["height"] < thread_height


def test_pending_history_and_comparison_keep_meaningful_content(editor):
    page, _, _, held_paths, release = editor
    expect = playwright.expect
    history_path = "/api/runs/fixture-run/history"
    comparison_path = "/api/runs/fixture-run/range-diff"
    held_paths.update({history_path, comparison_path})
    page.locator("#source-picker-button").click()
    page.locator('[data-source="fixture-run-r2"]').click()
    files = page.get_by_role("button", name="Files", exact=True)
    history = page.locator("#history-tab")
    marker = page.locator("#left-tabs .segmented-indicator")

    def assert_selection(active, inactive):
        expect(active).to_have_attribute("aria-pressed", "true")
        expect(inactive).to_have_attribute("aria-pressed", "false")
        x, y = active.evaluate("node => [node.offsetLeft, node.offsetTop]")
        expect(marker).to_have_css("transform", f"matrix(1, 0, 0, 1, {x}, {y})")
        assert marker.bounding_box() == pytest.approx(active.bounding_box(), abs=1)

    assert_selection(files, history)
    history.click()
    assert_selection(history, files)
    expect(page.locator("#history-hint")).to_have_text("Loading round history…")
    release(history_path)
    page.locator('#history-list [data-round="1"]').click()

    patch = page.locator("#history-patch")
    expect(patch).to_have_text("+original preview")
    patch_height = patch.bounding_box()["height"]
    with page.expect_request(lambda req: comparison_path in req.url):
        page.locator("#range-go").click()
    expect(page.get_by_text("Comparing…", exact=True)).to_be_visible()
    expect(patch).to_have_text("+original preview")
    release(comparison_path)
    expect(patch).to_contain_text("+replacement preview")
    assert patch.bounding_box()["height"] == pytest.approx(patch_height, abs=1)


def test_editor_filters_library_without_mutating_the_source(editor):
    page, requests, _, _, _ = editor
    expect = playwright.expect
    library = "a" * 32

    def node(index, parent, number, label):
        key = str(index) * 32
        return {"id": key, "ref": f"library:{library}:{key}", "number": number,
                "parent": str(parent) * 32 if parent else None, "label": label,
                "display_name": label, "origin": {"kind": "base", "name": "loop"}}

    versions = [node(1, None, "v1.0", "Seed"), node(2, 1, "v1.1", "First"),
                node(3, 1, "v1.1-b", "Alternative"), node(4, 3, "v1.2-b", "Deep version")]
    page.route("**/api/harness/libraries", lambda route: route.fulfill(json={
        "libraries": [{"id": library, "name": "Study", "versions": versions}]}))
    path = BASE + "/api/harness/libraries/" + library + "/" + versions[-1]["id"]
    page.route(path, lambda route: route.fulfill(json={
        "manifest": {"entrypoint": "entry.py", "name": "fixture"},
        "files": [{"path": "README.md"}, {"path": "entry.py"}]}))
    page.route(path + "?file=entry.py", lambda route: route.fulfill(json={"text": "pinned edit source"}))
    page.click("#source-picker-button")
    page.locator('#source-picker-options [data-filter="library"]').click()
    page.fill("#source-search", "study deep")
    tree = page.locator("#source-list")
    expect(tree.get_by_text("Seed", exact=True)).to_be_visible()
    expect(tree.get_by_text("Alternative", exact=True)).to_be_visible()
    expect(tree.get_by_text("First", exact=True)).to_have_count(0)
    tree.get_by_text("Deep version", exact=True).click()
    expect(page.locator("#source-current")).to_have_text("Study / v1.2-b Deep version")
    expect(page.locator("#editor")).to_have_text("pinned edit source")
    assert not any(req[0] in ("/api/harness/save", "/api/harness/from-round") for req in requests)
    page.locator("#editor").fill("unsaved edits")
    page.click("#source-picker-button")
    page.fill("#source-search", "")
    page.locator('#source-picker-options [data-filter="candidate"]').click()
    page.locator('[data-source="fast"]').click()
    answer_discard(page, accept=False)
    expect(page.locator("#editor")).to_have_text("unsaved edits")
