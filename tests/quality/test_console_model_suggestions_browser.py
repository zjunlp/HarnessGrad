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

        choose_option(page.locator("#f-method"), "gepa")
        editor = page.get_by_role("combobox", name="Editor model", exact=True)
        editor_list = page.get_by_role("listbox", name="Editor model", exact=True)
        expect(editor).to_have_attribute("placeholder", "editor-base")
        editor.click()
        expect(editor_list).to_have_css("background-color", panel)
        editor_list.get_by_role("option", name="editor-fast").click()
        expect(editor).to_have_value("editor-fast")
        expect(editor_list).to_be_hidden()
        editor.click()
        page.get_by_role("heading", name="Execution budget").click()
        expect(editor_list).to_be_hidden()
        browser.close()
