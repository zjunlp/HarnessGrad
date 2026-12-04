"""Offline browser coverage of the shared Console preferences and desktop sidebar."""
from pathlib import Path
from urllib.parse import urlparse

import pytest

from console.uat.dropdowns import choose_option
from console.web.transport import static_path

playwright = pytest.importorskip('playwright.sync_api')
STATIC = Path(__file__).resolve().parents[2] / 'console' / 'static'
BASE = 'http://console.test'
PAGES = ['/', '/trace.html', '/submit.html', '/domain.html', '/harness.html', '/launch.html', '/plugins.html']


def serve_console(route):
    request = route.request
    url = urlparse(request.url)
    if url.netloc != 'console.test':
        return route.abort()
    if request.method != 'GET':
        return route.fulfill(status=405, body='blocked')
    path = url.path
    if path.startswith('/api/'):
        return route.fulfill(json={
            '/api/domain': {'runs': []},
            '/api/health': {'disk_free_gb': 42.5, 'running': [{'run_id': 'fixture-active', 'elapsed_s': 42}]},
            '/api/plugins': {'plugins': []},
        }.get(path, {}))
    file = static_path(path, root=STATIC)
    if file is None:
        return route.fulfill(status=404, body='not found')
    mime = {'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
            '.png': 'image/png'}.get(file.suffix, 'text/plain')
    return route.fulfill(status=200, content_type=mime, body=file.read_bytes())


@pytest.mark.parametrize('blocked', [True, False])
def test_storage_boundary(blocked):
    requests, errors = [], []
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        context = browser.new_context(locale='en-US')
        if blocked:
            context.add_init_script("Object.defineProperty(window, 'localStorage', {get() { throw new DOMException('Blocked', 'SecurityError'); }});")
        def serve(route):
            request = route.request
            requests.append((request.method, request.url))
            return serve_console(route)
        context.route('**/*', serve)
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        for path in PAGES:
            start = len(requests)
            page.goto(BASE + path)
            page.locator('#sidebar-toggle').wait_for()
            assert page.locator('.side .nav-item').count() > 0
            toggle = page.locator('#sidebar-toggle')
            if toggle.get_attribute('aria-expanded') == 'true':
                toggle.click()
            playwright.expect(page.locator('#sidebar')).to_have_css('width', '56px')
            playwright.expect(page.locator('#sidebar .nav-item[aria-current="page"]')).to_be_visible()
            settings = page.locator('.sh-bar #shell-open-settings')
            playwright.expect(settings).to_be_in_viewport()
            settings.click()
            playwright.expect(page.get_by_role('dialog', name='Settings')).to_be_visible()
            playwright.expect(page.locator('#sh-set-close')).to_be_focused()
            assert page.locator('#sh-language').is_visible()
            page.locator('#sh-theme [data-theme="dark"]').click()
            playwright.expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
            playwright.expect(page.locator('#sh-env')).to_have_attribute('data-state', 'ok')
            assert sum(urlparse(url).path == '/api/health' for _, url in requests[start:]) == 1
            if blocked:
                assert page.locator('#hg-storage-warning').is_visible()
                choose_option(page.locator('#sh-language'), 'zh')
                page.locator('#sh-language-apply').click()
                playwright.expect(page.locator('html')).to_have_attribute('lang', 'zh-CN')
                playwright.expect(page.locator('#hg-storage-warning')).to_contain_text('浏览器存储不可用')
        if not blocked:
            page.reload()
            playwright.expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
            page.locator('#shell-open-settings').click()
            page.get_by_role('button', name='High contrast', exact=True).click()
            page.get_by_role('button', name='Compact', exact=True).click()
            playwright.expect(page.locator('html')).to_have_attribute('data-theme', 'ink')
            playwright.expect(page.locator('html')).to_have_attribute('data-density', 'compact')
            page.reload()
            playwright.expect(page.locator('html')).to_have_attribute('data-theme', 'ink')
            playwright.expect(page.locator('html')).to_have_attribute('data-density', 'compact')
            page.goto(BASE + '/domain.html')
            draft = page.locator('#domain-goal')
            draft.fill('A draft that must survive the language switch')
            header = page.locator('.sh-bar').element_handle()
            page.locator('#shell-open-settings').click()
            choose_option(page.locator('#sh-language'), 'zh')
            playwright.expect(page.locator('html')).to_have_attribute('lang', 'en')
            page.locator('#sh-language-cancel').click()
            playwright.expect(page.locator('#sh-language')).to_have_attribute('value', 'auto')
            playwright.expect(page.locator('#sh-language')).to_be_focused()
            playwright.expect(page.locator('#sh-language-apply')).to_be_hidden()
            page.keyboard.press('Escape')
            playwright.expect(page.get_by_role('dialog')).to_be_hidden()
            playwright.expect(page.locator('#shell-open-settings')).to_be_focused()
            page.locator('#shell-open-settings').press('Enter')
            page.locator('#sidebar-toggle').evaluate('button => button.focus()')
            playwright.expect(page.locator('#sh-set-close')).to_be_focused()
            for _ in range(12):
                page.keyboard.press('Tab')
                assert page.evaluate("document.activeElement === document.body || !!document.activeElement.closest('#sh-set')")
            choose_option(page.locator('#sh-language'), 'zh')
            page.locator('#sh-language-apply').click()
            page.wait_for_function("document.documentElement.lang === 'zh-CN'")
            playwright.expect(draft).to_have_value('A draft that must survive the language switch')
            assert page.locator('.sh-bar').evaluate('(node, original) => node === original', header)
            page.reload()
            playwright.expect(page.locator('html')).to_have_attribute('lang', 'zh-CN')
        assert not errors, errors
        assert all(method == 'GET' for method, _ in requests)
        context.close()
        browser.close()


def test_settings_tabs_are_stable_while_models_load_and_preserve_drafts():
    expect = playwright.expect
    settings_url = BASE + '/api/settings'
    response = {'assistant': {'base_url': 'http://127.0.0.1:8001/v1', 'model': 'saved-model', 'api_key_set': True}}
    delayed = []
    requests = 0

    def serve(route):
        nonlocal requests
        if route.request.url == settings_url and route.request.method == 'GET':
            delayed.append(route)
            requests += 1
            return
        return serve_console(route)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        context = browser.new_context(locale='en-US', viewport={'width': 1440, 'height': 900}, reduced_motion='reduce')
        context.route('**/*', serve)
        page = context.new_page()
        try:
            page.goto(BASE + '/')
            gear = page.locator('#shell-open-settings')
            gear.click()
            dialog = page.locator('#sh-set')
            nav = dialog.locator('#sh-set-nav')
            general = nav.locator('[data-section="general"]')
            models = nav.locator('[data-section="models"]')
            language = dialog.locator('#sh-language')
            model = dialog.locator('#sh-assistant-model')
            url = dialog.locator('#sh-assistant-url')
            key = dialog.locator('#sh-assistant-key')
            controls = [url, model, key, dialog.locator('[data-probe="assistant"]'), dialog.locator('#sh-save')]

            def geometry():
                return page.locator('#sh-set, #sh-set-nav, #sh-set-nav button').evaluate_all(
                    '''elements => elements.flatMap(element => {
                        const { x, y, width, height } = element.getBoundingClientRect();
                        return [x, y, width, height];
                    })'''
                )

            expect(language).to_be_visible()
            first_geometry = geometry()
            assert requests == 0
            with page.expect_request(settings_url):
                models.click()
            expect(models).to_have_attribute('aria-current', 'page')
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            for control in controls:
                expect(control).to_be_visible()
                expect(control).to_be_disabled()

            general.click()
            expect(language).to_be_visible()
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            choose_option(language, 'zh')
            models.click()
            expect(model).to_be_disabled()
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            assert requests == 1
            delayed.pop(0).fulfill(json=response)
            expect(model).to_have_value('saved-model')
            for control in controls:
                expect(control).to_be_enabled()
            assert geometry() == pytest.approx(first_geometry, abs=0.5)

            url.fill('http://127.0.0.1:9000/v1')
            model.fill('draft-model')
            key.fill('synthetic-unsaved-key')
            general.click()
            expect(language).to_have_attribute('value', 'zh')
            expect(page.locator('html')).to_have_attribute('lang', 'en')
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            models.click()
            expect(url).to_have_value('http://127.0.0.1:9000/v1')
            expect(model).to_have_value('draft-model')
            expect(key).to_have_value('synthetic-unsaved-key')
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            assert requests == 1

            page.locator('#sh-set-close').click()
            expect(dialog).to_be_hidden()
            gear.click()
            expect(language).to_have_attribute('value', 'auto')
            assert requests == 1
            with page.expect_request(settings_url):
                models.click()
            expect(model).to_be_disabled()
            assert requests == 2
            delayed.pop(0).fulfill(json=response)
            expect(model).to_have_value('saved-model')
            expect(key).to_have_value('')
        finally:
            for route in delayed:
                route.abort()
            context.close()
            browser.close()


def test_desktop_sidebar_persists_and_keeps_the_current_route():
    expect = playwright.expect
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        context = browser.new_context(locale='en-US', viewport={'width': 1440, 'height': 900}, reduced_motion='reduce')
        context.route('**/*', serve_console)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        brand = page.locator('.sh-sidebar-header')
        logo = brand.locator('.sh-logo')
        toggle = page.locator('#sidebar-toggle')
        sidebar = page.locator('#sidebar')
        resize = page.locator('.app #sh-resize')
        active = page.locator('#sidebar .nav-item[aria-current="page"]')
        routes = [
            ('/trace.html?run=example&round=1', '/#/trace'),
            ('/harness.html', '/harness.html'),
            ('/launch.html', '/launch.html'),
            ('/submit.html', '/submit.html'),
            ('/evidence.html', '/evidence.html'),
            ('/domain.html', '/domain.html'),
            ('/harness.html?mode=build&candidate=fixture', '/harness.html'),
            ('/plugins.html', '/plugins.html'),
            ('/evolve.html', '/evolve.html'),
        ]
        quick_start = BASE + '/evolve.html#local-quickstart'

        def right(box):
            return box['x'] + box['width']

        def center_y(box):
            return box['y'] + box['height'] / 2

        def anchor(box):
            return box['x'], center_y(box)

        def expect_sidebar(href, *, expanded, label=None):
            expect(toggle).to_have_count(1)
            expect(toggle).to_be_visible()
            expect(toggle).to_have_attribute('aria-controls', 'sidebar')
            expect(toggle).to_have_attribute('aria-expanded', str(expanded).lower())
            expect(toggle).to_have_accessible_name(label or ('Close sidebar' if expanded else 'Open sidebar'))
            expect(active).to_have_count(1)
            expect(active).to_have_attribute('href', href)
            expect(sidebar).to_be_visible()
            expect(active).to_be_visible()
            expect(brand.locator(':scope > .sh-logo:first-child + #sidebar-toggle')).to_have_count(1)
            expect(logo).to_have_attribute('href', '/#/runs')
            strip = brand.bounding_box()
            control = toggle.bounding_box()
            mark = logo.bounding_box()
            inset = brand.evaluate("""element => {
                const style = getComputedStyle(element);
                return {
                    left: parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
                    right: parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth),
                };
            }""")
            assert center_y(control) == pytest.approx(center_y(mark), abs=2)
            assert mark['x'] - strip['x'] == pytest.approx(inset['left'], abs=1)
            if expanded:
                expect(resize).to_be_visible()
                boundary = right(sidebar.bounding_box())
                separator = resize.bounding_box()
                assert right(strip) == pytest.approx(boundary, abs=1)
                assert separator['x'] + separator['width'] / 2 == pytest.approx(boundary, abs=1)
                assert right(mark) <= control['x'] + 1
                assert boundary - right(control) == pytest.approx(inset['right'], abs=1)
            else:
                expect(resize).to_be_hidden()
                expect(sidebar).to_have_css('width', '56px')
                assert active.get_attribute('aria-label')
                assert control['x'] >= right(sidebar.bounding_box()) - 1
                page.wait_for_function("""() => {
                    const app = document.querySelector('.app').getBoundingClientRect();
                    const main = document.querySelector('.app .main').getBoundingClientRect();
                    const rail = document.querySelector('#sidebar').getBoundingClientRect();
                    return Math.abs(rail.left - app.left) <= 1 && Math.abs(main.left - rail.right) <= 1
                        && Math.abs(main.right - app.right) <= 1;
                }""")

        try:
            page.goto(BASE + '/')
            expect_sidebar('/#/runs', expanded=True)
            expect(sidebar.locator('.sh-section')).to_have_text(['Experiments & evaluation', 'Customize Harness'])
            expect(sidebar.locator('.nav-item[href^="/harness.html"]')).to_have_count(1)
            live = sidebar.locator('.side-status #live')
            expect(live.locator('a[href="/#/runs/fixture-active"]')).to_be_visible()
            live_box = live.bounding_box()
            resources = sidebar.locator('.side-resources')
            expect(resources).to_have_css('border-top-width', '1px')
            expect(resources.locator('#live')).to_have_count(0)
            assert live_box['y'] + live_box['height'] < resources.bounding_box()['y']
            expect(sidebar.locator('#status-disk')).to_have_count(0)
            expect(resize).to_have_attribute('role', 'separator')
            expect(resize).to_have_attribute('aria-valuenow', '248')
            assert sidebar.bounding_box()['width'] == pytest.approx(248, abs=1)
            header = page.locator('.sh-bar').bounding_box()
            assert resize.bounding_box()['y'] >= header['y'] + header['height'] - 1

            control = toggle.element_handle()
            control_y = center_y(toggle.bounding_box())
            brand_anchor = anchor(logo.bounding_box())
            logo.focus()
            page.keyboard.press('Tab')
            expect(toggle).to_be_focused()
            page.keyboard.press('Enter')
            expect_sidebar('/#/runs', expanded=False)
            expect(toggle).to_be_focused()
            assert toggle.evaluate('(node, original) => node === original', control)
            assert center_y(toggle.bounding_box()) == pytest.approx(control_y, abs=1)
            assert anchor(logo.bounding_box()) == pytest.approx(brand_anchor, abs=1)
            assert page.evaluate("localStorage.getItem('hg.sidebar')") == 'collapsed'

            for url, href in routes:
                page.goto(BASE + url)
                expect_sidebar(href, expanded=False)
            page.goto(quick_start)
            expect_sidebar('/evolve.html', expanded=False)
            page.reload()
            expect(page).to_have_url(quick_start)
            expect_sidebar('/evolve.html', expanded=False)
            page.go_back()
            expect(page).to_have_url(BASE + '/evolve.html')
            expect_sidebar('/evolve.html', expanded=False)

            control = toggle.element_handle()
            control_y = center_y(toggle.bounding_box())
            brand_anchor = anchor(logo.bounding_box())
            toggle.press('Space')
            expect_sidebar('/evolve.html', expanded=True)
            expect(toggle).to_be_focused()
            assert toggle.evaluate('(node, original) => node === original', control)
            assert center_y(toggle.bounding_box()) == pytest.approx(control_y, abs=1)
            assert anchor(logo.bounding_box()) == pytest.approx(brand_anchor, abs=1)
            assert page.evaluate("localStorage.getItem('hg.sidebar')") == 'expanded'
            resize.press('ArrowRight')
            width = int(resize.get_attribute('aria-valuenow'))
            assert 248 < width <= 460
            expect_sidebar('/evolve.html', expanded=True)
            resize.press('Shift+ArrowLeft')
            expect(resize).to_have_attribute('aria-valuenow', str(width))

            separator = resize.bounding_box()
            x = separator['x'] + separator['width'] / 2
            y = center_y(separator)
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x + 48, y, steps=4)
            page.mouse.up()
            new_width = int(resize.get_attribute('aria-valuenow'))
            assert width < new_width <= 460
            width = new_width
            expect_sidebar('/evolve.html', expanded=True)
            assert page.evaluate("Number(localStorage.getItem('hg.side'))") == width
            page.locator('#sidebar .nav-item[href="/domain.html"]').click()
            expect_sidebar('/domain.html', expanded=True)
            page.reload()
            expect_sidebar('/domain.html', expanded=True)
            expect(resize).to_have_attribute('aria-valuenow', str(width))
            assert sidebar.bounding_box()['width'] == pytest.approx(width, abs=1)

            for url, href in routes:
                page.goto(BASE + url)
                expect_sidebar(href, expanded=True)
            personal = sidebar.locator('.nav-item[href^="/evolve.html"]')
            expect(personal).to_have_count(1)
            expect(personal).to_have_text('Personal workspace')
            page.locator('.main a[href="#local-quickstart"]').click()
            expect(page).to_have_url(quick_start)
            expect(page.locator('#local-quickstart')).to_be_in_viewport()
            expect_sidebar('/evolve.html', expanded=True)
            expect(resize).to_have_attribute('aria-valuenow', str(width))
            resize.press('ArrowLeft')
            assert int(resize.get_attribute('aria-valuenow')) < width
            expect_sidebar('/evolve.html', expanded=True)

            page.goto(BASE + '/#/runs')
            trace_link = sidebar.locator('.nav-item[href="/#/trace"]')
            trace_link.press('Enter')
            expect_sidebar('/#/trace', expanded=True)
            expect(trace_link).to_be_focused()
            page.go_back()
            expect_sidebar('/#/runs', expanded=True)
            page.keyboard.press('Control+k')
            palette = page.get_by_role('dialog', name='Go to page')
            search = palette.get_by_role('searchbox')
            expect(search).to_be_focused()
            expect(palette.locator('.command-group .sh-section')).to_have_text([
                'Experiments & evaluation', 'Customize Harness', 'Workspaces', 'Appearance and navigation',
            ])
            palette_position = palette.bounding_box()
            search_position = search.bounding_box()
            search.fill('Domain workflow')
            expect(palette.get_by_role('button', name='Domain workflow')).to_be_visible()
            assert palette.bounding_box() == pytest.approx(palette_position, abs=0.5)
            assert search.bounding_box() == pytest.approx(search_position, abs=0.5)
            search.fill('not a page name')
            expect(palette.get_by_role('status')).to_have_text('No matching pages.')
            assert palette.bounding_box() == pytest.approx(palette_position, abs=0.5)
            assert search.bounding_box() == pytest.approx(search_position, abs=0.5)
            search.fill('.html')
            expect(palette.get_by_role('button', name='Launch experiment', exact=True)).to_have_attribute('data-active', 'true')
            search.press('ArrowDown')
            expect(palette.get_by_role('button', name='Evaluate', exact=True)).to_have_attribute('data-active', 'true')
            search.fill('Personal workspace')
            expect(palette.get_by_role('button', name='Personal workspace', exact=True)).to_be_visible()
            search.fill('Edit Harness')
            expect(palette.get_by_role('button', name='Edit Harness', exact=True)).to_have_attribute('data-active', 'true')
            search.press('Enter')
            expect(palette).to_be_hidden()
            expect_sidebar('/harness.html', expanded=True)
            page.goto(BASE + '/#/harness/example/1')
            expect_sidebar('/#/version', expanded=True)

            for saved, boundary, key in [('100', '180', 'ArrowLeft'), ('600', '460', 'ArrowRight')]:
                page.evaluate("(value) => localStorage.setItem('hg.side', value)", saved)
                page.reload()
                expect(resize).to_have_attribute('aria-valuenow', boundary)
                resize.press(key)
                expect(resize).to_have_attribute('aria-valuenow', boundary)
                expect_sidebar('/#/version', expanded=True)

            page.evaluate("localStorage.setItem('hg.language', 'zh')")
            page.goto(BASE + '/domain.html')
            expect_sidebar('/domain.html', expanded=True, label='收起侧栏')
            toggle.click()
            expect_sidebar('/domain.html', expanded=False, label='展开侧栏')
            page.goto(BASE + '/personal.html')
            expect(page.locator('.sh-bar, #sidebar-toggle')).to_have_count(0)
            assert not errors, errors
        finally:
            context.close()
            browser.close()


def test_shell_shortcuts_keep_the_draft_and_sidebar_preference():
    expect = playwright.expect
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        context = browser.new_context(locale='en-US', viewport={'width': 1440, 'height': 900})
        context.route('**/*', serve_console)
        page = context.new_page()
        try:
            page.goto(BASE + '/domain.html')
            shell = page.locator('.console-shell')
            sidebar = page.locator('#sidebar')
            toggle = page.get_by_role('button', name='Close sidebar')
            goal = page.locator('#domain-goal')
            focus_exit = page.locator('#shell-exit-focus')
            shortcuts = page.get_by_role('dialog', name='Keyboard shortcuts')

            goal.focus()
            goal.press('[')
            goal.press('?')
            expect(goal).to_have_value('[?')
            expect(toggle).to_have_attribute('aria-expanded', 'true')
            expect(shortcuts).to_be_hidden()

            toggle.focus()
            page.keyboard.press('?')
            expect(shortcuts).to_be_visible()
            page.keyboard.press('Escape')
            expect(shortcuts).to_be_hidden()
            expect(toggle).to_be_focused()
            page.keyboard.press('[')
            expect(sidebar).to_have_css('width', '56px')
            domain = sidebar.get_by_role('link', name='Domain workflow')
            expect(domain).to_have_attribute('aria-current', 'page')
            domain.focus()
            expect(page.locator('.sh-rail-label')).to_have_text('Domain workflow')
            assert page.evaluate("localStorage.getItem('hg.sidebar')") == 'collapsed'

            goal.focus()
            expect(page.locator('.sh-rail-label')).to_be_hidden()
            page.keyboard.press('Control+k')
            palette = page.get_by_role('dialog', name='Go to page')
            search = palette.get_by_role('searchbox')
            expect(search).to_be_focused()
            search.fill('Toggle light or dark theme')
            search.press('Enter')
            expect(palette).to_be_hidden()
            expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
            expect(goal).to_be_focused()

            page.keyboard.press('Control+Shift+Backslash')
            expect(shell).to_have_attribute('data-focus-mode', 'true')
            expect(focus_exit).to_be_focused()
            expect(sidebar).to_be_hidden()
            expect(goal).to_have_value('[?')
            page.keyboard.press('Escape')
            expect(focus_exit).to_be_hidden()
            expect(goal).to_be_focused()
            expect(sidebar).to_have_css('width', '56px')
            assert page.evaluate("localStorage.getItem('hg.sidebar')") == 'collapsed'

            page.keyboard.press('Control+Shift+Backslash')
            expect(focus_exit).to_be_visible()
            page.reload()
            expect(focus_exit).to_be_hidden()
            expect(sidebar).to_have_css('width', '56px')
        finally:
            context.close()
            browser.close()
