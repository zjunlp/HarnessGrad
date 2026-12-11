"""Offline desktop visual and interaction checks against the Console bundle."""

import os
import time
from base64 import b64encode
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

from console.uat.dropdowns import choose_option, dropdown_popup
from test_console_plugins_browser import OCEAN, OCEAN_DETAIL, PLUGINS
from test_console_theme_browser import BASE, RUN, serve_console

playwright = pytest.importorskip('playwright.sync_api')
PREVIEW = {
    'preflight': {'ok': True},
    'argv': ['python3', 'driver.py', '--dataset', 'fixture', '--harness', 'loop'],
    'scope': {'dataset': 'fixture', 'side': 'train', 'sampling': 'all', 'task_count': 12,
              'solver': {'backend': 'mock', 'model': 'mock'}, 'editor': {'method': 'none', 'active': False}},
}
DOMAIN_RUN_ID = 'a' * 32
DOMAIN_INSIGHTS = {'drafts': {}, 'active_jobs': []}
DOMAIN_RUN = {
    'id': DOMAIN_RUN_ID, 'title': 'Ocean observation workflow', 'stage': 'frozen', 'active': False,
    'runner': 'pi', 'insights': DOMAIN_INSIGHTS,
    'data_counts': {'train': 12, 'validation': 7},
    'progress': {'completed_comparisons': 3, 'adopted_candidates': 1},
    'plugin_bundle': {'status': 'ready'},
    'frozen_outcome': {
        'base_harness': {'name': 'codex', 'version': '0.6.0'},
        'stop_basis': 'no_supported_plan', 'target': .9, 'target_met': False,
        'plugin_changes': {'added': ['ocean-notes@1.0.0'], 'removed': [], 'modified': []},
    },
}
DESKTOP_WIDTHS = [pytest.param(1152, id='narrow'), pytest.param(1800, id='wide')]
SCREENSHOT_CASES = {('light', 'compact', 1152), ('dark', 'spacious', 1800), ('ink', 'compact', 1800)}
REVIEW_WIDTHS = [1280, 2560]
TIMELINE_SCREENSHOT_CASES = {(theme, 'default', width) for theme in ('light', 'dark', 'ink') for width in REVIEW_WIDTHS}


@pytest.fixture(scope='module')
def chromium():
    with playwright.sync_playwright() as driver:
        try:
            browser = driver.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        yield browser
        browser.close()


@pytest.fixture
def desktop(chromium):
    context = chromium.new_context(
        locale='en-US', timezone_id='UTC', viewport={'width': 1440, 'height': 900}, reduced_motion='reduce',
    )
    errors = []

    def serve(route):
        url = urlsplit(route.request.url)
        if url.netloc == 'console.test':
            if url.path == '/api/launch/preview' and route.request.method == 'POST':
                return route.fulfill(json=PREVIEW)
            if url.path == '/api/plugins':
                assert route.request.method == 'GET'
                return route.fulfill(json={'plugins': PLUGINS, 'refreshing': False})
            if url.path == '/api/plugins/detail' and parse_qs(url.query).get('ref') == [OCEAN['ref']]:
                assert route.request.method == 'GET'
                return route.fulfill(json={'plugin': OCEAN_DETAIL})
            if url.path == '/api/domain':
                assert route.request.method == 'GET'
                return route.fulfill(json={'runs': [{key: value for key, value in DOMAIN_RUN.items() if key != 'insights'}]})
            if url.path == f'/api/domain/{DOMAIN_RUN_ID}':
                assert route.request.method == 'GET'
                return route.fulfill(json=DOMAIN_RUN)
            if url.path == f'/api/domain/{DOMAIN_RUN_ID}/records':
                return route.fulfill(json={'rows': [], 'next_page': None, 'total': 0})
        return serve_console(route)

    context.route('**/*', serve)
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))
    yield page
    context.close()
    assert not errors, errors


def contrast(locator):
    return locator.evaluate('''element => {
        const style = getComputedStyle(element);
        const luminance = color => {
            const channels = color.match(/[\\d.]+/g).slice(0, 3).map(Number);
            return channels.map(n => n / 255)
                .map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
                .reduce((value, n, i) => value + n * [.2126, .7152, .0722][i], 0);
        };
        const a = luminance(style.color), b = luminance(style.backgroundColor);
        return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    }''')


def set_appearance(page, theme, density):
    page.add_init_script(
        f"localStorage.setItem('hg.theme', '{theme}'); localStorage.setItem('hg.density', '{density}');",
    )


@pytest.mark.parametrize('has_gap', [False, True], ids=['overlapping-head', 'disjoint-head'])
def test_domain_activity_groups_steps_appends_history_and_keeps_the_live_head_available(desktop, has_gap):
    page = desktop
    path = f'/api/domain/{DOMAIN_RUN_ID}'
    build_job = 'b' * 32
    first = {'id': 120, 'event': 'pi_activity', 'status': 'started', 'at': time.time() - 48, 'job': build_job,
             'fields': {'role': 'build', 'tool': 'fetch_source', 'operation': 'tool_execution_start'}}
    dns = {'id': 110, 'event': 'web_dns', 'status': 'completed', 'at': time.time() - 50, 'job': build_job,
           'fields': {'role': 'build', 'host': 'example.org', 'elapsed_s': 0.2,
                      'scenario_ids': ['case-ocean-01', 'case-ocean-02']}}
    started = {'id': 100, 'event': 'job', 'status': 'started', 'at': time.time() - 60, 'job': build_job,
               'fields': {'role': 'build', 'operation': 'build'}}
    connected = {'id': 130, 'event': 'web_connect', 'status': 'completed', 'at': time.time() - 2, 'job': build_job,
                 'fields': {'role': 'build', 'host': 'example.org'}}
    prior_fetch = {'id': 3, 'event': 'web_fetch', 'status': 'started', 'at': time.time() - 62, 'job': build_job,
                   'fields': {'host': 'earlier.example.org'}}
    older = {'id': 1, 'event': 'model_request', 'status': 'completed', 'at': time.time() - 120,
             'fields': {'role': 'verify', 'model': 'fixture-model', 'elapsed_s': 20}}
    failed = {'id': 2, 'event': 'scorer_process', 'status': 'failed', 'at': time.time() - 100, 'job': 'c' * 32,
              'fields': {'role': 'verify', 'exit_code': 23}}
    current_job = {'id': build_job, 'kind': 'build', 'status': 'running', 'action': 'tool', 'tool': 'fetch_source'}
    active = {'id': DOMAIN_RUN_ID, 'stage': 'build', 'active': True, 'detail_revision': 'stable-revision', 'runner': 'pi',
              'insights': {**DOMAIN_INSIGHTS, 'active_jobs': [current_job]},
              'activity': {'latest': first, 'available': True}}
    page_cursors = []
    initial = {'events': [first, dns, started], 'before': 100, 'available': True}

    def serve(route):
        url = urlsplit(route.request.url)
        if url.path in (path, path + '/summary'):
            return route.fulfill(json=active)
        if url.path == path + '/activity':
            cursor = parse_qs(url.query).get('before', [None])[0]
            page_cursors.append(cursor)
            if cursor == '100':
                return route.fulfill(json={'events': [prior_fetch, failed, older], 'before': None, 'available': True})
            latest = active['activity']['latest']
            if cursor == '130' or latest == first:
                return route.fulfill(json=initial)
            events = [latest, connected]
            if has_gap:
                return route.fulfill(json={'events': events, 'before': 130, 'available': True})
            return route.fulfill(json={**initial, 'events': events + initial['events']})
        return serve_console(route)

    page.route(f'**{path}**', serve)
    page.goto(BASE + '/domain.html?run=' + DOMAIN_RUN_ID)
    expect = playwright.expect
    current = page.get_by_role('region', name='Current jobs')
    history = page.locator('#domain-activity-history-content')
    expect(current).to_contain_text('Request a source')
    expect(page.locator('#domain-work-activity')).to_have_attribute('aria-pressed', 'true')
    expect(history).to_be_visible()
    timeline = history.get_by_role('list', name='Run activities')
    webpage = timeline.get_by_text('Request a source', exact=True)
    dns_step = history.get_by_text('Resolve website address', exact=True)
    build_group = timeline.locator(f'[data-job="{build_job}"]')
    search = history.get_by_role('searchbox', name='Search loaded activity')
    role = page.locator('#domain-activity-role')
    anomalies = history.get_by_role('button', name='Anomalies only')
    anomaly_count = anomalies.locator('.domain-activity__filter-count')
    expect(timeline.get_by_text('Question-writing Agent', exact=True)).to_be_visible()
    expect(dns_step).to_be_hidden()
    expect(build_group.locator('details')).to_have_count(1)
    expect(build_group.locator('summary')).to_have_text('2 steps')
    expect(history.locator('#domain-activity-scroll')).to_have_css('overscroll-behavior-y', 'contain')
    expect(page.locator('#domain-control-rail').locator('#domain-activity-history-content')).to_have_count(0)

    role.click()
    expect(dropdown_popup(role).get_by_role('option')).to_have_count(2)
    page.keyboard.press('Escape')
    expect(anomaly_count).to_have_text('0')
    search.fill('CASE-OCEAN-02')
    expect(dns_step).to_be_visible()
    expect(webpage).to_have_count(0)
    expect(timeline.locator('.timeline__chip[data-tone="ok"]')).to_have_count(0)
    search.fill('no-such-event')
    expect(history.get_by_text('No matching activity', exact=True)).to_be_visible()
    history.get_by_role('button', name='Clear filters').click()
    expect(search).to_have_value('')
    expect(build_group).to_have_count(1)

    page.get_by_role('button', name='All details').click()
    expect(webpage).to_be_visible()
    expect(history).to_contain_text('Resolve website address')
    page.get_by_role('button', name='Load older activity').click()
    expect(history).to_contain_text('fixture-model')
    expect(webpage).to_be_visible()
    assert '100' in page_cursors

    expect(anomaly_count).to_have_text('1')
    anomalies.click()
    expect(anomalies).to_have_attribute('aria-pressed', 'true')
    expect(history).to_contain_text('Exit code 23')
    expect(webpage).to_have_count(0)
    anomalies.click()
    expect(anomalies).to_have_attribute('aria-pressed', 'false')
    role.click()
    expect(dropdown_popup(role).get_by_role('option')).to_have_count(3)
    dropdown_popup(role).get_by_role('option', name='Question-review Agent').click()
    expect(history).to_contain_text('fixture-model')
    expect(webpage).to_have_count(0)
    role.click()
    dropdown_popup(role).get_by_role('option', name='All roles').click()
    page.get_by_role('button', name='Key progress').click()
    expect(build_group).to_have_count(1)
    expect(build_group.locator('summary')).to_have_text('3 steps')
    build_group.locator('summary').click()
    expect(build_group.get_by_text('earlier.example.org', exact=True)).to_be_visible()
    expect(dns_step).to_be_visible()
    page.get_by_role('button', name='All details').click()

    active['activity']['latest'] = {
        'id': 140, 'event': 'web_download', 'status': 'progress', 'at': time.time(),
        'job': build_job, 'fields': {'role': 'build', 'host': 'example.org', 'route': 'proxy',
                                     'bytes_received': 1024, 'bytes_total': 4096},
    }
    current_job['network'] = {'event': 'web_download', 'status': 'progress', 'at': time.time(),
                              'host': 'example.org', 'route': 'proxy', 'bytes_received': 1024, 'bytes_total': 4096}
    expect(current).to_contain_text('Download content')
    expect(current).to_contain_text('example.org')
    expect(current).to_contain_text('Proxy')
    expect(current).to_contain_text('25% received')
    expect(history).to_contain_text('fixture-model')
    expect(history.get_by_text('Download content', exact=True)).to_have_count(0)
    page.get_by_role('button', name='Jump to latest activity').click()
    expect(history).to_contain_text('Download content')
    expect(history).to_contain_text('Via proxy')
    if has_gap:
        expect(history).not_to_contain_text('fixture-model')
        page.get_by_role('button', name='Load older activity').click()
        expect(webpage).to_be_visible()
        assert '130' in page_cursors
        page.get_by_role('button', name='Load older activity').click()
    expect(history).to_contain_text('fixture-model')


def test_domain_paused_run_can_add_reference_and_explicitly_change_model(desktop):
    page = desktop
    path = f'/api/domain/{DOMAIN_RUN_ID}'
    token = 'c' * 64
    detail = {'id': DOMAIN_RUN_ID, 'stage': 'build', 'active': False, 'can_add_reference': True,
              'runner': 'pi', 'insights': DOMAIN_INSIGHTS, 'detail_revision': '1',
              'command': {'action': 'run', 'status': 'paused'}, 'references': [],
              'workflow_model_change': {'current': 'old-fixture', 'next': 'new-fixture', 'token': token}}
    actions = []

    def serve(route):
        url = urlsplit(route.request.url)
        if url.path in (path, path + '/summary'):
            return route.fulfill(json=detail)
        if url.path == path + '/records':
            query = parse_qs(url.query)
            rows = [{'id': ref['id'], 'title': ref['label'], 'kind': 'reference', 'status': 'acquired'}
                    for ref in detail['references']] if query['section'] == ['sources'] else []
            return route.fulfill(json={'rows': rows, 'next_page': None, 'total': len(rows)})
        if url.path == path + '/add-reference':
            actions.append(route.request.post_data_json)
            detail['references'] = [{'id': 'reference-text', 'label': 'Reference text', 'status': 'loaded'}]
            detail['detail_revision'] = '2'
            return route.fulfill(json=detail)
        if url.path == path + '/resume':
            actions.append(route.request.post_data_json)
            detail.pop('workflow_model_change')
            return route.fulfill(json=detail)
        return serve_console(route)

    page.route(f'**{path}**', serve)
    page.goto(BASE + '/domain.html?run=' + DOMAIN_RUN_ID)
    expect = playwright.expect
    expect(page.locator('#domain-stage-status')).to_contain_text('Paused')
    page.locator('#domain-work-sources').click()
    page.get_by_role('button', name='Add reference').click()
    dialog = page.get_by_role('dialog', name='Add reference')
    dialog.get_by_role('textbox').fill('Synthetic calibration details.')
    dialog.get_by_role('button', name='Add', exact=True).click()
    expect(dialog).to_be_hidden()
    expect(page.locator('#domain-sources-card .run-record')).to_contain_text('Reference text')
    expect(page.locator('#domain-sources-card .run-record')).to_contain_text('Acquired')
    expect(page.locator('#domain-workflow-model-change')).to_contain_text('new-fixture')
    page.locator('#domain-recovery-note').fill('Use the newly supplied fixture.')
    page.get_by_role('button', name='Switch workflow model and resume').click()
    expect(page.locator('#domain-workflow-model-change')).to_be_hidden()
    assert actions == [
        {'source': {'text': 'Synthetic calibration details.'}},
        {'recovery_note': 'Use the newly supplied fixture.', 'workflow_model_change': token},
    ]


def assert_no_page_overflow(page):
    widths = page.evaluate('''() => {
        const elements = [document.documentElement, document.body, document.querySelector('#console-main')];
        return Object.fromEntries(elements.map(node => [
            node.id || node.tagName, [node.clientWidth, node.scrollWidth]
        ]));
    }''')
    for element, (visible, content) in widths.items():
        assert content <= visible + 1, f'{page.url}: {element} content is {content}px in {visible}px'


def assert_floater_contained(locator):
    playwright.expect(locator).to_be_visible()
    bounds = locator.bounding_box()
    viewport = locator.page.viewport_size
    assert bounds['x'] >= -1 and bounds['y'] >= -1, bounds
    assert bounds['x'] + bounds['width'] <= viewport['width'] + 1, bounds
    assert bounds['y'] + bounds['height'] <= viewport['height'] + 1, bounds
    assert_no_page_overflow(locator.page)


def matches_screenshot(page, reference, screenshot):
    if reference == screenshot:
        return True
    # Chromium can round composited pixels differently by one channel value.
    return page.evaluate('''async screenshots => {
        async function pixels(encoded) {
            const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const canvas = new OffscreenCanvas(image.width, image.height);
            const context = canvas.getContext('2d');
            context.drawImage(image, 0, 0);
            const result = context.getImageData(0, 0, image.width, image.height);
            image.close();
            return result;
        }
        const [expected, actual] = await Promise.all(screenshots.map(pixels));
        return expected.width === actual.width && expected.height === actual.height
            && expected.data.every((value, index) => Math.abs(value - actual.data[index]) <= 1);
    }''', [b64encode(data).decode('ascii') for data in (reference, screenshot)])


@pytest.fixture
def visual_snapshot(tmp_path):
    root = os.getenv('HG_CONSOLE_VISUAL_BASELINE_DIR')
    update = os.getenv('HG_CONSOLE_VISUAL_UPDATE') == '1'
    if update and not root:
        pytest.fail('Set HG_CONSOLE_VISUAL_BASELINE_DIR to capture desktop screenshot baselines')

    def capture(page, width, theme, density, surface):
        if not root or (theme, density, width) not in SCREENSHOT_CASES | TIMELINE_SCREENSHOT_CASES:
            return
        name = f'{surface}-{theme}-{density}-{width}.png'
        reference = Path(root).expanduser() / name
        page.evaluate('''async () => {
            await document.fonts.ready;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }''')
        screenshot = page.screenshot(animations='disabled', caret='hide', scale='css')
        if update:
            reference.parent.mkdir(exist_ok=True, parents=True)
            reference.write_bytes(screenshot)
        elif not reference.is_file() or not matches_screenshot(page, reference.read_bytes(), screenshot):
            actual = tmp_path / name
            actual.write_bytes(screenshot)
            pytest.fail(f'Screenshot differs from or is missing at {reference}. Current capture: {actual}')

    return capture


@pytest.mark.parametrize('theme', ['light', 'dark', 'ink'])
@pytest.mark.parametrize('density,control_px', [('compact', 32), ('default', 36), ('spacious', 40)])
def test_composer_and_launch_visual_controls(desktop, theme, density, control_px):
    page = desktop
    set_appearance(page, theme, density)
    page.goto(BASE + '/domain.html')
    expect = playwright.expect
    expect(page.locator('html')).to_have_attribute('data-theme', theme)
    expect(page.locator('html')).to_have_attribute('data-density', density)
    composer_start = page.locator('#domain-start')
    expect(composer_start).to_be_in_viewport(ratio=1)
    expect(composer_start).to_be_disabled()
    page.locator('#domain-goal').fill('Compare equivalent readings.')
    expect(composer_start).to_be_enabled()
    assert contrast(composer_start) >= 4.5
    logo = page.locator('.sh-logo-mark')
    assert contrast(logo) >= 4.5
    expect(logo).to_have_css('background-color', composer_start.evaluate('button => getComputedStyle(button).backgroundColor'))
    assert_no_page_overflow(page)

    page.goto(BASE + '/launch.html')
    dataset = page.locator('#f-dataset')
    run = page.locator('#go')
    expect(dataset).to_be_visible()
    expect(page.locator('#state')).to_have_attribute('data-tone', 'ok')
    expect(run).to_be_in_viewport(ratio=1)
    assert dataset.bounding_box()['height'] >= control_px - 1
    assert run.bounding_box()['x'] > dataset.bounding_box()['x'] + dataset.bounding_box()['width']
    assert_no_page_overflow(page)


@pytest.mark.parametrize('theme', ['light', 'dark', 'ink'])
@pytest.mark.parametrize('density', ['compact', 'spacious'])
@pytest.mark.parametrize('width', DESKTOP_WIDTHS)
def test_desktop_page_visual_matrix(desktop, visual_snapshot, width, theme, density):
    page = desktop
    page.set_viewport_size({'width': width, 'height': 900})
    set_appearance(page, theme, density)
    expect = playwright.expect

    page.goto(BASE + '/#/runs')
    expect(page.locator('html')).to_have_attribute('data-theme', theme)
    expect(page.locator('html')).to_have_attribute('data-density', density)
    chart = page.get_by_role('img', name='Learning curve · Example run')
    expect(chart.locator('svg').first).to_be_visible()
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, density, 'runs')

    page.goto(BASE + '/harness.html?mode=build&candidate=theme-copy')
    expect(page.locator('#editor').get_by_text("'example'", exact=True)).to_be_visible()
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, density, 'harness')

    page.goto(BASE + '/plugins.html')
    entries = page.locator('#plugin-results li[data-plugin-ref]')
    expect(entries).to_have_count(len(PLUGINS))
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, density, 'plugins')
    entries.first.get_by_role('button', name='View details for ocean-notes', exact=True).click()
    drawer = page.get_by_role('dialog', name='ocean-notes', exact=True)
    expect(drawer.get_by_text(OCEAN_DETAIL['description'], exact=True)).to_be_visible()
    assert_floater_contained(drawer)
    visual_snapshot(page, width, theme, density, 'plugin-details')

    page.goto(BASE + f'/domain.html?run={DOMAIN_RUN_ID}')
    expect(page.get_by_role('heading', level=1)).to_have_count(1)
    expect(page.get_by_role('heading', level=1).locator('#domain-overview')).to_have_text(DOMAIN_RUN['title'])
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, density, 'customization-run')

    page.goto(BASE + '/launch.html')
    expect(page.locator('#state')).to_have_attribute('data-tone', 'ok')
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, density, 'launch')

    dataset = page.locator('#f-dataset')
    dataset.click()
    popup = dropdown_popup(dataset)
    assert_floater_contained(popup)
    page.keyboard.press('Escape')
    expect(popup).to_be_hidden()

    page.locator('#shell-open-settings').click()
    settings = page.get_by_role('dialog', name='Settings', exact=True)
    assert_floater_contained(settings)
    page.keyboard.press('Escape')
    expect(settings).to_be_hidden()

    page.locator('#shell-open-commands').click()
    assert_floater_contained(page.locator('#sh-commands'))


@pytest.mark.parametrize('width', REVIEW_WIDTHS)
def test_flow_pages_align_the_header_and_content_when_the_sidebar_collapses(desktop, width):
    page = desktop
    page.set_viewport_size({'width': width, 'height': 900})
    expect = playwright.expect
    scopes = [
        ('/launch.html', '.page--centered > .page-head', '.page--centered > .sticky-form-layout'),
        ('/submit.html', '.page--centered > .page-head', '.page--centered > div:has(> form[aria-labelledby="submit-form-title"])'),
        ('/evidence.html', '.page--centered > .page-head', '.page--centered > .sticky-form-layout'),
        ('/evolve.html', '.personal-guide > .page-head', '.personal-guide > section'),
        (f'/domain.html?run={DOMAIN_RUN_ID}', '#domain-detail > .page-head', '#domain-run-work-area'),
    ]

    def assert_edges(header, content):
        expect(header).to_be_visible()
        expect(content).to_be_visible()
        bounds = header.bounding_box()
        body = content.bounding_box()
        midpoint = page.locator('#console-main').evaluate(
            'element => element.getBoundingClientRect().left + element.clientLeft + element.clientWidth / 2',
        )
        assert body['x'] == pytest.approx(bounds['x'], abs=1)
        assert body['width'] == pytest.approx(bounds['width'], abs=1)
        assert bounds['x'] + bounds['width'] / 2 == pytest.approx(midpoint, abs=1)
        maximum = page.evaluate('90 * parseFloat(getComputedStyle(document.documentElement).fontSize)')
        assert bounds['width'] <= maximum + 1
        if width == max(REVIEW_WIDTHS):
            assert bounds['width'] == pytest.approx(maximum, abs=1)
        assert_no_page_overflow(page)

    for route, header_selector, content_selector in scopes:
        page.goto(BASE + route)
        header = page.locator(header_selector)
        content = page.locator(content_selector).first
        sidebar = page.locator('#sidebar-toggle')
        expect(sidebar).to_have_attribute('aria-expanded', 'true')
        assert_edges(header, content)
        sidebar.click()
        expect(sidebar).to_have_attribute('aria-expanded', 'false')
        assert_edges(header, content)
        if route == '/launch.html':
            fields = page.locator('section[aria-labelledby="launch-solver"]')
            preflight = page.locator('section[aria-labelledby="launch-preflight"]')
            for property_name in ('background-color', 'border-top-color', 'box-shadow', 'padding-inline-start'):
                expect(preflight).to_have_css(property_name, fields.evaluate(
                    '(element, propertyName) => getComputedStyle(element).getPropertyValue(propertyName)', property_name,
                ))
        sidebar.click()
        expect(sidebar).to_have_attribute('aria-expanded', 'true')


@pytest.mark.parametrize('width', REVIEW_WIDTHS)
@pytest.mark.parametrize('theme', ['light', 'dark', 'ink'])
def test_run_process_and_trace_share_the_timeline_in_desktop_themes(desktop, visual_snapshot, width, theme):
    page = desktop
    page.set_viewport_size({'width': width, 'height': 900 if width == 1280 else 1440})
    set_appearance(page, theme, 'default')
    expect = playwright.expect
    domain_path = f'/api/domain/{DOMAIN_RUN_ID}'
    trace_run_path = f'/api/runs/{RUN["id"]}'
    trace_round_path = trace_run_path + '/rounds/1'
    at = 1_785_000_000
    verified = {
        'id': 3, 'event': 'job', 'status': 'completed', 'at': at + 35, 'job': 'v' * 32,
        'fields': {'role': 'verify', 'elapsed_s': 14},
    }
    source_timeout = {
        'id': 2, 'event': 'web_tls', 'status': 'timeout', 'at': at + 20, 'job': 'b' * 32,
        'fields': {'role': 'build', 'host': 'example.org', 'elapsed_s': 12},
    }
    batch = {
        'id': 1, 'event': 'job', 'status': 'failed', 'at': at, 'job': 'b' * 32,
        'fields': {'role': 'build', 'batch': 1, 'batch_count': 3, 'elapsed_s': 20},
    }
    trace = [
        {'kind': 'command', 'step': 1, 'exit': 0, 'command': 'fixture --check', 'output': 'Fixture check passed', 'command_ms': 125},
        {'kind': 'command', 'step': 2, 'exit': 1, 'command': 'fixture --validate', 'output': 'Synthetic error detail'},
        {'kind': 'reply', 'step': 3, 'text': 'Synthetic model reply.', 'model_ms': 310},
    ]

    def serve(route):
        path = urlsplit(route.request.url).path
        if path in (domain_path, domain_path + '/summary'):
            return route.fulfill(json={**DOMAIN_RUN, 'activity': {'available': True, 'latest': verified}})
        if path == domain_path + '/activity':
            return route.fulfill(json={'events': [verified, source_timeout, batch], 'before': None, 'available': True})
        if path == domain_path + '/prompt':
            return route.fulfill(json={'prompt': 'Review ocean observation data.\nCheck the units, then compare the readings.'})
        if path == trace_run_path:
            return route.fulfill(json={'row': RUN, 'rounds': [{'round': 1, 'traces': 1, 'score': 0}]})
        if path == trace_round_path + '/traces':
            return route.fulfill(json={'tasks': [{'name': 'example.jsonl', 'task_id': 'observation-fixture', 'trial': 1, 'score': 0, 'steps': 3}]})
        if path == trace_round_path + '/trace':
            return route.fulfill(json={'task_id': 'observation-fixture', 'trial': 1, 'score': 0, 'events': trace})
        return route.fallback()

    page.route('**/api/**', serve)
    page.goto(BASE + f'/domain.html?run={DOMAIN_RUN_ID}')
    expect(page.locator('html')).to_have_attribute('data-theme', theme)
    page.locator('#domain-work-activity').click()
    domain = page.locator('#domain-activity-history-content .domain-activity__timeline')
    expect(domain).to_contain_text('Question-review Agent')
    expect(domain).to_contain_text('example.org')
    tones = ('ok', 'bad')
    marker_colors = {}
    for tone in tones:
        marker = domain.locator(f':scope > .timeline__item > .timeline__marker[data-tone="{tone}"]')
        expect(marker).to_have_count(1)
        expect(marker).to_be_visible()
        marker_colors[tone] = marker.evaluate('element => getComputedStyle(element).backgroundColor')
    assert marker_colors['ok'] != marker_colors['bad']
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, 'default', 'run-process-timeline')

    page.goto(BASE + f'/trace.html?run={RUN["id"]}&round=1')
    timeline = page.locator('#tl .timeline')
    expect(timeline.locator('[data-event]')).to_have_count(3)
    for tone, background in marker_colors.items():
        expect(timeline.locator(f'.timeline__item > .timeline__marker[data-tone="{tone}"]')).to_have_css('background-color', background)
    failure = timeline.locator('details[data-event="1"]')
    expect(failure.locator('.timeline__chip[data-tone="bad"]')).to_contain_text('Exit code 1')
    failure.locator('summary').press('Enter')
    expect(failure.get_by_text('Synthetic error detail')).to_be_visible()
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, 'default', 'trace-timeline')


def test_command_panel_pointer_and_keyboard_share_one_active_result(desktop):
    page = desktop
    expect = playwright.expect
    page.goto(BASE + '/domain.html')
    trigger = page.locator('#shell-open-commands')
    trigger.click()
    panel = page.locator('#sh-commands')
    search = panel.locator('input[type=search]')
    launch = panel.get_by_role('button', name='Launch experiment', exact=True)
    active = panel.locator('.command-result[data-active=true]')
    expect(search).to_be_focused()
    bounds = launch.bounding_box()
    x = int(bounds['x'] + bounds['width'] / 2)
    y = int(bounds['y'] + bounds['height'] / 2)
    page.mouse.move(x, y)
    expect(active).to_have_text('Launch experiment')
    expect(search).to_be_focused()

    search.press('ArrowDown')
    expect(active).to_have_text('Trace')
    launch.dispatch_event('pointermove', {
        'bubbles': True, 'pointerType': 'mouse',
        'clientX': x, 'clientY': y,
    })
    expect(active).to_have_text('Trace')
    expect(launch).to_have_css('background-color', 'rgba(0, 0, 0, 0)')
    search.press('Enter')
    expect(page).to_have_url(BASE + '/#/trace')
    expect(panel).to_be_hidden()

    trigger.click()
    expect(search).to_be_focused()
    panel.get_by_role('button', name='Trace', exact=True).focus()
    page.keyboard.press('ArrowDown')
    expect(panel.get_by_role('button', name='Version', exact=True)).to_be_focused()
    launch.hover()
    expect(active).to_have_text('Launch experiment')
    expect(launch).to_be_focused()
    page.keyboard.press('Escape')
    expect(panel).to_be_hidden()
    expect(trigger).to_be_focused()


def test_command_panel_fits_short_results_and_scrolls_long_desktop_lists(desktop):
    page = desktop
    expect = playwright.expect
    page.set_viewport_size({'width': 1280, 'height': 600})
    page.goto(BASE + '/domain.html')
    page.locator('#shell-open-commands').click()
    panel = page.locator('#sh-commands')
    search = panel.locator('input[type=search]')
    rows = panel.locator('.command-result')
    results = panel.locator('.command-results')
    long_height = panel.bounding_box()['height']
    search_top = search.bounding_box()['y']
    assert long_height <= 600 * .78 + 1
    assert results.evaluate('element => element.scrollHeight > element.clientHeight')
    for _ in range(rows.count() - 1):
        search.press('ArrowDown')
    expect(rows.last).to_have_attribute('data-active', 'true')
    expect(rows.last).to_be_in_viewport(ratio=.99)
    assert results.evaluate('element => element.scrollTop') > 0
    expect(search).to_be_focused()

    search.fill('Evidence export')
    expect(rows).to_have_count(1)
    assert panel.bounding_box()['height'] < long_height / 2
    assert search.bounding_box()['y'] == pytest.approx(search_top, abs=1)
    assert not results.evaluate('element => element.scrollHeight > element.clientHeight')
    expect(panel.locator('.command-footer')).to_be_in_viewport(ratio=1)


@pytest.mark.parametrize('theme', ['light', 'dark', 'ink'])
def test_neutral_segment_hover_differs_from_the_control_surface(desktop, theme):
    page = desktop
    set_appearance(page, theme, 'default')
    page.goto(BASE + '/domain.html')
    playwright.expect(page.locator('html')).to_have_attribute('data-theme', theme)
    page.locator('#shell-open-settings').click()
    theme_control = page.locator('#sh-theme')
    inactive = theme_control.get_by_role('button', pressed=False).first
    active = theme_control.get_by_role('button', pressed=True)
    container_color = theme_control.evaluate('node => getComputedStyle(node).backgroundColor')
    active_color = active.evaluate('node => getComputedStyle(node).backgroundColor')
    inactive.hover()
    hover_color = inactive.evaluate('node => getComputedStyle(node).backgroundColor')
    assert hover_color not in (container_color, 'rgba(0, 0, 0, 0)')
    assert contrast(inactive) >= 4.5
    playwright.expect(active).to_have_css('background-color', active_color)


def test_domain_arrow_geometry_and_single_primary_action(desktop):
    page = desktop
    page.goto(BASE + '/domain.html')
    expect = playwright.expect
    start = page.locator('#domain-start')
    harness = page.locator('#domain-harness')
    advanced = page.locator('#domain-advanced-button')
    primary = page.locator('#domain-create-form button[type=submit]')

    def check_action_row():
        expect(primary).to_have_count(1)
        expect(start).to_be_visible()
        expect(harness).to_be_visible()
        start_box, harness_box = page.evaluate(
            """() => ['#domain-start', '#domain-harness']
                .map(selector => document.querySelector(selector).getBoundingClientRect().toJSON())"""
        )
        assert 0 <= start_box['x'] - (harness_box['x'] + harness_box['width']) <= 16
        assert start_box['y'] + start_box['height'] / 2 == pytest.approx(
            harness_box['y'] + harness_box['height'] / 2, abs=2,
        )

    check_action_row()
    expect(start).to_be_disabled()
    expect(start).not_to_contain_text('↑')
    glyph = start.locator('svg')
    expect(glyph).to_be_visible()
    button_box = start.bounding_box()
    glyph_box = glyph.bounding_box()
    assert button_box['width'] == pytest.approx(button_box['height'], abs=1)
    assert 14 <= glyph_box['height'] <= 26
    assert glyph_box['width'] == pytest.approx(glyph_box['height'], abs=1)
    # A fixed vector keeps the arrow shape independent of the browser's selected font.
    expect(glyph).to_have_attribute('viewBox', '0 0 20 20')
    ink = glyph.evaluate('svg => { const {width, height} = svg.getBBox(); return {width, height}; }')
    assert 9 <= ink['height'] <= 12
    assert ink['width'] >= ink['height'] * .5

    page.locator('#domain-goal').fill('Review model behavior.')
    expect(start).to_be_enabled()
    original_box = start.bounding_box()
    advanced.click()
    expect(page.locator('#domain-advanced')).to_be_visible()
    check_action_row()
    assert start.bounding_box() == pytest.approx(original_box, abs=1)
    page.keyboard.press('Escape')
    expect(advanced).to_be_focused()
    check_action_row()


def test_domain_start_arrow_explains_disabled_states_without_a_tab_stop(desktop):
    page = desktop
    expect = playwright.expect
    pending = {}
    posts = []

    def hold_submission(route):
        if route.request.method != 'POST':
            return route.fallback()
        path = urlsplit(route.request.url).path
        posts.append(path)
        pending[path] = route

    page.route('**/api/domain/preview', hold_submission)
    page.route('**/api/domain', hold_submission)
    page.goto(BASE + '/domain.html')
    goal = page.locator('#domain-goal')
    advanced = page.locator('#domain-advanced-button')
    start = page.locator('#domain-start')
    arrow = start.locator('..')
    status = page.locator('#domain-create-status')

    def check_skips_disabled_arrow():
        expect(start).to_be_disabled()
        advanced.focus()
        page.keyboard.press('Tab')
        expect(start).not_to_be_focused()
        expect(arrow).not_to_be_focused()

    expect(page.locator('#domain-harness')).to_contain_text('Codex 0.175.0')
    expect(goal).to_have_accessible_description('Enter a task goal')
    expect(start).to_have_accessible_description('Enter a task goal')
    tooltip = page.locator(f'[role="tooltip"][id="{start.get_attribute("aria-describedby")}"]')
    check_skips_disabled_arrow()
    arrow.hover()
    expect(tooltip).to_have_text('Enter a task goal')

    goal.fill('Compare equivalent readings.')
    expect(goal).not_to_have_attribute('aria-describedby', 'domain-start-requirement')
    expect(start).to_be_enabled()
    expect(start).to_have_accessible_description('Start run (Ctrl/⌘ + Enter)')
    advanced.focus()
    page.keyboard.press('Tab')
    expect(start).to_be_focused()
    with page.expect_request('**/api/domain/preview'):
        page.keyboard.press('Enter')

    expect(status).to_have_text('Checking configuration…')
    expect(start).to_have_accessible_description('Checking configuration…')
    check_skips_disabled_arrow()
    advanced.hover()
    arrow.hover()
    expect(tooltip).to_have_text('Checking configuration…')
    with page.expect_request(lambda request: request.method == 'POST' and request.url == BASE + '/api/domain'):
        pending['/api/domain/preview'].fulfill(json={'ok': True, 'installation': {
            'version': '0.175.0', 'sha256': 'f' * 64,
        }})

    expect(status).to_have_text('Submitting…')
    expect(tooltip).to_have_text('Submitting…')
    expect(start).to_have_accessible_description('Submitting…')
    check_skips_disabled_arrow()
    goal.press('Control+Enter')
    assert posts == ['/api/domain/preview', '/api/domain']
    pending['/api/domain'].fulfill(status=400, json={'error': 'synthetic-failure'})
    expect(start).to_be_enabled()
    expect(start).to_have_accessible_description('Start run (Ctrl/⌘ + Enter)')


def test_domain_version_picker_explains_why_start_is_disabled(desktop):
    page = desktop
    expect = playwright.expect
    page.route('**/api/domain/base-harnesses', lambda route: route.fulfill(json={
        'installations': {'codex': {'modes': {'fixed': [{'version': '0.175.0', 'verified': False}]}}},
    }))
    page.goto(BASE + '/domain.html')
    page.locator('#domain-goal').fill('Compare equivalent readings.')
    picker = page.get_by_role('combobox', name='Codex version')
    start = page.locator('#domain-start')
    expect(picker).to_have_accessible_description('Select a Codex version')
    expect(start).to_be_disabled()
    expect(start).to_have_accessible_description('Select a Codex version')

    page.locator('#domain-advanced-button').focus()
    page.keyboard.press('Tab')
    expect(picker).to_be_focused()
    page.keyboard.press('Enter')
    page.keyboard.press('Enter')
    expect(picker).not_to_have_attribute('aria-describedby', 'domain-start-requirement')
    expect(start).to_be_enabled()


def test_settings_close_discards_proxy_draft_and_errors(desktop):
    page = desktop
    expect = playwright.expect
    saved_url = 'http://saved.example:8080'
    posts = []

    def settings(route):
        if route.request.method == 'POST':
            posts.append(route.request.post_data_json)
            return route.fulfill(status=400, json={'error': 'synthetic-save-failure'})
        return route.fulfill(json={'customization_web_proxy': {'url': saved_url}})

    page.route('**/api/settings', settings)
    page.goto(BASE + '/domain.html')
    opener = page.locator('#shell-open-settings')
    proxy = page.get_by_role('textbox', name='HTTP proxy address')
    form = page.locator('#sh-web-proxy')
    save = form.get_by_role('button', name='Save')
    error = page.locator('#sh-customization-web-proxy-url-error')
    feedback = page.locator('#sh-web-proxy-state')
    opener.click()
    page.locator('#sh-set-nav').get_by_role('button', name='Network').click()
    expect(proxy).to_have_value(saved_url)

    proxy.fill('https://invalid.example:8080')
    proxy.press('Tab')
    expect(proxy).to_have_attribute('aria-invalid', 'true')
    expect(error).to_be_visible()
    expect(save).to_be_disabled()
    page.keyboard.press('Escape')
    expect(opener).to_be_focused()
    opener.click()
    expect(proxy).to_have_value(saved_url)
    expect(error).to_have_count(0)
    expect(save).to_be_disabled()

    staged = 'http://new.example:8081'
    proxy.fill(staged)
    save.click()
    expect(feedback).to_have_text('Could not save network settings.')
    assert posts == [{'customization_web_proxy': {'url': staged}}]
    page.locator('#sh-set-close').click()
    opener.click()
    expect(proxy).to_have_value(saved_url)
    expect(feedback).to_be_hidden()
    expect(save).to_be_disabled()
    assert len(posts) == 1


def test_search_settings_switches_providers_without_reusing_their_keys(desktop):
    page = desktop
    expect = playwright.expect
    setting = 'customization_web_search'
    engines = [('search_std', 'Search-Std'), ('search_pro', 'Search-Pro'),
               ('search_pro_sogou', 'Search-Pro-Sogou'), ('search_pro_quark', 'Search-Pro-Quark')]
    providers = [
        {'id': 'brave', 'label': 'Brave Search API (Web Search)', 'fields': ['api_key']},
        {'id': 'zhipu', 'label': '智谱网络搜索', 'fields': ['engine', 'api_key'], 'default_engine': 'search_std',
         'engines': [{'id': value, 'label': label} for value, label in engines]},
    ]
    profile = {'source': 'server', 'configured': False, 'provider': 'disabled',
               'api_key_set': False, 'providers': providers}
    posts = []

    def settings(route):
        if route.request.method == 'POST':
            payload = route.request.post_data_json[setting]
            posts.append(payload)
            profile.update({key: value for key, value in payload.items() if key != 'api_key'})
            profile.update(source='console', configured=True, api_key_set=True)
        return route.fulfill(json={setting: profile, 'domain_models': {'web_search': profile['configured']}})

    page.route('**/api/settings', settings)
    page.goto(BASE + '/domain.html')
    page.locator('#shell-open-settings').click()
    page.locator('#sh-set-nav').get_by_role('button', name='Network').click()
    form = page.get_by_role('form', name='Web Search')
    selected = form.get_by_role('combobox', name='Search service')
    key = form.locator('input[type=password]')
    save = form.get_by_role('button', name='Save')
    expect(selected).to_have_attribute('value', 'server')
    expect(save).to_be_disabled()

    choose_option(selected, 'zhipu')
    engine = form.get_by_role('combobox', name='Search engine')
    engine.click()
    expect(dropdown_popup(engine).get_by_role('option')).to_have_text([name for _, name in engines])
    choose_option(engine, 'search_pro_quark')
    expect(save).to_be_disabled()
    key.fill('fixture-zhipu-key')
    save.click()
    expect(form.get_by_text('Configured with 智谱网络搜索 (Search-Pro-Quark)')).to_be_visible()
    expect(key).to_have_value('')
    expect(key).to_have_accessible_description('Leave blank to keep the current key')
    assert posts == [{'provider': 'zhipu', 'engine': 'search_pro_quark', 'api_key': 'fixture-zhipu-key'}]

    choose_option(engine, 'search_pro_sogou')
    save.click()
    expect(form.get_by_text('Configured with 智谱网络搜索 (Search-Pro-Sogou)')).to_be_visible()
    assert posts[-1] == {'provider': 'zhipu', 'engine': 'search_pro_sogou'}

    choose_option(selected, 'brave')
    expect(engine).to_have_count(0)
    expect(key).to_have_value('')
    expect(save).to_be_disabled()
    assert len(posts) == 2

    page.locator('#sh-set-close').click()
    page.locator('#domain-advanced-button').click()
    expect(page.locator('#domain-preview-web-search')).to_contain_text('智谱网络搜索 (Search-Pro-Sogou)')


def test_search_settings_offers_brave_web_search_and_llm_context_separately(desktop):
    from harnessgrad.customization.workflow.research import search_environment, search_providers, search_settings

    page = desktop
    expect = playwright.expect
    setting = 'customization_web_search'
    providers = search_providers()
    env = search_environment({}, {'provider': 'brave', 'api_key': 'fixture-web-search-key'})
    posts = []

    def settings(route):
        nonlocal env
        if route.request.method == 'POST':
            patch = route.request.post_data_json[setting]
            posts.append(patch)
            env = search_environment(env, patch)
        return route.fulfill(json={setting: {
            **search_settings(env), 'source': 'console', 'providers': providers,
        }})

    page.route('**/api/settings', settings)
    page.goto(BASE + '/domain.html')
    page.locator('#shell-open-settings').click()
    page.locator('#sh-set-nav').get_by_role('button', name='Network').click()
    form = page.get_by_role('form', name='Web Search')
    selected = form.get_by_role('combobox', name='Search service')
    key = form.locator('input[type=password]')
    save = form.get_by_role('button', name='Save')

    expect(selected).to_have_attribute('value', 'brave')
    expect(key).to_have_accessible_description('Leave blank to keep the current key')
    selected.click()
    options = dropdown_popup(selected)
    expect(options.locator('[data-value="brave"]')).to_contain_text('Web Search')
    expect(options.locator('[data-value="brave-context"]')).to_contain_text('LLM Context')
    choose_option(selected, 'brave-context')
    expect(key).to_have_value('')
    expect(key).to_have_attribute('aria-required', 'true')
    expect(save).to_be_disabled()
    assert not posts

    key.fill('fixture-llm-context-key')
    save.click()
    expect(form.get_by_role('status').filter(has_text='LLM Context')).to_be_visible()
    expect(key).to_have_value('')
    assert posts == [{'provider': 'brave-context', 'api_key': 'fixture-llm-context-key'}]

    choose_option(selected, 'brave')
    expect(key).to_have_value('')
    expect(save).to_be_disabled()


def test_search_settings_offers_new_providers_and_scopes_minimax_keys_to_region(desktop):
    from harnessgrad.customization.workflow.research import search_environment, search_providers, search_settings

    page = desktop
    expect = playwright.expect
    setting = 'customization_web_search'
    providers = search_providers()
    env = {}
    saved_profiles = []

    def settings(route):
        nonlocal env
        if route.request.method == 'POST':
            patch = route.request.post_data_json[setting]
            saved_profiles.append(patch)
            env = search_environment(env, patch)
        return route.fulfill(json={setting: {
            **search_settings(env), 'source': 'console' if saved_profiles else 'server', 'providers': providers,
        }})

    page.route('**/api/settings', settings)
    page.goto(BASE + '/domain.html')
    page.locator('#shell-open-settings').click()
    page.locator('#sh-set-nav').get_by_role('button', name='Network').click()
    form = page.get_by_role('form', name='Web Search')
    selected = form.get_by_role('combobox', name='Search service')
    key = form.locator('input[type=password]')
    save = form.get_by_role('button', name='Save')

    selected.click()
    options = dropdown_popup(selected).get_by_role('option')
    labels = {item['id']: item['label'] for item in providers}
    for service in ('minimax', 'stepfun', 'doubao-custom', 'doubao-global', 'baidu'):
        expect(options.filter(has_text=labels[service])).to_have_attribute('data-value', service)
    choose_option(selected, 'minimax')
    region = form.get_by_role('combobox', name='Region')
    expect(region).to_be_visible()
    choose_option(region, 'cn')
    key.fill('unsaved-mainland-key')
    choose_option(region, 'global')
    expect(key).to_have_value('')
    expect(save).to_be_disabled()
    choose_option(region, 'cn')
    key.fill('fixture-mainland-key')
    save.click()
    expect(key).to_have_value('')
    expect(key).to_have_accessible_description('Leave blank to keep the current key')
    assert saved_profiles == [{'provider': 'minimax', 'engine': 'cn', 'api_key': 'fixture-mainland-key'}]

    choose_option(region, 'global')
    expect(key).to_have_accessible_description('Enter an API key for the selected configuration')
    expect(save).to_be_disabled()
    key.fill('fixture-global-key')
    save.click()
    expect(key).to_have_value('')
    assert saved_profiles[-1] == {'provider': 'minimax', 'engine': 'global', 'api_key': 'fixture-global-key'}

    choose_option(selected, 'baidu')
    edition = form.get_by_role('combobox', name='Edition')
    edition.click()
    for value in ('standard', 'turbo', 'pro'):
        expect(dropdown_popup(edition).locator(f'[role="option"][data-value="{value}"]')).to_be_visible()
    expect(key).to_have_value('')
    expect(save).to_be_disabled()


def test_native_search_settings_keep_model_and_search_probes_separate(desktop):
    page = desktop
    expect = playwright.expect
    profile = {'mode': 'custom', 'base_url': 'https://api.openai.com/v1', 'model': 'fixture-gpt',
               'api_key_set': True, 'wire_api': 'openai-completions'}
    provider = 'disabled'
    model_posts = []
    test_posts = []
    search_posts = []

    def settings_reply():
        ready = profile['wire_api'] == 'openai-responses'
        return {
            'customization': profile,
            'domain_models': {'web_search': provider == 'native' and ready,
                              'workflow': {'model': profile['model'], 'ready': True, 'source': 'saved'}},
            'native_search': {'state': 'ready' if ready else 'unsupported', 'label': 'OpenAI Web Search'},
            'customization_web_search': {
                'provider': provider, 'configured': provider == 'native' and ready, 'source': 'console',
                'api_key_set': False, 'providers': [{'id': 'native', 'label': 'Use workflow model search',
                                                   'label_zh': '使用流程模型的搜索', 'fields': []}],
            },
        }

    def settings(route):
        nonlocal provider
        if route.request.method == 'POST':
            body = route.request.post_data_json
            if 'customization' in body:
                model_posts.append(body['customization'])
                profile['wire_api'] = body['customization']['wire_api']
            else:
                search_posts.append(body['customization_web_search'])
                provider = body['customization_web_search']['provider']
        return route.fulfill(json=settings_reply())

    def probe(route):
        body = route.request.post_data_json
        test_posts.append(body)
        if body.get('check') != 'native_search':
            return route.fulfill(json={'ok': True, 'protocol': 'chat_completions'})
        if 'wire_api' in body:
            state = 'unadapted' if body['wire_api'] == 'openai-completions' else 'not_observed'
            return route.fulfill(json={'ok': False, 'native_search': {'state': state}})
        return route.fulfill(json={'ok': True, 'native_search': {'state': 'succeeded', 'source_count': 2}})

    page.route('**/api/settings', settings)
    page.route('**/api/settings/test', probe)
    page.goto(BASE + '/domain.html')
    page.locator('#shell-open-settings').click()
    sections = page.locator('#sh-set-nav')
    sections.get_by_role('button', name='Models').click()
    row = page.get_by_role('group', name='Customization workflow model')
    saved_probe = row.get_by_role('button', name='Test web search')
    saved_capability = row.locator('#sh-customization-native-capability')
    expect(saved_capability).to_contain_text('Native web search is not supported')
    expect(saved_probe).to_be_disabled()
    row.get_by_role('button', name='Test model', exact=True).click()
    expect(row.locator('#sh-customization-state')).to_contain_text('Model test passed')
    assert test_posts == [{'side': 'customization'}]

    row.get_by_role('button', name='Edit', exact=True).click()
    editor = row.get_by_role('form')
    protocol = editor.get_by_role('combobox', name='API protocol')
    test_draft = editor.get_by_role('button', name='Test web search')
    result = editor.locator('#sh-customization-draft-state')
    expect(protocol).to_have_attribute('value', 'openai-completions')
    test_draft.click()
    expect(result).to_contain_text('Native web search integration is unavailable')
    choose_option(protocol, 'openai-responses')
    test_draft.click()
    expect(result).to_contain_text('The model replied without a search record')
    assert not model_posts
    assert test_posts[-1] == {'side': 'customization', 'check': 'native_search',
                              'base_url': profile['base_url'], 'model': profile['model'], 'api_key': '',
                              'wire_api': 'openai-responses'}
    editor.get_by_role('button', name='Save', exact=True).click()
    expect(saved_capability).to_contain_text('Native web search can be tested')
    expect(saved_probe).to_be_enabled()
    assert model_posts[-1]['wire_api'] == 'openai-responses'
    saved_probe.click()
    expect(row.locator('#sh-customization-state')).to_contain_text('Web search test passed')
    expect(row.locator('#sh-customization-state')).to_contain_text('2 sources')
    assert test_posts[-1] == {'side': 'customization', 'check': 'native_search'}

    sections.get_by_role('button', name='Network').click()
    form = page.get_by_role('form', name='Web Search')
    selected = form.get_by_role('combobox', name='Search service')
    choose_option(selected, 'native')
    expect(selected).to_contain_text('Use workflow model search')
    expect(form.locator('input')).to_have_count(0)
    form.get_by_role('button', name='Save', exact=True).click()
    expect(form.get_by_role('status').filter(has_text='Native web search can be tested')).to_be_visible()
    assert search_posts == [{'provider': 'native'}]


def test_launch_keeps_preflight_visible_while_editing_a_long_form(desktop):
    page = desktop
    page.set_viewport_size({'width': 1440, 'height': 700})
    page.goto(BASE + '/launch.html?baseline=console-measured')
    expect = playwright.expect
    page.locator('#improve-baseline').click()
    expect(page.locator('#f-method')).to_be_visible()
    panel = page.get_by_role('complementary', name='Preflight')
    expect(panel).to_have_css('position', 'sticky')
    main = page.locator('#console-main')
    scroll = main.evaluate('main => { main.scrollTop = 250; return main.scrollTop; }')
    assert scroll > 100
    expect(panel.locator('#go')).to_be_in_viewport(ratio=1)


@pytest.mark.parametrize('route,selector', [('/plugins.html', '#plugin-search'), ('/#/runs', '#f-q')])
def test_search_shortcut_preserves_typing_and_is_inactive_in_modal(desktop, route, selector):
    page = desktop
    page.goto(BASE + route)
    expect = playwright.expect
    field = page.locator(selector)
    expect(field).to_be_visible()
    page.keyboard.press('/')
    expect(field).to_be_focused()
    expect(field).to_have_value('')
    field.press('/')
    expect(field).to_have_value('/')
    page.get_by_role('button', name='Clear search').click()
    expect(field).to_have_value('')
    expect(field).to_be_focused()

    page.locator('#shell-open-settings').click()
    dialog = page.get_by_role('dialog', name='Settings')
    expect(dialog).to_be_visible()
    page.evaluate('''window.addEventListener('keydown', event => {
        if (event.key === '/') window.consoleSlashPrevented = event.defaultPrevented;
    }, { once: true });''')
    page.keyboard.press('/')
    assert page.evaluate('window.consoleSlashPrevented') is False
    expect(dialog).to_be_visible()
    expect(field).not_to_be_focused()


def test_plugin_search_view_and_detail_restore_from_history(desktop):
    page = desktop
    page.goto(BASE + '/plugins.html')
    expect = playwright.expect
    field = page.locator('#plugin-search')
    entries = page.locator('#plugin-results li[data-plugin-ref]')
    expect(entries).to_have_count(len(PLUGINS))
    field.fill('sea-level')
    expect(entries).to_have_count(1)
    page.locator('#plugin-view').get_by_role('button', name='List', exact=True).click()
    page.locator('#plugin-results').get_by_role('button', name='View details for ocean-notes', exact=True).click()
    detail = page.get_by_role('dialog', name='ocean-notes', exact=True)
    expect(detail.get_by_text(OCEAN_DETAIL['description'], exact=True)).to_be_visible()
    assert parse_qs(urlsplit(page.url).query) == {'q': ['sea-level'], 'view': ['list'], 'ref': [OCEAN['ref']]}
    shared_link = page.url

    page.evaluate('history.back()')
    expect(detail).to_be_hidden()
    expect(field).to_have_value('sea-level')
    expect(page.locator('#plugin-results')).to_have_attribute('data-view', 'list')
    page.evaluate('history.forward()')
    expect(detail).to_be_visible()
    expect(page).to_have_url(shared_link)

    page.reload()
    expect(field).to_have_value('sea-level')
    expect(page.locator('#plugin-results')).to_have_attribute('data-view', 'list')
    expect(entries).to_have_count(1)
    expect(detail.get_by_text(OCEAN_DETAIL['description'], exact=True)).to_be_visible()


def test_wide_plugin_grid_keeps_drawer_heading_and_close_control_visible(desktop):
    page = desktop
    page.set_viewport_size({'width': 1800, 'height': 900})
    page.emulate_media(reduced_motion='no-preference')
    usage = '\n'.join(f'Observation step {index}' for index in range(80))
    page.route('**/api/plugins/detail?*', lambda route: route.fulfill(json={'plugin': {**OCEAN_DETAIL, 'usage': usage}}))
    page.goto(BASE + '/plugins.html')
    expect = playwright.expect
    entries = page.locator('#plugin-results li[data-plugin-ref]')
    expect(entries).to_have_count(len(PLUGINS))
    boxes = [entry.bounding_box() for entry in entries.all()]
    assert all(box['y'] == pytest.approx(boxes[0]['y'], abs=1) for box in boxes[:4])
    assert boxes[4]['y'] > boxes[0]['y']

    opener = entries.first.get_by_role('button', name='View details for ocean-notes', exact=True)
    opener.click()
    drawer = page.get_by_role('dialog', name='ocean-notes', exact=True)
    heading = drawer.get_by_role('heading', name='ocean-notes', exact=True)
    close = drawer.get_by_role('button', name='Close plugin details')
    expect(drawer.get_by_role('heading', name='Usage', exact=True)).to_be_visible()
    drawer.evaluate('dialog => Promise.all(dialog.getAnimations().map(animation => animation.finished))')
    assert 'display' in drawer.evaluate('dialog => getComputedStyle(dialog).transitionProperty')
    before = heading.bounding_box()
    content = drawer.locator('.drawer__body')
    scroll = content.evaluate('body => { body.scrollTop = body.scrollHeight; return body.scrollTop; }')
    assert scroll > 200
    assert heading.bounding_box() == pytest.approx(before, abs=1)
    expect(close).to_be_in_viewport(ratio=1)

    page.keyboard.press('Escape')
    expect(drawer).to_be_hidden()
    expect(opener).to_be_focused()
