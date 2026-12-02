"""Browser checks for mobile geometry, workflow navigation and bookmarked routes."""
from pathlib import Path

import pytest

from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"
PAGES = ("/", "/#/trace", "/#/version", "/trace.html", "/harness.html",
         "/launch.html", "/submit.html", "/domain.html", "/evidence.html", "/evolve.html")


def test_shell_fits_mobile_in_both_languages():
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        try:
            for width in (320, 390):
                for language in ("en", "zh"):
                    context = browser.new_context(viewport={"width": width, "height": 800})
                    context.add_init_script(f"localStorage.setItem('hg.language', '{language}')")

                    def serve(route):
                        from urllib.parse import urlparse
                        path = urlparse(route.request.url).path
                        if path.startswith('/api/'):
                            body = '{"runs":[]}' if path == '/api/domain' else '{}'
                            route.fulfill(status=200, content_type='application/json', body=body)
                            return
                        file = static_path(path, root=STATIC)
                        if file is None:
                            route.fulfill(status=404, body='not found')
                            return
                        content_type = ('text/html' if file.suffix == '.html' else
                                        'text/css' if file.suffix == '.css' else
                                        'image/png' if file.suffix == '.png' else 'text/javascript')
                        route.fulfill(status=200, content_type=content_type, body=file.read_bytes())

                    context.route('**/*', serve)
                    page = context.new_page()
                    for path in PAGES:
                        page.goto('http://console.test' + path, wait_until='domcontentloaded')
                        page.locator('.sh-bar .sh-mode').first.wait_for()
                        result = page.evaluate('''() => {
                          const bar = document.querySelector('.sh-bar');
                          const logo = bar.querySelector('.sh-logo');
                          const toggle = bar.querySelector('#sidebar-toggle');
                          const modes = [...bar.querySelectorAll('.sh-mode')];
                          const fits = el => { const r = el.getBoundingClientRect();
                            return r.width > 0 && r.left >= -0.5 && r.right <= innerWidth + 0.5; };
                          const nav = document.querySelector('.side .nav-item');
                          const settings = document.querySelector('#shell-open-settings');
                          const expanded = toggle?.getAttribute('aria-expanded') === 'true';
                          return {bar: fits(bar), logo: fits(logo), modes: modes.map(fits), toggle: !!toggle && fits(toggle),
                            nav: !!nav && fits(nav) === expanded, settings: !!settings && fits(settings),
                            scrollWidth: document.documentElement.scrollWidth};
                        }''')
                        assert result['bar'] and result['logo'] and all(result['modes']) and result['toggle'] and result['nav'] and result['settings'], (width, language, path, result)
                        assert result['scrollWidth'] <= width, (width, language, path, result)
                        if path == "/domain.html":
                            playwright.expect(page.locator('#domain-goal')).to_be_visible()
                            start_label = "Start run" if language == "en" else "开始运行"
                            playwright.expect(page.get_by_role("button", name=start_label, exact=True)).to_be_visible()
                            playwright.expect(page.locator('textarea:visible')).to_have_count(1)
                            playwright.expect(page.locator('#domain-rules')).to_be_hidden()
                            playwright.expect(page.locator('#domain-config-file')).to_be_hidden()
                            sidebar_toggle = page.locator('#sidebar-toggle')
                            playwright.expect(sidebar_toggle).to_have_attribute('aria-expanded', 'false')
                            playwright.expect(page.locator('#sidebar')).to_be_hidden()
                            sidebar_toggle.click()
                            playwright.expect(sidebar_toggle).to_have_attribute('aria-expanded', 'true')
                            playwright.expect(page.locator('#sidebar')).to_be_visible()
                            sidebar_toggle.click()
                            playwright.expect(sidebar_toggle).to_have_attribute('aria-expanded', 'false')
                            playwright.expect(page.locator('#sidebar')).to_be_hidden()
                            page.locator('#domain-advanced summary').first.click()
                            playwright.expect(page.locator('#domain-rules')).to_be_visible()
                            page.locator('#domain-show-json').click()
                            playwright.expect(page.locator('#domain-config-file')).to_be_visible()
                    labels = (['Run experiments', 'Customize a harness'] if language == 'en'
                              else ['运行实验', '定制 Harness'])
                    heading = 'Test-time evolving' if language == 'en' else '测试时演化'
                    modes = page.locator('.sh-mode')
                    selected_mode = page.locator('.sh-mode[aria-pressed="true"]')
                    selected_link = page.locator('.side .nav-item[aria-current="page"]')

                    def expect_route(mode_label, href):
                        playwright.expect(selected_mode).to_have_text(mode_label)
                        playwright.expect(selected_link).to_have_attribute('href', href)

                    playwright.expect(modes).to_have_text(labels)

                    # The personal workspace opens inside Customize.
                    page.goto('http://console.test/evolve.html')
                    expect_route(labels[1], '/evolve.html')
                    playwright.expect(page.locator('h1')).to_have_text(heading)
                    for index, url in [(0, '/#/runs'), (1, '/domain.html')]:
                        page.get_by_role('button', name=labels[index], exact=True).click()
                        page.wait_for_url('http://console.test' + url)
                        expect_route(labels[index], url)

                    assert heading in page.locator('.side .sh-section').all_text_contents()
                    page.locator('#sidebar-toggle').click()
                    playwright.expect(page.locator('#sidebar')).to_be_visible()
                    for url in ['/harness.html?mode=build', '/evolve.html']:
                        page.locator(f'.side .nav-item[href="{url}"]').click()
                        page.wait_for_url('http://console.test' + url)
                        expect_route(labels[1], url)
                    playwright.expect(page.locator('.side .nav-item[href^="/evolve.html"]')).to_have_count(1)
                    page.locator('.main a[href="#local-quickstart"]').click()
                    quick_start = 'http://console.test/evolve.html#local-quickstart'
                    page.wait_for_url(quick_start)
                    expect_route(labels[1], '/evolve.html')
                    page.reload()
                    playwright.expect(page).to_have_url(quick_start)
                    assert page.locator('#local-quickstart').is_visible()
                    assert page.title() == 'HarnessGrad · ' + heading
                    expect_route(labels[1], '/evolve.html')
                    page.go_back()
                    playwright.expect(page).to_have_url('http://console.test/evolve.html')
                    expect_route(labels[1], '/evolve.html')

                    for old_url, active, mode in [
                        ('/harness.html?mode=build', '/harness.html?mode=build', 1),
                        ('/#/runs/example', '/#/runs', 0),
                        ('/#/harness/example/1', '/#/version', 0),
                        ('/#/trace?run=example&round=1', '/#/trace', 0),
                        ('/trace.html?run=example&round=1', '/#/trace', 0),
                    ]:
                        page.goto('http://console.test' + old_url)
                        expect_route(labels[mode], active)
                    context.close()
        finally:
            browser.close()
