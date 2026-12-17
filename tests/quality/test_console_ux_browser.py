"""Offline desktop visual and interaction checks against the Console bundle."""

import os
from base64 import b64encode
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

from console.uat.dropdowns import choose_option, dropdown_popup
from test_console_plugins_browser import OCEAN, OCEAN_DETAIL, PLUGINS, STANDALONE_LIBRARY
from test_console_theme_browser import BASE, CUSTOMIZATION_SETTINGS, CUSTOMIZATION_STATUS, RUN, serve_console

playwright = pytest.importorskip('playwright.sync_api')
PREVIEW = {
    'preflight': {'ok': True},
    'argv': ['python3', 'driver.py', '--dataset', 'fixture', '--harness', 'loop'],
    'scope': {'dataset': 'fixture', 'side': 'train', 'sampling': 'all', 'task_count': 12,
              'solver': {'backend': 'mock', 'model': 'mock'}, 'editor': {'method': 'none', 'active': False}},
}
CUSTOMIZATION_SUMMARY = {
    'id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'title': 'Review ocean observation data.',
    'stage': 'unchanged', 'mode': 'offline', 'harness': 'pi', 'harnessVersion': '2.0',
    'createdAt': 1_785_000_000_000, 'updatedAt': 1_785_000_035_000,
}
CUSTOMIZATION_RUN = {
    **CUSTOMIZATION_SUMMARY, 'goal': CUSTOMIZATION_SUMMARY['title'], 'policy': 'independent',
    'actor': 'fixture', 'planner': 'fixture', 'activities': [],
    'steps': [
        {'tool': 'fetch_source', 'summary': 'Could not load example.org', 'outcome': 'error',
         'startedAt': 1_785_000_000_000, 'endedAt': 1_785_000_002_000},
        {'tool': 'finish', 'summary': 'Keep existing behavior.', 'outcome': 'done',
         'startedAt': 1_785_000_002_000, 'endedAt': 1_785_000_035_000},
    ],
}
CUSTOMIZATION_PATH = '/domain.html?run=' + CUSTOMIZATION_RUN['id']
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
            if url.path == '/api/customization/runs':
                assert route.request.method == 'GET'
                return route.fulfill(json=[CUSTOMIZATION_SUMMARY])
            if url.path == '/api/customization/runs/' + CUSTOMIZATION_RUN['id']:
                assert route.request.method == 'GET'
                return route.fulfill(json=CUSTOMIZATION_RUN)
            if url.path == '/api/customization/catalog':
                return route.fulfill(json=[])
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


def test_customize_harness_submits_once_and_reopens_the_same_run_from_history(desktop):
    page = desktop
    expect = playwright.expect
    submissions = []

    def accept_run(route):
        if route.request.method == 'POST':
            submissions.append(route.request.post_data_json)
            return route.fulfill(json=CUSTOMIZATION_RUN)
        return route.fallback()

    page.route('**/api/customization/runs', accept_run)
    page.goto(BASE + '/domain.html')
    expect(page.get_by_role('heading', level=1)).to_have_text('Customize Harness')
    expect(page.locator('#customization-start')).to_be_disabled()
    goal = page.get_by_role('textbox', name='Customization goal')
    goal.fill(CUSTOMIZATION_RUN['goal'])
    choose_option(page.locator('#customization-harness'), 'pi')
    expect(page.locator('#customization-version')).to_have_attribute('value', '2.0')
    page.locator('#sidebar a[href="/plugins.html"]').click()
    page.get_by_role('alertdialog').get_by_role('button', name='Stay here').click()
    expect(goal).to_have_value(CUSTOMIZATION_RUN['goal'])

    goal.press('Control+Enter')
    expect(page).to_have_url(BASE + CUSTOMIZATION_PATH)
    expect(page.locator('#customization-stage')).to_have_attribute('data-stage', 'unchanged')
    expect(page.locator('#sidebar a[aria-current="page"]')).to_have_attribute('href', '/domain.html')
    page.get_by_role('link', name='New customization').click()
    expect(page).to_have_url(BASE + '/domain.html')
    expect(goal).to_have_value('')
    page.get_by_role('button', name='Run history').click()
    history = page.locator('#customization-history').get_by_role('link', name=CUSTOMIZATION_RUN['title'])
    expect(history).to_have_attribute('href', CUSTOMIZATION_PATH)
    with page.expect_request(BASE + '/api/customization/runs/' + CUSTOMIZATION_RUN['id']):
        history.click()
    expect(page).to_have_url(BASE + CUSTOMIZATION_PATH)
    expect(page.get_by_role('heading', name=CUSTOMIZATION_RUN['title'], exact=True)).to_be_visible()
    assert len(submissions) == 1
    request = submissions[0]
    assert request.pop('operationId')
    assert request == {key: CUSTOMIZATION_RUN[key] for key in ('goal', 'harness', 'harnessVersion', 'policy')}


def test_customization_preserves_opencode_version_when_testing_both_chat_targets(desktop):
    page = desktop
    expect = playwright.expect
    status = {**CUSTOMIZATION_STATUS, 'harnesses': [
        {'id': 'pi', 'versions': ['1.10.0']}, {'id': 'opencode', 'versions': ['2.5.1', '2.5.0']},
    ]}
    actor = {'model': 'mimo-v2.6-flash', 'baseUrl': 'https://fixture.test/v1', 'thinkingLevel': 'on'}
    settings = {**CUSTOMIZATION_SETTINGS, 'actor': {**actor, 'hasKey': True, 'overridden': False}}
    run = {**CUSTOMIZATION_RUN, 'harness': 'opencode', 'harnessVersion': '2.5.0'}
    page.route('**/api/customization/status', lambda route: route.fulfill(json=status))
    page.route('**/api/customization/settings', lambda route: route.fulfill(json=settings))
    page.route('**/api/customization/settings/test',
               lambda route: route.fulfill(json={'message': 'Chat Completions 已返回完整的流式回复。'}))
    page.route('**/api/customization/runs',
               lambda route: route.fulfill(json=run if route.request.method == 'POST' else [run]))
    page.route('**/api/customization/runs/' + run['id'], lambda route: route.fulfill(json=run))
    page.goto(BASE + '/domain.html')
    harness = page.locator('#customization-harness')
    version = page.locator('#customization-version')
    expect(harness).to_have_attribute('value', 'pi')
    expect(version).to_have_attribute('value', '1.10.0')
    choose_option(harness, 'opencode')
    expect(harness).to_contain_text('OpenCode')
    expect(version).to_have_attribute('value', '2.5.1')
    choose_option(version, '2.5.0')
    page.locator('#customization-environment-trigger').click()
    page.locator('#customization-settings-tab-actor').click()
    target = page.locator('#customization-settings-harness')
    for name in ('opencode', 'pi'):
        if name == 'pi':
            choose_option(target, name)
        expect(target).to_have_attribute('value', name)
        expect(target).to_contain_text('Chat Completions')
        with page.expect_request(BASE + '/api/customization/settings/test') as probe:
            page.locator('#customization-settings-test').click()
        assert probe.value.post_data_json == {'target': name, 'revision': 'r1', 'actor': actor}
        expect(page.locator('#customization-settings-message')).to_contain_text('Chat Completions')
    page.get_by_role('button', name='Done', exact=True).click()
    expect(harness).to_have_attribute('value', 'opencode')
    expect(version).to_have_attribute('value', '2.5.0')
    page.locator('#customization-goal').fill(run['goal'])
    with page.expect_request(BASE + '/api/customization/runs') as submission:
        page.locator('#customization-start').click()
    for key in ('harness', 'harnessVersion'):
        assert submission.value.post_data_json[key] == run[key]
    expect(page).to_have_url(BASE + CUSTOMIZATION_PATH)
    page.get_by_role('button', name='Project history').click()
    expect(page.locator('#customization-history').get_by_role('link')).to_contain_text('OpenCode 2.5.0')


def test_customization_service_outage_keeps_the_draft_and_standalone_library_available(desktop):
    page = desktop
    expect = playwright.expect
    unavailable = True

    def serve(route):
        if unavailable:
            return route.fulfill(status=503, json={'message': '请启动定制服务'})
        return route.fallback()

    page.route('**/api/health', lambda route: route.fulfill(json={'running': [], 'customization': not unavailable}))
    page.route('**/api/customization/**', serve)
    page.goto(BASE + '/domain.html')
    alert = page.locator('#console-main').get_by_role('alert')
    expect(alert).to_contain_text('node customization/src/main.ts 4460')
    goal = page.locator('#customization-goal')
    goal.fill('Keep this draft.')
    expect(page.locator('#customization-start')).to_be_disabled()
    unavailable = False
    alert.get_by_role('button', name='Retry').click()
    expect(alert).to_be_hidden()
    expect(goal).to_have_value('Keep this draft.')
    expect(page.locator('#customization-start')).to_be_enabled()

    unavailable = True
    page.goto(BASE + '/plugins.html')
    expect(page.locator('#customization-library-title')).to_have_text('Plugin library')
    expect(alert).to_contain_text('node customization/src/main.ts 4460')
    expect(page.locator('#customization-manage')).to_be_disabled()
    page.get_by_role('link', name='Standalone plugin library', exact=True).click()
    expect(page).to_have_url(BASE + STANDALONE_LIBRARY)
    expect(page.locator('#plugin-library-title')).to_have_text('Standalone plugin library')
    expect(page.locator('#plugin-results li[data-plugin-ref]')).to_have_count(len(PLUGINS))
    page.locator('#console-main').get_by_role('link', name='Plugin library', exact=True).click()
    expect(page).to_have_url(BASE + '/plugins.html')
    expect(alert).to_be_visible()
    unavailable = False
    alert.get_by_role('button', name='Retry').click()
    expect(alert).to_be_hidden()
    expect(page.locator('#customization-manage')).to_be_enabled()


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
    composer_start = page.locator('#customization-start')
    expect(composer_start).to_be_in_viewport(ratio=1)
    expect(composer_start).to_be_disabled()
    page.locator('#customization-goal').fill('Compare equivalent readings.')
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

    page.goto(BASE + STANDALONE_LIBRARY)
    entries = page.locator('#plugin-results li[data-plugin-ref]')
    expect(entries).to_have_count(len(PLUGINS))
    assert_no_page_overflow(page)
    visual_snapshot(page, width, theme, density, 'plugins')
    entries.first.get_by_role('button', name='View details for ocean-notes', exact=True).click()
    drawer = page.get_by_role('dialog', name='ocean-notes', exact=True)
    expect(drawer.get_by_text(OCEAN_DETAIL['description'], exact=True)).to_be_visible()
    assert_floater_contained(drawer)
    visual_snapshot(page, width, theme, density, 'plugin-details')

    page.goto(BASE + CUSTOMIZATION_PATH)
    expect(page.get_by_role('heading', level=1)).to_have_text('Customize Harness')
    expect(page.get_by_role('heading', name=CUSTOMIZATION_RUN['title'], exact=True)).to_be_visible()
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
        (CUSTOMIZATION_PATH, '.page--centered > .page-head', '.customization-run'),
    ]

    def assert_edges(header, content, *, customization):
        expect(header).to_be_visible()
        expect(content).to_be_visible()
        bounds = header.bounding_box()
        body = content.bounding_box()
        midpoint = page.locator('#console-main').evaluate(
            'element => element.getBoundingClientRect().left + element.clientLeft + element.clientWidth / 2',
        )
        assert body['x'] + body['width'] / 2 == pytest.approx(midpoint, abs=1)
        max_content = page.evaluate('80 * parseFloat(getComputedStyle(document.documentElement).fontSize)')
        expected_width = min(bounds['width'], max_content) if customization else bounds['width']
        assert body['width'] == pytest.approx(expected_width, abs=1)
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
        assert_edges(header, content, customization=route == CUSTOMIZATION_PATH)
        sidebar.click()
        expect(sidebar).to_have_attribute('aria-expanded', 'false')
        assert_edges(header, content, customization=route == CUSTOMIZATION_PATH)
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
    trace_run_path = f'/api/runs/{RUN["id"]}'
    trace_round_path = trace_run_path + '/rounds/1'
    trace = [
        {'kind': 'command', 'step': 1, 'exit': 0, 'command': 'fixture --check', 'output': 'Fixture check passed', 'command_ms': 125},
        {'kind': 'command', 'step': 2, 'exit': 1, 'command': 'fixture --validate', 'output': 'Synthetic error detail'},
        {'kind': 'reply', 'step': 3, 'text': 'Synthetic model reply.', 'model_ms': 310},
    ]

    def serve(route):
        path = urlsplit(route.request.url).path
        if path == trace_run_path:
            return route.fulfill(json={'row': RUN, 'rounds': [{'round': 1, 'traces': 1, 'score': 0}]})
        if path == trace_round_path + '/traces':
            return route.fulfill(json={'tasks': [{'name': 'example.jsonl', 'task_id': 'observation-fixture', 'trial': 1, 'score': 0, 'steps': 3}]})
        if path == trace_round_path + '/trace':
            return route.fulfill(json={'task_id': 'observation-fixture', 'trial': 1, 'score': 0, 'events': trace})
        return route.fallback()

    page.route('**/api/**', serve)
    page.goto(BASE + CUSTOMIZATION_PATH)
    expect(page.locator('html')).to_have_attribute('data-theme', theme)
    expect(page.locator('#hg-tab-overview')).to_have_attribute('aria-selected', 'true')
    page.locator('#hg-tab-process').click()
    actions = page.locator('.hg-process-list')
    expect(page.locator('.hg-operation')).to_contain_text('Keep existing behavior.')
    actions.locator('[data-status="error"]').click()
    expect(page.locator('.hg-operation')).to_contain_text('example.org')
    page.get_by_role('button', name='Issues only').click()
    expect(actions.get_by_role('button')).to_have_count(1)
    page.get_by_role('button', name='Issues only').click()
    expect(actions).to_contain_text('Keep existing behavior.')
    expect(actions).to_contain_text('example.org')
    marker_colors = {}
    for tone, scope in [('ok', page.locator('#customization-stage')), ('bad', actions)]:
        marker = scope.locator(f'.timeline__marker[data-tone="{tone}"]')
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


def test_customization_process_pauses_following_history_and_applies_parallel_updates(desktop):
    page = desktop
    expect = playwright.expect
    run = {**CUSTOMIZATION_RUN, 'stage': 'validating', 'steps': []}
    start = run['updatedAt']
    page.route(BASE + '/api/customization/runs/' + run['id'], lambda route: route.fulfill(json=run))
    page.add_init_script('''window.EventSource = class {
        constructor(url) { this.url = url; window.runEvents = this; }
        close() { if (window.runEvents === this) window.runEvents = null; }
    }''')
    page.goto(BASE + CUSTOMIZATION_PATH)
    page.wait_for_function('() => window.runEvents?.onmessage && window.runEvents.url.endsWith("/events?delta=1")')

    def send(frame):
        page.evaluate('''frame => window.runEvents.onmessage(
            new MessageEvent("message", {data: JSON.stringify(frame)}))''', frame)

    def append(sequence, offset, activities):
        send({'kind': 'delta', 'id': run['id'], 'sequence': sequence, 'from': offset, 'activities': activities,
              'changes': {'updatedAt': activities[-1]['at']}, 'unset': []})

    def operation(offset, tool, state):
        return {'at': start + offset, 'role': 'reviewer', 'text': tool,
                'trace': {'operationId': tool, 'work': 'acceptance', 'tool': tool, 'state': state}}

    initial = [{'at': start + i, 'role': 'service', 'text': f'Checkpoint {i}'} for i in range(50)]
    initial.extend([operation(50, 'verify_python', 'started'), operation(51, 'inspect_execution', 'started')])
    send({**run, 'activities': initial, 'updatedAt': initial[-1]['at']})
    jobs = page.locator('.hg-live-job')
    timeline = page.locator('.hg-process-list')
    rows = timeline.get_by_role('button')
    follow = page.get_by_role('button', name='Follow latest')
    at_bottom = 'el => el.scrollHeight > el.clientHeight && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1'
    expect(jobs).to_have_count(2)
    expect(timeline.locator('[data-status="live"]')).to_have_count(2)
    expect(follow).to_have_attribute('aria-pressed', 'true')
    assert timeline.evaluate(at_bottom)

    position = timeline.evaluate('el => { el.scrollTop = el.scrollHeight / 3; return el.scrollTop; }')
    expect(follow).to_have_attribute('aria-pressed', 'false')
    updates = [operation(52, 'verify_python', 'completed'),
               {'at': start + 53, 'role': 'service', 'text': 'New checkpoint while browsing'}]
    append(1, len(initial), updates)
    expect(rows.last).to_contain_text('New checkpoint while browsing')
    expect(jobs).to_have_count(1)
    expect(jobs).to_contain_text('Inspect an answer')
    expect(timeline.locator('[data-tool="verify_python"]')).to_have_attribute('data-status', 'done')
    expect(timeline.locator('[data-tool="inspect_execution"]')).to_have_attribute('data-status', 'live')
    expect(follow).to_have_attribute('aria-pressed', 'false')
    assert abs(timeline.evaluate('el => el.scrollTop') - position) <= 1

    follow.click()
    expect(follow).to_have_attribute('aria-pressed', 'true')
    assert timeline.evaluate(at_bottom)
    append(2, len(initial) + len(updates), [{'at': start + 54, 'role': 'service', 'text': 'Newest checkpoint'}])
    expect(rows.last).to_contain_text('Newest checkpoint')
    expect(rows.last).to_have_attribute('aria-pressed', 'true')
    assert timeline.evaluate(at_bottom)

    search = page.get_by_role('searchbox', name='Search activity')
    search.fill('Checkpoint 17')
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text('Checkpoint 17')
    search.fill('')
    expect(rows.last).to_contain_text('Newest checkpoint')
    expect(jobs).to_have_count(1)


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


def test_customization_arrow_geometry_and_single_primary_action(desktop):
    page = desktop
    page.goto(BASE + '/domain.html')
    expect = playwright.expect
    start = page.locator('#customization-start')
    version = page.locator('#customization-version')
    settings = page.locator('#customization-environment-trigger')
    primary = page.locator('#customization-create button[type=submit]')

    def check_action_row():
        expect(primary).to_have_count(1)
        expect(start).to_be_visible()
        expect(version).to_be_visible()
        start_box, version_box = page.evaluate(
            """() => ['#customization-start', '#customization-version']
                .map(selector => document.querySelector(selector).getBoundingClientRect().toJSON())"""
        )
        assert 0 <= start_box['x'] - (version_box['x'] + version_box['width']) <= 16
        assert start_box['y'] + start_box['height'] / 2 == pytest.approx(
            version_box['y'] + version_box['height'] / 2, abs=2,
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

    page.locator('#customization-goal').fill('Review model behavior.')
    expect(start).to_be_enabled()
    original_box = start.bounding_box()
    settings.click()
    expect(page.locator('#customization-settings')).to_be_visible()
    check_action_row()
    assert start.bounding_box() == pytest.approx(original_box, abs=1)
    page.keyboard.press('Escape')
    expect(settings).to_be_focused()
    check_action_row()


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


@pytest.mark.parametrize('route,selector', [
    ('/plugins.html', '#customization-library-search'), (STANDALONE_LIBRARY, '#plugin-search'), ('/#/runs', '#f-q'),
])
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
    page.goto(BASE + STANDALONE_LIBRARY)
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
    assert parse_qs(urlsplit(page.url).query) == {
        'library': ['standalone'], 'q': ['sea-level'], 'view': ['list'], 'ref': [OCEAN['ref']],
    }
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
    page.goto(BASE + STANDALONE_LIBRARY)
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
