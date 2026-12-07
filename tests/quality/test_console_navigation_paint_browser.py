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
            "/#/runs", "/launch.html", "/#/trace", "/#/version", "/submit.html", "/evidence.html",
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
        assert len(visits) == 1, visits
        browser.close()
