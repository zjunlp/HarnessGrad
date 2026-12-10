"""Offline browser checks against synthetic catalog and export responses."""
import json
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from console.uat.dropdowns import dropdown_option
from console.web.transport import static_path

playwright = pytest.importorskip('playwright.sync_api')
STATIC = Path(__file__).resolve().parents[2] / 'console' / 'static'
DESKTOP = {'width': 1440, 'height': 900}


class Handler(SimpleHTTPRequestHandler):
    draft = None
    failure = None
    raw = None

    def log_message(self, *args):
        pass

    def send_bytes(self, data, content_type, status=200):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, body, status=200):
        return self.send_bytes(json.dumps(body).encode(), 'application/json', status)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/api/evidence/catalog':
            return self.send_json({
                'runs': [
                    {'run_id': '<img src=x onerror=alert(1)>', 'status': 'failed', 'rounds': [], 'budget': {}},
                    {'run_id': 'run-a', 'status': 'measured', 'rounds': [
                        {'round': 0, 'score': None, 'score_kind': 'score'},
                        {'round': 2, 'score': .5, 'score_kind': 'score', 'harness_sha': 'abc'},
                    ], 'budget': {}},
                ],
                'scope': {'kind': 'configured_runs_root', 'run_count': 2},
                'limits': {},
            })
        if path == '/api/health':
            return self.send_json({})
        file = static_path(path, root=STATIC)
        if file is None:
            return self.send_error(404)
        return self.send_bytes(file.read_bytes(), self.guess_type(str(file)))

    def do_POST(self):
        if self.path != '/api/evidence/export':
            return self.send_error(404)
        Handler.raw = self.rfile.read(int(self.headers['Content-Length']))
        Handler.draft = json.loads(Handler.raw)
        if Handler.failure:
            return self.send_json({'error': Handler.failure}, 413)
        return self.send_json({'schema': 'harnessgrad.evidence-export.v1'})


@pytest.fixture
def server():
    Handler.failure = None
    Handler.draft = None
    Handler.raw = None
    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


def test_evidence_export_and_error_offline(server, tmp_path):
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch(headless=True)
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(locale='en-US', viewport=DESKTOP, accept_downloads=True)
        page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(server + '/') else route.abort())
        expect = playwright.expect
        catalog_url = server + '/api/evidence/catalog'
        held_catalog = []
        page.route(catalog_url, lambda route: held_catalog.append(route))
        with page.expect_request(catalog_url):
            page.goto(server + '/evidence.html?run=run-a&round=2')
        expect(page.locator('#scope')).to_contain_text('Loading')
        search = page.get_by_role('searchbox', name='Search attempts')
        expect(search).to_be_disabled()
        loading_form_top = page.locator('#form').bounding_box()['y']
        held_catalog.pop().continue_()
        page.unroute(catalog_url)
        expect(page.locator('#scope')).to_contain_text('2.')
        assert page.locator('#form').bounding_box()['y'] == pytest.approx(loading_form_top, abs=1)
        expect(page.locator('#submission-run')).to_have_attribute('value', 'run-a')
        expect(page.locator('#submission-round')).to_have_attribute('value', '2')
        missing_score = dropdown_option(page.locator('#submission-round'), '0')
        expect(missing_score.get_by_text('0', exact=True)).to_have_count(1)
        expect(missing_score.get_by_text('Score —', exact=True)).to_have_count(1)
        expect(page.locator('#submission-round').get_by_text('Score 0.5', exact=True)).to_be_visible()
        assert page.locator('#catalog img').count() == 0
        assert '<img' in page.locator('#catalog').inner_text()
        search.fill('missing run')
        expect(page.locator('#catalog')).to_contain_text('No attempts match')
        expect(page.locator('#scope')).to_contain_text('2.')
        assert page.locator('#form').bounding_box()['y'] == pytest.approx(loading_form_top, abs=1)
        search.fill('')
        page.locator('#rule').fill('Final round declared in advance')
        page.locator('#budget-rounds').fill('2')
        page.locator('#budget-trials').fill('1')
        page.locator('#budget-source').fill('protocol')
        page.locator('.id').fill('R1')
        page.locator('.concern-text').fill('Compare')
        with page.expect_download() as download:
            page.locator('#export').click()
        assert download.value.suggested_filename == 'evidence-export.json'
        target = tmp_path / download.value.suggested_filename
        download.value.save_as(target)
        assert json.loads(target.read_bytes()) == {'schema': 'harnessgrad.evidence-export.v1'}
        assert Handler.draft['manifest']['submission'] == {'run_id': 'run-a', 'round': 2}
        assert Handler.draft['manifest']['selection']['rule'] == 'Final round declared in advance'
        Handler.failure = 'evidence-limit-exceeded'
        page.locator('#export').click()
        expect(page.locator('#message')).to_contain_text('scope was not reduced')
        Handler.failure = None
        page.locator('#form summary').click()
        page.locator('#json').fill('{"schema":"a","schema":"b"}')
        page.locator('#use-json').check()
        with page.expect_download():
            page.locator('#export').click()
        assert b'"schema":"a","schema":"b"' in Handler.raw
        page.locator('#load').set_input_files({'name': 'large.json', 'mimeType': 'application/json', 'buffer': b' ' * 1048577})
        expect(page.locator('#message')).to_contain_text('1 MiB')
        page.goto(server + '/evidence.html?run=run-a&round=99')
        expect(page.locator('#submission-run')).to_have_attribute('value', 'run-a')
        expect(page.locator('#submission-round')).to_have_attribute('value', '')
        page.evaluate("localStorage.setItem('hg.language', 'zh')")
        page.reload()
        expect(page.locator('h1')).to_have_text('导出证据')
        browser.close()


@pytest.mark.parametrize('snapshot,state,language', [(False, False, 'en'), (True, False, 'zh'), (False, True, 'en')])
def test_restore_requires_state_or_snapshot(snapshot, state, language):
    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch(headless=True)
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(viewport=DESKTOP)
        page.add_init_script(f"localStorage.setItem('hg.language', '{language}')")
        posted = []
        row = {'id': 'sample', 'has_curve': True, 'rounds': 1,
               'rounds_stored': 0, 'diffs_stored': 1,
               'snapshot_rounds': [1] if snapshot else []}

        def serve(route):
            url = urlsplit(route.request.url)
            if url.netloc != 'console.test':
                return route.abort()
            path = url.path
            if path == '/api/harness/from-round':
                posted.append(route.request.post_data_json)
                route.fulfill(status=400, content_type='application/json', body='{"error":"fixture"}')
            elif path == '/api/runs':
                route.fulfill(json={'rows': [row]})
            elif path == '/api/runs/sample':
                route.fulfill(json={'row': row, 'rounds': [{'round': 1, 'score': .5}]})
            elif path == '/api/runs/sample/rounds/1':
                route.fulfill(json={'has_state': state, 'files': []})
            elif path.startswith('/api/'):
                route.fulfill(json={})
            else:
                file = static_path(path, root=STATIC)
                if file is None:
                    return route.fulfill(status=404)
                kind = 'text/html' if file.suffix == '.html' else 'text/css' if file.suffix == '.css' else 'text/javascript'
                route.fulfill(content_type=kind, body=file.read_bytes())

        page.route('**/*', serve)
        with page.expect_response('http://console.test/api/runs/sample/rounds/1'):
            page.goto('http://console.test/#/harness/sample/1')
        expect = playwright.expect
        expect(page.locator('#h-current')).to_have_text('sample · r1')
        expect(page.locator('#h-tree .load')).to_have_count(0)
        page.locator('#h-edit-btn').click()
        if snapshot or state:
            expect(page.locator('#h-start-hint')).to_contain_text('fixture')
            assert posted == [{'run': 'sample', 'round': 1}]
        else:
            expect(page.locator('#h-start-hint')).to_contain_text('no recoverable state or snapshot')
            assert not posted
        browser.close()
