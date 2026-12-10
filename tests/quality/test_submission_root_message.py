"""Submission setup failures report actionable text on the compiled page."""
from pathlib import Path
from urllib.parse import urlparse

import pytest

from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"


def test_scenario_root_configuration_error_is_actionable_and_escaped():
    detail = "configure HG_CONSOLE_SUBMISSIONS_ROOT outside the platform"
    attempted_origins = set()

    def serve(route):
        url = urlparse(route.request.url)
        attempted_origins.add(url.netloc)
        if url.netloc != "console.test":
            return route.abort()
        if url.path == "/api/scenarios":
            return route.fulfill(status=503, json={"error": {"code": "service-not-ready", "detail": detail}})
        if url.path.startswith("/api/"):
            return route.fulfill(json={})
        file = static_path(url.path, root=STATIC)
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        page = browser.new_page(locale="zh-CN", viewport={"width": 1440, "height": 900})
        page.route("**/*", serve)
        url = "http://console.test/submit.html?api=https%3A%2F%2Fother.invalid"
        page.goto(url)
        message = page.locator("#submit-global-error")
        expect = playwright.expect
        for text in ("HG_CONSOLE_SUBMISSIONS_ROOT=/tmp/hg-console-submissions", "重启服务", "平台目录之外", "持久"):
            expect(message).to_contain_text(text)
        assert "bwrap" not in message.inner_text()

        detail = 'specific & <unsafe> detail'
        page.goto(url)
        expect(message).to_contain_text(detail)
        assert message.locator("unsafe").count() == 0
        assert attempted_origins == {"console.test"}
        browser.close()
