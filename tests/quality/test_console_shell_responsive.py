"""Browser checks for mobile geometry, workflow navigation and bookmarked routes."""
from pathlib import Path

import pytest

from console.web.transport import static_path
from test_console_plugins_browser import STANDALONE_LIBRARY
from test_console_theme_browser import CUSTOMIZATION_SETTINGS, CUSTOMIZATION_STATUS

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"
PAGES = ("/", "/#/trace", "/#/version", "/trace.html", "/harness.html",
         "/launch.html", "/submit.html", "/domain.html", "/evidence.html", "/evolve.html", "/plugins.html", STANDALONE_LIBRARY)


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
                            route.fulfill(json={
                                '/api/customization/status': CUSTOMIZATION_STATUS,
                                '/api/customization/settings': CUSTOMIZATION_SETTINGS,
                                '/api/customization/runs': [],
                                '/api/customization/catalog': [],
                                '/api/launch/form': {'datasets': [{'name': 'demo'}], 'harnesses': ['loop']},
                                '/api/plugins': {'plugins': []},
                            }.get(path, {}))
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
                        page.locator('.sh-bar #shell-open-commands').wait_for()
                        result = page.evaluate('''() => {
                          const bar = document.querySelector('.sh-bar');
                          const logo = bar.querySelector('.sh-logo');
                          const toggle = bar.querySelector('#sidebar-toggle');
                          const commands = bar.querySelector('#shell-open-commands');
                          const fits = el => { const r = el.getBoundingClientRect();
                            return r.width > 0 && r.left >= -0.5 && r.right <= innerWidth + 0.5; };
                          const nav = document.querySelector('.side .nav-item');
                          const settings = document.querySelector('#shell-open-settings');
                          const expanded = toggle?.getAttribute('aria-expanded') === 'true';
                          return {bar: fits(bar), logo: fits(logo), commands: fits(commands), toggle: !!toggle && fits(toggle),
                            nav: !!nav && fits(nav) === expanded, settings: !!settings && fits(settings),
                            scrollWidth: document.documentElement.scrollWidth};
                        }''')
                        assert result['bar'] and result['logo'] and result['commands'] and result['toggle'] and result['nav'] and result['settings'], (width, language, path, result)
                        assert result['scrollWidth'] <= width, (width, language, path, result)
                        if path == "/domain.html":
                            playwright.expect(page.locator('#customization-goal')).to_be_visible()
                            start_label = "Start customization" if language == "en" else "开始定制"
                            playwright.expect(page.get_by_role("button", name=start_label, exact=True)).to_be_visible()
                            playwright.expect(page.locator('#customization-create').get_by_role('textbox')).to_have_count(1)
                            sidebar_toggle = page.locator('#sidebar-toggle')
                            playwright.expect(sidebar_toggle).to_have_attribute('aria-expanded', 'false')
                            playwright.expect(page.locator('#sidebar')).to_be_hidden()
                            sidebar_toggle.click()
                            playwright.expect(sidebar_toggle).to_have_attribute('aria-expanded', 'true')
                            playwright.expect(page.locator('#sidebar')).to_be_visible()
                            sidebar_toggle.click()
                            playwright.expect(sidebar_toggle).to_have_attribute('aria-expanded', 'false')
                            playwright.expect(page.locator('#sidebar')).to_be_hidden()
                            page.locator('#customization-environment-trigger').click()
                            settings = page.locator('#customization-settings')
                            playwright.expect(settings).to_be_visible()
                            settings.locator('#customization-settings-tab-network').click()
                            online = settings.locator('#customization-settings-enabled')
                            playwright.expect(online).to_be_visible()
                            playwright.expect(online).not_to_be_checked()
                            assert settings.evaluate('panel => panel.scrollWidth <= panel.clientWidth + 1')
                            page.keyboard.press('Escape')
                            playwright.expect(settings).to_be_hidden()
                    sections = (['Experiments & evaluation', 'Harness'] if language == 'en'
                                else ['实验与评测', 'Harness'])
                    heading = 'Personal workspace' if language == 'en' else '个人工作台'
                    selected_link = page.locator('.side .nav-item[aria-current="page"]')
                    section_titles = page.locator('.side .sh-section')

                    def expect_route(href):
                        playwright.expect(selected_link).to_have_count(1)
                        playwright.expect(selected_link).to_have_attribute('href', href)
                        playwright.expect(section_titles).to_have_text(sections)

                    page.goto('http://console.test/evolve.html')
                    expect_route('/evolve.html')
                    playwright.expect(page.locator('h1')).to_have_text(heading)
                    page.locator('#sidebar-toggle').click()
                    playwright.expect(page.locator('#sidebar')).to_be_visible()
                    for url in ['/#/runs', '/domain.html', '/harness.html', '/evolve.html']:
                        page.locator(f'.side .nav-item[href="{url}"]').click()
                        page.wait_for_url('http://console.test' + url)
                        expect_route(url)
                    playwright.expect(page.locator('.side .nav-item[href^="/evolve.html"]')).to_have_count(1)
                    playwright.expect(page.locator('.side .nav-item[href^="/harness.html"]')).to_have_count(1)
                    page.locator('#sidebar-toggle').click()
                    playwright.expect(page.locator('#sidebar')).to_be_hidden()
                    page.locator('.main a[href="#local-quickstart"]').click()
                    quick_start = 'http://console.test/evolve.html#local-quickstart'
                    page.wait_for_url(quick_start)
                    expect_route('/evolve.html')
                    page.reload()
                    playwright.expect(page).to_have_url(quick_start)
                    assert page.locator('#local-quickstart').is_visible()
                    assert page.title() == 'HarnessGrad · ' + heading
                    expect_route('/evolve.html')
                    page.go_back()
                    playwright.expect(page).to_have_url('http://console.test/evolve.html')
                    expect_route('/evolve.html')

                    for old_url, active in [
                        ('/harness.html?mode=build', '/harness.html'),
                        ('/#/runs/example', '/#/runs'),
                        ('/#/harness/example/1', '/#/version'),
                        ('/#/trace?run=example&round=1', '/#/trace'),
                        ('/trace.html?run=example&round=1', '/#/trace'),
                    ]:
                        page.goto('http://console.test' + old_url)
                        expect_route(active)
                    context.close()
        finally:
            browser.close()
