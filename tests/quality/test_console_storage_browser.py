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
                playwright.expect(page.locator('html')).to_have_attribute('lang', 'zh-CN')
                playwright.expect(page.locator('#hg-storage-warning')).to_contain_text('浏览器存储不可用')
        if not blocked:
            page.reload()
            playwright.expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
            page.locator('#shell-open-settings').click()
            high_contrast = page.locator('#sh-theme').get_by_role('button', name='High contrast', exact=True)
            compact = page.locator('#sh-density').get_by_role('button', name='Compact', exact=True)
            high_contrast.press('Enter')
            compact.press('Space')
            playwright.expect(high_contrast).to_have_attribute('aria-pressed', 'true')
            playwright.expect(compact).to_have_attribute('aria-pressed', 'true')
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
            language = page.locator('#sh-language')
            language.press('End')
            page.keyboard.press('Escape')
            playwright.expect(language).to_have_attribute('value', 'auto')
            playwright.expect(language).to_be_focused()
            page.keyboard.press('Escape')
            playwright.expect(page.get_by_role('dialog')).to_be_hidden()
            playwright.expect(page.locator('#shell-open-settings')).to_be_focused()
            page.locator('#shell-open-settings').press('Enter')
            page.locator('#sidebar-toggle').evaluate('button => button.focus()')
            playwright.expect(page.locator('#sh-set-close')).to_be_focused()
            for _ in range(12):
                page.keyboard.press('Tab')
                assert page.evaluate("document.activeElement === document.body || !!document.activeElement.closest('#sh-set')")
            language.press('End')
            language.press('Enter')
            playwright.expect(page.locator('html')).to_have_attribute('lang', 'zh-CN')
            playwright.expect(page.get_by_role('dialog', name='设置')).to_be_visible()
            playwright.expect(language).to_be_focused()
            playwright.expect(draft).to_have_text('A draft that must survive the language switch')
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
        context = browser.new_context(locale='en-US', viewport={'width': 1280, 'height': 900}, reduced_motion='reduce')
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
            edit_harness = dialog.locator('[aria-controls="sh-model-assistant"]')
            language = dialog.locator('#sh-language')
            general_hints = dialog.locator('.settings__label span')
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
            expect(general_hints).to_have_count(4)
            assert all('.' not in hint for hint in general_hints.all_text_contents())
            expect(dialog).to_have_css('height', '600px')
            expect(dialog).to_have_css('width', '820px')
            first_geometry = geometry()
            assert requests == 0
            with page.expect_request(settings_url):
                models.click()
            expect(models).to_have_attribute('aria-current', 'page')
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            expect(dialog.get_by_role('button', name='Customize Harness', exact=True)).to_have_attribute('aria-pressed', 'true')
            expect(dialog.locator('#sh-model-customization .feedback-skeleton')).to_be_visible()
            edit_harness.click()
            for control in controls:
                expect(control).to_be_visible()
                expect(control).to_be_disabled()

            general.click()
            expect(language).to_be_visible()
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            choose_option(language, 'zh')
            expect(page.locator('html')).to_have_attribute('lang', 'zh-CN')
            assert all('。' not in hint for hint in general_hints.all_text_contents())
            appearance = dialog.get_by_text('跟随系统切换深浅色', exact=True)
            expect(appearance).to_be_visible()
            assert appearance.evaluate("""hint => {
                const range = document.createRange();
                range.selectNodeContents(hint);
                return range.getClientRects().length;
            }""") == 1
            models.click()
            expect(model).to_be_disabled()
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            assert requests == 1
            delayed.pop(0).fulfill(status=503, json={'error': 'unavailable'})
            expect(dialog.locator('#sh-assistant-state')).to_have_text('无法载入模型设置。')
            with page.expect_request(settings_url):
                dialog.get_by_role('button', name='重试', exact=True).click()
            assert requests == 2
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
            choose_option(language, 'auto')
            expect(page.locator('html')).to_have_attribute('lang', 'en')
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            models.click()
            expect(url).to_have_value('http://127.0.0.1:9000/v1')
            expect(model).to_have_value('draft-model')
            expect(key).to_have_value('synthetic-unsaved-key')
            assert geometry() == pytest.approx(first_geometry, abs=0.5)
            assert requests == 2

            page.locator('#sh-set-close').click()
            expect(dialog).to_be_hidden()
            with page.expect_request(settings_url):
                gear.click()
            expect(models).to_have_attribute('aria-current', 'page')
            assert requests == 3
            expect(model).to_have_value('saved-model')
            expect(key).to_have_value('')
            expect(model).to_be_disabled()
            delayed.pop(0).fulfill(json={'assistant': {**response['assistant'], 'model': 'updated-model'}})
            expect(model).to_have_value('updated-model')
            expect(model).to_be_enabled()
        finally:
            for route in delayed:
                route.abort()
            context.close()
            browser.close()


def test_network_settings_save_and_clear_a_single_proxy_address():
    setting = 'customization_web_proxy'
    settings_url = BASE + '/api/settings'
    inherited = {'url': 'http://server-proxy.example:8080'}
    writes = []
    saved = None
    reads = 0

    def serve(route):
        nonlocal reads, saved
        if route.request.url == settings_url:
            if route.request.method == 'POST':
                payload = route.request.post_data_json
                writes.append(payload)
                saved = payload[setting]
            else:
                reads += 1
            return route.fulfill(json={setting: inherited if saved is None else saved})
        return serve_console(route)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(locale='en-US', viewport={'width': 1440, 'height': 900})
        try:
            page.route('**/*', serve)
            page.goto(BASE + '/')
            page.locator('#shell-open-settings').click()
            dialog = page.get_by_role('dialog', name='Settings')
            nav = dialog.get_by_role('navigation', name='Settings sections')
            playwright.expect(nav.get_by_role('button')).to_have_count(2)
            models = nav.get_by_role('button', name='Models', exact=True)
            models.click()
            proxy_form = dialog.locator('#sh-model-customization #sh-web-proxy')
            address = proxy_form.get_by_role('textbox', name='HTTP proxy address')
            save = proxy_form.get_by_role('button', name='Save', exact=True)
            playwright.expect(proxy_form.get_by_role('textbox')).to_have_count(1)
            for label in ('Server configuration', 'Direct connection', 'Custom proxy'):
                playwright.expect(proxy_form.get_by_role('button', name=label, exact=True)).to_have_count(0)
            playwright.expect(address).to_have_value(inherited['url'])
            playwright.expect(proxy_form.get_by_text('Clear the address and save to connect directly')).to_be_visible()
            playwright.expect(save).to_be_disabled()
            assert reads == 1

            address.fill('https://proxy.example:8080')
            playwright.expect(save).to_be_disabled()
            proxy = 'http://proxy.example:8080'
            address.fill(proxy)
            dialog.get_by_role('button', name='Edit Harness', exact=True).click()
            playwright.expect(proxy_form).to_be_hidden()
            dialog.get_by_role('button', name='Customize Harness', exact=True).click()
            playwright.expect(address).to_have_value(proxy)
            nav.get_by_role('button', name='General', exact=True).click()
            models.click()
            playwright.expect(address).to_have_value(proxy)
            assert reads == 1
            dialog.get_by_role('button', name='Close', exact=True).click()
            with page.expect_response(lambda res: res.url == settings_url and res.request.method == 'GET'):
                page.locator('#shell-open-settings').click()
            playwright.expect(models).to_have_attribute('aria-current', 'page')
            playwright.expect(address).to_have_value(proxy)
            playwright.expect(save).to_be_enabled()
            assert not writes
            with page.expect_response(lambda res: res.url == settings_url and res.request.method == 'POST'):
                save.click()
            playwright.expect(address).to_have_value(proxy)
            playwright.expect(save).to_be_disabled()

            page.reload()
            page.locator('#shell-open-settings').click()
            models.click()
            playwright.expect(address).to_have_value(proxy)
            address.fill('')
            with page.expect_response(lambda res: res.url == settings_url and res.request.method == 'POST'):
                save.click()
            playwright.expect(address).to_have_value('')
            playwright.expect(save).to_be_disabled()
            assert writes == [{setting: {'url': proxy}}, {setting: {'url': ''}}]

            page.reload()
            page.locator('#shell-open-settings').click()
            models.click()
            playwright.expect(address).to_have_value('')
            playwright.expect(save).to_be_disabled()
        finally:
            browser.close()


def test_customization_model_settings_save_and_test_each_role():
    expect = playwright.expect
    settings_url = BASE + '/api/settings'
    test_url = settings_url + '/test'
    roles = {
        'customization': ('workflow', 'Customization workflow model', 'chat_completions'),
        'domain_actor': ('actor', 'Answer model', 'responses'),
        'domain_judge': ('judge', 'Scoring model', 'chat_completions'),
        'domain_judge_review': ('judge_review', 'Review model', 'chat_completions'),
    }
    protocols = {'chat_completions': 'Chat Completions', 'responses': 'Responses'}
    inherited_roles = {'domain_judge': 'workflow', 'domain_judge_review': 'judge'}
    profiles = {
        side: {'mode': 'inherit' if side in inherited_roles else 'server', 'base_url': '', 'model': '', 'api_key_set': False}
        for side in roles
    }
    assistant = {
        'base_url': 'http://127.0.0.1:8001/v1', 'model': 'saved-assistant', 'api_key_set': True,
    }
    posts = []

    def settings_reply():
        effective = {'native_web_search': 'unavailable'}
        for side, (role, _, _) in roles.items():
            profile = profiles[side]
            if profile['mode'] == 'inherit':
                model = effective[inherited_roles[side]]['model']
                source = 'inherited'
            elif profile['mode'] == 'server':
                model = f'server-{role}'
                source = 'server'
            else:
                model = profile['model']
                source = 'saved'
            effective[role] = {'model': model, 'ready': True, 'source': source}
        return {'assistant': assistant, **profiles, 'domain_models': effective}

    def serve(route):
        request = route.request
        if request.url == settings_url and request.method == 'GET':
            return route.fulfill(json=settings_reply())
        if request.method == 'POST' and request.url in (settings_url, test_url):
            payload = request.post_data_json
            posts.append((request.url, payload))
            if request.url == test_url:
                side = payload['side']
                if side == 'assistant':
                    return route.fulfill(json={'ok': True, 'count': 3})
                if side == 'domain_actor' and set(payload) == {'side'}:
                    return route.fulfill(json={
                        'ok': False, 'protocol': 'responses', 'code': 'model_unavailable', 'status': 404,
                        'installation': {'version': '0.174.0', 'adapter_version': '0.6.0'},
                    })
                reply = {'ok': True, 'protocol': roles[side][2]}
                if side == 'customization':
                    reply['native_web_search'] = 'unavailable'
                return route.fulfill(json=reply)
            (side, update), = payload.items()
            if 'mode' in update:
                profiles[side] = {'mode': update['mode'], 'base_url': '', 'model': '', 'api_key_set': False}
            else:
                profiles[side] = {
                    'mode': 'custom', 'base_url': update['base_url'], 'model': update['model'], 'api_key_set': True,
                }
            return route.fulfill(json=settings_reply())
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
            page.locator('#shell-open-settings').click()
            dialog = page.get_by_role('dialog', name='Settings')
            dialog.get_by_role('button', name='Models', exact=True).click()
            customize = dialog.get_by_role('button', name='Customize Harness', exact=True)
            edit_harness = dialog.get_by_role('button', name='Edit Harness', exact=True)
            customization = dialog.locator('#sh-model-customization')
            assistant_url = dialog.locator('#sh-assistant-url')
            assistant_model = dialog.locator('#sh-assistant-model')
            assistant_key = dialog.locator('#sh-assistant-key')

            def group(side):
                return customization.get_by_role('group', name=roles[side][1], exact=True)

            def field(side, name):
                return dialog.locator(f'#sh-{side}-{name}')

            def test_model(side, protocol):
                field(side, 'form').get_by_role('button', name='Test model', exact=True).click()
                result = field(side, 'draft-state')
                expect(result.locator('[data-model-status-message]')).to_have_text('Model test passed')
                expect(result.locator('[data-model-status-detail]')).to_have_text(protocols[protocol])

            def choose_mode(side, mode):
                field(side, 'mode').locator(f'button[value="{mode}"]').click()
                expect(field(side, 'mode').locator(f'button[value="{mode}"]')).to_have_attribute('aria-pressed', 'true')

            expect(customize).to_have_attribute('aria-pressed', 'true')
            expect(customization.locator('input[type=password]:visible')).to_have_count(0)
            expect(customization.get_by_role('button', name='Test model', exact=True)).to_have_count(4)
            expect(group('customization')).to_contain_text('server-workflow')
            expect(group('domain_actor')).to_contain_text('server-actor')
            expect(group('domain_judge')).to_contain_text('Inherit the workflow model')
            expect(group('domain_judge_review')).to_contain_text('Inherit the scoring model')
            expect(group('domain_actor').locator('.settings__model-light')).to_have_attribute('data-state', 'ready')
            group('domain_actor').get_by_role('button', name='Test model', exact=True).click()
            result = field('domain_actor', 'state')
            expect(result.locator('[data-model-status-message]')).to_have_text('The model or Responses API path is unavailable.')
            expect(result.locator('[data-model-status-detail]')).to_have_text('HTTP 404 / Tested Codex 0.174.0 (adapter 0.6.0)')
            capability = customization.locator('#sh-customization-native-search')
            expect(capability.locator('[data-model-capability-label]')).to_have_text('Native Web Search')
            expect(capability.locator('[data-model-capability-status]')).to_have_text('Not supported with these settings')
            edit_harness.click()
            expect(customization).to_be_hidden()
            expect(dialog.locator('#sh-save')).to_be_in_viewport(ratio=1)
            expect(assistant_model).to_have_value('saved-assistant')
            expect(assistant_key).to_have_value('')
            assistant_url.fill('http://127.0.0.1:9001/v1')
            assistant_model.fill('draft-assistant')
            assistant_key.fill('synthetic-assistant-draft-key')
            customize.click()
            expect(assistant_model).to_be_hidden()

            expected_posts = [(test_url, {'side': 'domain_actor'})]
            for side, (role, _, protocol) in roles.items():
                update = {
                    'base_url': f'https://fixture-{role.replace("_", "-")}.invalid/v1',
                    'model': f'saved-{role}',
                    'api_key': f'synthetic-{role}-key',
                }
                group(side).get_by_role('button', name='Edit', exact=True).click()
                expect(group(side).get_by_role('button', name='Collapse', exact=True)).to_be_visible()
                expect(field(side, 'mode').locator('button[aria-pressed="true"]')).to_have_attribute('value', profiles[side]['mode'])
                expect(field(side, 'key')).to_be_hidden()
                choose_mode(side, 'custom')
                expect(field(side, 'save')).to_be_in_viewport(ratio=1)
                expect(customization.locator('input[type=password]:visible')).to_have_count(1)
                expect(field(side, 'key')).to_have_attribute('type', 'password')
                expect(field(side, 'key')).to_have_value('')
                expect(field(side, 'form').get_by_role('button', name='Show typed API key')).to_have_count(0)
                for name in ('url', 'model', 'key'):
                    expect(field(side, f'{name}-error')).to_be_hidden()
                field(side, 'url').fill(update['base_url'])
                field(side, 'model').fill(update['model'])
                expect(field(side, 'save')).to_be_enabled()
                expect(field(side, 'key-error')).to_be_hidden()
                field(side, 'save').click()
                expect(field(side, 'key-error')).to_have_text('Enter an API key.')
                expect(field(side, 'key')).to_have_attribute('aria-invalid', 'true')
                assert posts == expected_posts
                field(side, 'key').fill(update['api_key'])
                expect(field(side, 'key-error')).to_be_hidden()
                if side == 'customization':
                    field(side, 'form').get_by_role('button', name='Show typed API key').click()
                    expect(field(side, 'key')).to_have_attribute('type', 'text')
                    edit_harness.click()
                    expect(assistant_model).to_have_value('draft-assistant')
                    customize.click()
                    expect(field(side, 'model')).to_have_value(update['model'])
                    expect(field(side, 'key')).to_have_value(update['api_key'])
                    expect(field(side, 'key')).to_have_attribute('type', 'password')
                test_model(side, protocol)
                field(side, 'save').click()
                expect(field(side, 'state')).to_contain_text('Saved')
                expect(dialog.locator('.feedback-toast').get_by_text(f'{roles[side][1]} saved', exact=True).last).to_be_visible()
                expect(customization.locator('input[type=password]:visible')).to_have_count(0)
                expect(group(side)).to_contain_text(update['model'])
                group(side).get_by_role('button', name='Edit', exact=True).click()
                expect(field(side, 'model')).to_have_value(update['model'])
                expect(field(side, 'key')).to_have_value('')
                expect(field(side, 'key')).to_have_attribute('placeholder', 'Configured (leave blank to keep)')
                test_model(side, protocol)
                field(side, 'form').get_by_role('button', name='Cancel', exact=True).click()
                expected_posts.extend([
                    (test_url, {'side': side, **update}),
                    (settings_url, {side: update}),
                    (test_url, {'side': side, **update, 'api_key': ''}),
                ])

            group('customization').get_by_role('button', name='Edit', exact=True).click()
            expect(field('customization', 'model')).to_have_value('saved-workflow')
            expect(field('customization', 'key')).to_have_value('')
            field('customization', 'model').fill('unsaved-workflow')
            field('customization', 'key').fill('unsaved-workflow-key')
            field('customization', 'form').get_by_role('button', name='Show typed API key').click()
            group('domain_actor').get_by_role('button', name='Edit', exact=True).click()
            expect(field('customization', 'form')).to_be_hidden()
            expect(group('customization')).to_contain_text('Unsaved')
            expect(field('domain_actor', 'form')).to_be_visible()
            expect(customization.locator('[data-model-side]').get_by_role('form')).to_have_count(1)
            group('domain_actor').get_by_role('button', name='Cancel', exact=True).click()
            group('customization').get_by_role('button', name='Edit', exact=True).click()
            expect(field('customization', 'key')).to_have_attribute('type', 'password')
            expect(field('customization', 'key')).to_have_value('unsaved-workflow-key')
            expect(field('customization', 'model')).to_have_value('unsaved-workflow')
            group('customization').get_by_role('button', name='Cancel', exact=True).click()

            for side, mode, model in [
                ('domain_judge_review', 'inherit', 'saved-judge'),
                ('domain_judge', 'inherit', 'saved-workflow'),
                ('domain_actor', 'server', 'server-actor'),
            ]:
                group(side).get_by_role('button', name='Edit', exact=True).click()
                choose_mode(side, mode)
                expect(field(side, 'key')).to_be_hidden()
                test_model(side, roles[side][2])
                field(side, 'save').click()
                expect(field(side, 'state')).to_contain_text('Saved')
                expect(group(side)).to_contain_text(model)
                expected_posts.extend([
                    (test_url, {'side': side, 'mode': mode}),
                    (settings_url, {side: {'mode': mode}}),
                ])
            expect(group('domain_judge_review')).to_contain_text('saved-workflow')

            edit_harness.click()
            expect(customization).to_be_hidden()
            expect(assistant_url).to_have_value('http://127.0.0.1:9001/v1')
            expect(assistant_model).to_have_value('draft-assistant')
            expect(assistant_key).to_have_value('synthetic-assistant-draft-key')
            dialog.get_by_role('button', name='Test connection', exact=True).click()
            result = dialog.locator('#sh-assistant-state')
            expect(result.locator('[data-model-status-message]')).to_have_text('Connected')
            expect(result.locator('[data-model-status-detail]')).to_have_text('3 models')
            expected_posts.append((test_url, {
                'side': 'assistant', 'base_url': 'http://127.0.0.1:9001/v1', 'api_key': 'synthetic-assistant-draft-key',
                'model': 'draft-assistant',
            }))
            assert posts == expected_posts
        finally:
            context.close()
            browser.close()


@pytest.mark.parametrize('language', ['en', 'zh'])
def test_assistant_probe_displays_safe_actionable_errors(language):
    replies = [
        ('connection_refused', None, 'Connection refused', '连接被拒绝'),
        ('timeout', None, 'timed out', '超时'),
        ('authentication', 401, 'Authentication failed', '鉴权失败'),
        ('models_path_not_found', 404, '/models', '/models'),
        ('model_not_listed', None, 'model is not listed', '列表中没有该模型'),
        ('unexpected', None, 'model test failed', '模型测试失败'),
    ]
    with playwright.sync_playwright() as driver:
        try:
            browser = driver.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(locale=language, reduced_motion='reduce')
        page.route('**/*', serve_console)
        page.route('**/api/settings', lambda route: route.fulfill(json={'assistant': {
            'base_url': 'https://fixture.invalid/v1', 'model': 'fixture', 'api_key_set': True,
        }}))
        page.goto(BASE + '/')
        page.locator('#shell-open-settings').click()
        page.locator('#sh-set-nav [data-section="models"]').click()
        page.locator('[aria-controls="sh-model-assistant"]').click()
        state = page.locator('#sh-assistant-state')
        for code, status, en, zh in replies:
            def serve_probe(route):
                assert route.request.post_data_json['model'] == 'fixture'
                route.fulfill(json={'ok': False, 'code': code, 'status': status, 'detail': 'private-message'})
            page.route('**/api/settings/test', serve_probe, times=1)
            page.locator('[data-probe="assistant"]').click()
            playwright.expect(state).to_contain_text(zh if language == 'zh' else en)
            playwright.expect(state).to_have_attribute('data-tone', 'bad')
            assert 'private-message' not in state.inner_text()
            if status:
                playwright.expect(state).to_contain_text(f'HTTP {status}')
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
            ('/submit.html', '/launch.html'),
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

        def center_x(box):
            return box['x'] + box['width'] / 2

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
            expect(brand.locator(':scope > .sh-logo:first-child + .feedback-tooltip > #sidebar-toggle')).to_have_count(1)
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
            if expanded:
                assert mark['x'] - strip['x'] == pytest.approx(inset['left'], abs=1)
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
                glyph = logo.locator('.sh-logo-mark').bounding_box()
                active_icon = active.locator('svg').bounding_box()
                assert center_x(glyph) == pytest.approx(center_x(active_icon), abs=1)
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
            brand_y = center_y(logo.bounding_box())
            logo.focus()
            page.keyboard.press('Tab')
            expect(toggle).to_be_focused()
            page.keyboard.press('Enter')
            expect_sidebar('/#/runs', expanded=False)
            expect(toggle).to_be_focused()
            assert toggle.evaluate('(node, original) => node === original', control)
            assert center_y(toggle.bounding_box()) == pytest.approx(control_y, abs=1)
            assert center_y(logo.bounding_box()) == pytest.approx(brand_y, abs=1)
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
            brand_y = center_y(logo.bounding_box())
            toggle.press('Space')
            expect_sidebar('/evolve.html', expanded=True)
            expect(toggle).to_be_focused()
            assert toggle.evaluate('(node, original) => node === original', control)
            assert center_y(toggle.bounding_box()) == pytest.approx(control_y, abs=1)
            assert center_y(logo.bounding_box()) == pytest.approx(brand_y, abs=1)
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
            palette = page.get_by_role('dialog', name='Search pages and commands')
            search = palette.get_by_role('searchbox')
            expect(search).to_be_focused()
            expect(palette.locator('.command-group .sh-section')).to_have_text([
                'Experiments & evaluation', 'Customize Harness', 'Workspaces', 'Appearance and navigation',
            ])
            palette_position = palette.bounding_box()
            search_position = search.bounding_box()

            def expect_palette_compact():
                box = palette.bounding_box()
                compact_search = search.bounding_box()
                assert box['height'] < palette_position['height']
                for dimension in ('x', 'width'):
                    assert box[dimension] == pytest.approx(palette_position[dimension], abs=0.5)
                for dimension in ('x', 'width', 'height'):
                    assert compact_search[dimension] == pytest.approx(search_position[dimension], abs=0.5)
                assert compact_search['y'] - box['y'] == pytest.approx(search_position['y'] - palette_position['y'], abs=0.5)
                expect(search).to_be_focused()

            search.fill('Domain workflow')
            expect(palette.get_by_role('button', name='Domain workflow')).to_be_visible()
            expect_palette_compact()
            search.fill('not a page name')
            expect(palette.get_by_role('status')).to_have_text('No matching pages or commands.')
            expect_palette_compact()
            search.fill('.html')
            expect(palette.get_by_role('button', name='Launch experiment', exact=True)).to_have_attribute('data-active', 'true')
            search.press('ArrowDown')
            expect(palette.get_by_role('button', name='Evidence export', exact=True)).to_have_attribute('data-active', 'true')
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
            expect(goal).to_have_text('[?')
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
            palette = page.get_by_role('dialog', name='Search pages and commands')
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
            expect(goal).to_have_text('[?')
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


def test_provider_quick_switch_for_roles_and_assistant(tmp_path):
    from console.common.settings import DOMAIN_MODEL_SIDES, SettingsStore, redacted

    store = SettingsStore(tmp_path / 'settings.json', tmp_path / 'legacy.json', {}, validate_proxy_url=str)
    store.write({'assistant': {'base_url': 'https://editor.invalid/v1', 'api_key': 'editor-key', 'model': 'existing'}})
    calls = []

    def serve(route):
        request = route.request
        path = urlparse(request.url).path
        if path == '/api/settings/providers/models':
            calls.append(request.post_data_json)
            return route.fulfill(json={'ok': True, 'models': ['vendor/base', 'vendor/fast']})
        if path != '/api/settings':
            return serve_console(route)
        if request.method == 'POST':
            store.write(request.post_data_json)
        view = redacted(store.read(include_providers=True))
        view['domain_models'] = {
            key: {'ready': bool(view[side]['model']), 'source': 'saved', 'model': view[side]['model']}
            for side, key in zip(DOMAIN_MODEL_SIDES, ('workflow', 'actor', 'judge', 'judge_review'))
        }
        return route.fulfill(json=view)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(locale='en-US', viewport={'width': 1280, 'height': 900})
        page.route('**/*', serve)
        expect = playwright.expect
        dialog = page.locator('#sh-set')
        providers_tab = dialog.locator('[aria-controls="sh-model-providers"]')
        customization_tab = dialog.locator('[aria-controls="sh-model-customization"]')
        assistant_tab = dialog.locator('[aria-controls="sh-model-assistant"]')
        panel = dialog.locator('#sh-model-providers')

        def open_models():
            page.goto(BASE + '/')
            page.locator('#shell-open-settings').click()
            dialog.locator('[data-section=models]').click()

        def click(label):
            panel.get_by_role('button', name=label, exact=True).click()

        open_models()
        expect(panel).to_be_hidden()
        providers_tab.click()
        click('+ Add provider')
        expect(panel.get_by_role('button')).to_have_text(['Fetch models', 'Cancel', 'Save provider'])
        for field in ('Provider name', 'Base URL', 'API key'):
            expect(panel.get_by_label(field)).to_have_value('')
        expect(panel.get_by_role('combobox', name='Default model')).to_have_value('')
        expect(panel.get_by_role('button', name='Fetch models')).to_be_disabled()
        panel.get_by_label('Provider name').fill('Custom')
        panel.get_by_label('Base URL').fill('https://custom.invalid/v1')
        panel.get_by_label('API key').fill('fixture-secret')
        assert not calls
        click('Fetch models')
        expect(panel.locator('#provider-default')).to_have_value('vendor/base')
        click('Save provider')
        expect(panel).to_contain_text('Custom')

        customization_tab.click()
        expect(panel).to_be_hidden()
        actor = dialog.locator('[data-model-side=domain_actor]')
        actor.get_by_role('button', name='Edit', exact=True).click()
        dialog.locator('#sh-domain_actor-mode button[value="provider"]').click()
        actor_model = dialog.locator('#sh-domain_actor-provider-model')
        expect(actor_model).to_have_value('vendor/base')
        actor_model.fill('FAST')
        actor_model.press('ArrowDown')
        actor_model.press('Enter')
        expect(actor_model).to_have_value('vendor/fast')
        dialog.locator('#sh-domain_actor-save').click()
        expect(actor).to_contain_text('Custom')
        expect(actor).to_contain_text('vendor/fast')

        assistant_tab.click()
        expect(panel).to_be_hidden()
        dialog.locator('#sh-assistant-mode button[value="provider"]').click()
        assistant_model = dialog.locator('#sh-assistant-provider-model')
        expect(assistant_model).to_have_value('vendor/base')
        dialog.locator('#sh-save').click()
        expect(dialog.locator('#sh-model-assistant')).to_contain_text('Custom')
        expect(dialog.locator('#sh-model-assistant')).to_contain_text('vendor/base')

        open_models()
        expect(dialog.locator('[data-model-side=domain_actor]')).to_contain_text('vendor/fast')
        providers_tab.click()
        panel.locator('[data-provider-id]').first.get_by_role('button', name='Edit', exact=True).click()
        expect(panel.get_by_label('API key')).to_have_value('')
        expect(panel.get_by_text('Delete provider')).to_have_count(0)
        panel.get_by_label('Base URL').fill('https://other.invalid/v1')
        expect(panel.get_by_role('button', name='Fetch models')).to_be_disabled()
        click('Cancel')

        click('+ Add provider')
        panel.get_by_label('Provider name').fill('Manual')
        panel.get_by_label('Base URL').fill('https://manual.invalid/v1')
        panel.get_by_label('API key').fill('second-secret')
        panel.locator('#provider-default').fill('custom/free-text')
        click('Save provider')
        panel.locator('[data-provider-id]').filter(has_text='Manual').get_by_role('button', name='Edit', exact=True).click()
        click('Delete provider')
        click('Confirm deletion')
        expect(panel.locator('[data-provider-id]').filter(has_text='Manual')).to_have_count(0)
        page.set_viewport_size({'width': 375, 'height': 780})
        assert panel.evaluate('el => el.scrollWidth <= el.clientWidth')
        assert calls == [{'base_url': 'https://custom.invalid/v1', 'api_key': 'fixture-secret'}]
        assert 'fixture-secret' not in page.evaluate('JSON.stringify(localStorage)')
        browser.close()


@pytest.mark.parametrize('role', ['domain_actor', 'assistant'])
@pytest.mark.parametrize('other_provider', [True, False])
def test_deleted_provider_requires_explicit_reselection(tmp_path, role, other_provider):
    from console.common.settings import DOMAIN_MODEL_SIDES, SettingsStore, redacted

    store = SettingsStore(tmp_path / 'settings.json', tmp_path / 'legacy.json', {}, validate_proxy_url=str)
    for name in (['A', 'B'] if other_provider else ['A']):
        store.write({'provider': {
            'name': f'Provider {name}', 'base_url': f'https://provider-{name.lower()}.invalid/v1',
            'api_key': f'fixture-key-{name}', 'models': [f'vendor/model-{name}'],
        }})
    tested = []

    def serve(route):
        request = route.request
        path = urlparse(request.url).path
        if path == '/api/settings/test':
            tested.append(request.post_data_json)
            return route.fulfill(json={'ok': True, 'count': 1, 'protocol': 'responses'})
        if path != '/api/settings':
            return serve_console(route)
        if request.method == 'POST':
            store.write(request.post_data_json)
        view = redacted(store.read(include_providers=True))
        view['domain_models'] = {
            key: {'ready': bool(view[side]['model']), 'source': 'saved', 'model': view[side]['model']}
            for side, key in zip(DOMAIN_MODEL_SIDES, ('workflow', 'actor', 'judge', 'judge_review'))
        }
        return route.fulfill(json=view)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(locale='en-US', viewport={'width': 1280, 'height': 900}, reduced_motion='reduce')
        page.route('**/*', serve)
        expect = playwright.expect
        page.goto(BASE + '/')
        page.locator('#shell-open-settings').click()
        dialog = page.locator('#sh-set')
        dialog.locator('[data-section=models]').click()
        editor = dialog.locator('#sh-model-assistant' if role == 'assistant' else f'[data-model-side={role}]')
        back = dialog.locator('[aria-controls=sh-model-assistant]' if role == 'assistant'
                              else '[aria-controls=sh-model-customization]')
        if role == 'assistant':
            back.click()
            save = editor.locator('#sh-save')
        else:
            editor.get_by_role('button', name='Edit', exact=True).click()
            save = editor.locator(f'#sh-{role}-save')
        editor.locator(f'#sh-{role}-mode button[value=provider]').click()
        model = editor.locator(f'#sh-{role}-provider-model')
        expect(model).to_have_value('vendor/model-A')
        model.fill('vendor/draft-A')

        dialog.locator('[aria-controls=sh-model-providers]').click()
        panel = dialog.locator('#sh-model-providers')
        panel.locator('[data-provider-id]').filter(has_text='Provider A').get_by_role('button', name='Edit').click()
        panel.get_by_role('button', name='Delete provider', exact=True).click()
        panel.get_by_role('button', name='Confirm deletion', exact=True).click()
        expect(panel.locator('[data-provider-id]')).to_have_count(int(other_provider))
        back.click()
        test = editor.locator(f'[data-probe={role}]')
        expect(editor.locator(f'#sh-{role}-mode button[value=provider]')).to_have_attribute('aria-pressed', 'true')
        expect(model).to_have_value('')
        expect(model).to_be_disabled()
        expect(save).to_be_disabled()
        expect(test).to_be_disabled()
        assert not tested and not store.read()[role]['model']

        if other_provider:
            remaining = editor.get_by_role('button', name='Provider B', exact=True)
            expect(remaining).to_have_attribute('aria-pressed', 'false')
            expect(editor.get_by_role('alert')).to_contain_text('Select a provider')
            remaining.click()
            expect(model).to_have_value('vendor/model-B')
            expect(test).to_be_enabled()
            test.click()
            expect(save).to_be_enabled()
            uid = next(iter(store.read(include_providers=True)['providers']))
            assert tested == [{'side': role, 'provider': uid, 'model': 'vendor/model-B'}]
            save.click()
            expect(editor).to_contain_text('vendor/model-B')
            assert store.read(include_providers=True)[role]['provider'] == uid
            assert store.read()[role]['model'] == 'vendor/model-B'
        else:
            expect(editor.get_by_role('alert')).to_contain_text('Add a provider')
            editor.locator(f'#sh-{role}-mode button[value=custom]').click()
            expect(editor.locator(f'#sh-{role}-url')).to_be_visible()
        browser.close()
