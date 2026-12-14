"""Offline desktop regression for the persistent Console shell."""
from pathlib import Path
from urllib.parse import urlparse

import pytest

from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"
BASE = "http://console.test"


def test_navigation_keeps_one_document_and_sidebar():
    hold_scripts = False
    deferred = []

    def serve(route):
        url = urlparse(route.request.url)
        if url.netloc != "console.test" or route.request.method != "GET":
            return route.abort()
        if url.path == "/api/domain":
            return route.fulfill(json={"runs": []})
        if url.path == "/api/domain/base-harnesses":
            return route.fulfill(json={"harnesses": ["codex"], "installations": {"codex": {
                "default_mode": "fixed", "modes": {"fixed": [
                    {"version": "0.175.0", "adapter_version": "0.7.0", "verified": True},
                ]},
            }}})
        if url.path.startswith("/api/"):
            return route.fulfill(json={})
        file = static_path(url.path, root=STATIC)
        if hold_scripts and file and file.suffix == ".js":
            deferred.append((route, file))
            return
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        context = browser.new_context(locale="zh-CN", viewport={"width": 1440, "height": 900})
        context.add_init_script("""
            localStorage.setItem('hg.theme', 'dark');
            localStorage.setItem('hg.language', 'zh');
            localStorage.setItem('hg.sidebar', 'collapsed');
        """)
        context.route("**/*", serve)
        page = context.new_page()
        visits = []
        page.on("request", lambda request: visits.append(request.url) if request.resource_type == "document" else None)
        expect = playwright.expect
        page.goto(BASE + "/#/runs")
        expect(page.get_by_role("heading", name="实验", exact=True)).to_be_visible()
        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        bar = page.locator(".sh-bar")
        bar.evaluate("element => { element.dataset.testContinuity = 'persistent'; }")
        sidebar = page.locator("#sidebar")
        expect(sidebar).to_have_css("width", "56px")
        links = sidebar.locator(".nav-item")
        expected_links = [
            "/#/runs", "/launch.html", "/#/trace", "/#/version", "/evidence.html",
            "/domain.html", "/plugins.html", "/harness.html", "/evolve.html",
        ]
        assert links.evaluate_all("nodes => nodes.map(node => node.getAttribute('href'))") == expected_links
        active = sidebar.locator('.nav-item[aria-current="page"]')

        def go_to_page(label):
            page.keyboard.press("Control+k")
            palette = page.get_by_role("dialog", name="搜索页面和命令")
            expect(palette.get_by_role("searchbox")).to_be_focused()
            palette.get_by_role("button", name=label, exact=True).click()

        hold_scripts = True
        try:
            go_to_page("领域定制")
            expect(page.get_by_role("heading", name="领域定制流程", exact=True)).to_be_visible(timeout=3000)
            expect(page.locator("#domain-goal")).to_be_visible()
        finally:
            hold_scripts = False
            for route, file in deferred:
                route.fulfill(path=file)
        expect(page.locator("#sidebar-toggle")).to_have_attribute("aria-expanded", "false")
        expect(sidebar).to_have_css("width", "56px")
        expect(active).to_have_attribute("href", "/domain.html")
        assert links.evaluate_all("nodes => nodes.map(node => node.getAttribute('href'))") == expected_links
        expect(bar).to_have_attribute("data-test-continuity", "persistent")

        go_to_page("实验")
        expect(page.get_by_role("heading", name="实验", exact=True)).to_be_visible()
        expect(active).to_have_attribute("href", "/#/runs")
        expect(bar).to_have_attribute("data-test-continuity", "persistent")
        page.go_back()
        expect(page.locator("#domain-goal")).to_be_visible()
        # Let the history traversal settle before checking a fresh sidebar click.
        page.wait_for_function("!document.documentElement.dataset.viewMotion && !document.querySelector('dialog[open]')")
        first_paint = page.evaluate("""async () => {
            const main = document.querySelector('#console-main');
            const open = href => document.querySelector('#sidebar a[href="' + href + '"]').click();
            open('/#/runs');
            await new Promise(requestAnimationFrame);
            return {
                runs: Boolean(main.querySelector('#view-runs')),
                previous: Boolean(main.querySelector('#domain-goal')),
                transition: document.documentElement.dataset.viewMotion ?? null,
            };
        }""")
        assert first_paint == {"runs": True, "previous": False, "transition": None}
        page.evaluate("""() => {
            for (const href of ['/domain.html', '/#/runs', '/domain.html']) {
                document.querySelector('#sidebar a[href="' + href + '"]').click();
            }
        }""")
        expect(active).to_have_attribute("href", "/domain.html")
        expect(page.locator("#domain-goal")).to_be_visible()
        expect(page.locator("#view-runs")).to_have_count(0)
        page.go_back()
        expect(active).to_have_attribute("href", "/#/runs")
        page.go_forward()
        expect(page.locator("#domain-goal")).to_be_visible()
        expect(bar).to_have_attribute("data-test-continuity", "persistent")
        expect(page).to_have_title("HarnessGrad · 领域定制")
        # Same-document navigation, including a locale change on the current page.
        for language in ("zh", "en"):
            if language == "en":
                page.click("#shell-toggle-language")
                expect(page).to_have_title("HarnessGrad · Personal workspace")
            for href in expected_links:
                link = sidebar.locator(f'.nav-item[href="{href}"]')
                link.click()
                expect(active).to_have_attribute("href", href)
                expect(page).to_have_title("HarnessGrad · " + link.get_attribute("aria-label"))
        assert len(visits) == 1, visits
        browser.close()
