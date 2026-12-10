"""Offline real-browser launch dropdown: all traffic is intercepted."""
from pathlib import Path
from urllib.parse import urlparse

import pytest

from console.uat.dropdowns import choose_option, dropdown_popup
from console.web.transport import static_path

playwright = pytest.importorskip('playwright.sync_api')
STATIC = Path(__file__).resolve().parents[2] / 'console' / 'static'


@pytest.mark.parametrize('language', ['en', 'zh'])
@pytest.mark.parametrize('default', ['a', 'gepa', 'future_<"&'])
def test_launch_method_options(language, default):
    previews = []
    requests = []
    methods = [{'name': n, 'title': 'DO NOT DISPLAY description'} for n in
               ['a', 'gepa', 'b', 'echo_base', 'noop', 'A', 'future_<"&']]
    next(row for row in methods if row["name"] == "noop")["self_contained"] = True
    fixture = {'datasets': [{'name': 'fixture'}], 'harnesses': ['loop'],
               'improvers': [{'name': 'dsh', 'kind': 'cli', 'model': 'deepseek-flash'},
                             {'name': 'other-cli', 'kind': 'cli', 'model': 'other-model'},
                             {'name': 'raw', 'kind': 'openai-compatible'}],
               'methods': methods, 'defaults': {'method': default, 'improver': 'dsh'}}
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        context = browser.new_context()
        context.add_init_script(f"localStorage.setItem('hg.language', '{language}')")

        def serve(route):
            request = route.request
            requests.append((request.method, request.url))
            path = urlparse(request.url).path
            if path == '/api/launch/form':
                return route.fulfill(json=fixture)
            if path == '/api/launch/preview':
                assert request.method == 'POST' and not urlparse(request.url).query
                previews.append(request.post_data_json)
                assert 'task_api_key' not in previews[-1] and 'meta_api_key' not in previews[-1]
                return route.fulfill(json={'argv': [], 'preflight': {'ok': True}})
            if path.startswith('/api/'):
                return route.fulfill(json={})
            file = static_path(path, root=STATIC)
            if file is None:
                return route.fulfill(status=404, body='not found')
            mime = {'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript'}.get(file.suffix, 'text/plain')
            route.fulfill(status=200, content_type=mime, body=file.read_bytes())

        context.route('**/*', serve)
        page = context.new_page()
        page.goto('http://console.test/launch.html')
        method = page.locator('#f-method')
        method.wait_for()
        playwright.expect(page.locator('#go')).to_be_enabled()
        options = dropdown_popup(method).locator('[role="option"]').evaluate_all(
            '(elements) => elements.map(e => [e.dataset.value, e.textContent])'
        )
        assert options[1:] == [['gepa', 'GEPA'], ['noop', 'No-op'], ['A', 'A'], ['future_<"&', 'future_<"&']]
        assert options[0][0] == 'none'
        assert options[0][1] == ('No method (baseline only)' if language == 'en' else '无改进方法（只测量基线）')
        playwright.expect(method).to_have_attribute('value', 'none')
        assert page.locator('#f-rounds').input_value() == '0'
        assert previews[-1]['rounds'] == 0
        with page.expect_response(lambda response: urlparse(response.url).path == '/api/launch/preview'
                                  and response.request.post_data_json['method'] == 'future_<"&'):
            choose_option(method, 'future_<"&')
        picker = page.locator('#f-improver')
        playwright.expect(picker).to_have_attribute('value', 'dsh')
        assert dropdown_popup(picker).locator('[role="option"]').evaluate_all(
            '(elements) => elements.map(e => e.dataset.value)'
        ) == ['dsh', 'other-cli']
        assert page.locator('#f-improver-model').get_attribute('placeholder') == 'deepseek-flash'
        assert not page.locator('#f-meta-base-url, #f-meta-api-key').count()
        choose_option(picker, 'other-cli')
        page.wait_for_function("() => document.querySelector('#f-improver-model').placeholder === 'other-model'")
        choose_option(method, 'noop')
        choose_option(picker, 'none')
        assert page.locator('#f-improver-model').is_disabled()
        choose_option(method, 'gepa')
        playwright.expect(picker).to_have_attribute('value', 'dsh')
        assert page.locator('#f-task-base-url, #f-task-api-key').count() == 0
        choose_option(page.locator('#f-task-backend'), 'openai')
        endpoint = 'https://user:secret@host.invalid/pathsecret?token=querysecret'
        with page.expect_response(lambda response: urlparse(response.url).path == '/api/launch/preview'
                                  and response.request.post_data_json['task_base_url'] == endpoint):
            page.locator('#f-task-base-url').fill(endpoint)
        assert all('secret' not in url for _, url in requests)
        assert all(method == ('POST' if urlparse(url).path == '/api/launch/preview' else 'GET') for method, url in requests)
        context.close()
        browser.close()
