"""Offline desktop browser coverage of shared Console theme colors."""
import os
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

from console.uat.dropdowns import dropdown_popup
from console.web.transport import static_path

playwright = pytest.importorskip('playwright.sync_api')
STATIC = Path(__file__).resolve().parents[2] / 'console' / 'static'
BASE = 'http://console.test'
RUN = {
    'id': 'fixture-run', 'pretty': 'Example run', 'dataset': 'synthetic',
    'harness': 'fixture', 'pool': 'validation', 'status': 'done', 'kind': 'study',
    'has_curve': True, 'rounds': 2,
}
FAILED_RUN = {
    **RUN, 'id': 'fixture-failed', 'pretty': 'Example failure',
    'status': 'failed', 'launch_exit_code': 1, 'has_curve': False,
}
PEER = {**RUN, 'id': 'fixture-peer', 'pretty': 'Comparable run'}
OTHER_POOL = {**RUN, 'id': 'fixture-other', 'pretty': 'Other pool', 'pool': 'test'}
ROUNDS = [
    {'round': 0, 'score': .25, 'calls_per_task': 0},
    {'round': 1, 'score': .75, 'calls_per_task': None},
]
PYTHON_SOURCE = "def build():\n    return 'example'"
HARNESS_FILES = {'example.py': PYTHON_SOURCE, 'config.json': '{"limit": 42}'}


def serve_console(route):
    request = route.request
    url = urlparse(request.url)
    if url.netloc != 'console.test':
        return route.abort()
    if url.path == '/api/launch/preview' and request.method == 'POST':
        return route.fulfill(json={'preflight': {'ok': False, 'error': 'synthetic-preflight'}})
    if request.method != 'GET':
        return route.abort()
    if url.path == '/api/runs':
        return route.fulfill(json={'rows': [RUN, FAILED_RUN, PEER, OTHER_POOL]})
    for row in (RUN, PEER, OTHER_POOL):
        if url.path == '/api/runs/' + row['id']:
            rounds = [ROUNDS[0], {**ROUNDS[1], 'score': .55}] if row == PEER else ROUNDS
            return route.fulfill(json={'row': row, 'rounds': rounds})
    if url.path == '/api/scenarios':
        return route.fulfill(json={'items': []})
    if url.path == '/api/launch/form':
        return route.fulfill(json={'datasets': [{'name': 'fixture'}], 'harnesses': ['loop']})
    if url.path == '/api/custom-methods/template':
        return route.fulfill(json={'source': PYTHON_SOURCE})
    if url.path == '/api/harness/candidates':
        return route.fulfill(json={'rows': [{'dir': 'theme-copy', 'files': list(HARNESS_FILES)}]})
    if url.path == '/api/harness/file':
        path = parse_qs(url.query)['path'][0]
        return route.fulfill(json={'text': HARNESS_FILES[path]})
    if url.path == '/api/domain/base-harnesses':
        return route.fulfill(json={'harnesses': ['loop', 'codex']})
    if url.path == '/api/submissions/fixture-failed':
        return route.fulfill(json={
            'submission_id': 'fixture-failed', 'status': 'failed',
            'error': {'code': 'sandbox-unavailable', 'detail': 'Synthetic failure'},
        })
    if url.path.startswith('/api/'):
        return route.fulfill(json={})
    file = static_path(url.path, root=STATIC)
    if file is None:
        return route.fulfill(status=404)
    return route.fulfill(path=file)


@pytest.fixture(scope='module')
def desktop_browser():
    engine = os.environ.get('HG_CONSOLE_DROPDOWN_ENGINE', 'chromium')
    with playwright.sync_playwright() as p:
        try:
            browser = getattr(p, engine).launch()
        except playwright.Error as exc:
            pytest.skip(f'{engine} unavailable: {exc}')
        yield browser
        browser.close()


@pytest.fixture(params=['light', 'dark'])
def themed_page(desktop_browser, request):
    theme = request.param
    context = desktop_browser.new_context(locale='en-US', viewport={'width': 1440, 'height': 900})
    context.add_init_script(f"localStorage.setItem('hg.theme', '{theme}');")
    context.route('**/*', serve_console)
    yield context.new_page(), theme
    context.close()


def palette(page, theme):
    playwright.expect(page.locator('html')).to_have_attribute('data-theme', theme)
    return page.evaluate("""tokens => {
        const probe = document.createElement('span');
        document.documentElement.append(probe);
        const colors = Object.fromEntries(tokens.map(token => {
            probe.style.color = `var(--${token})`;
            return [token, getComputedStyle(probe).color];
        }));
        probe.remove();
        return colors;
    }""", ['accent', 'accent-ink', 'accent-soft', 'accent-line', 'backdrop', 'bad', 'bad-soft', 'bad-line',
           'code-name', 'code-number', 'n-0', 'n-200', 'n-900', 'ok-soft', 'surface-glass', 'warn'])


def expect_error_palette(locator, colors):
    expect = playwright.expect
    expect(locator).to_be_visible()
    expect(locator).to_have_css('background-color', colors['bad-soft'])
    expect(locator).to_have_css('border-top-color', colors['bad-line'])
    expect(locator).to_have_css('color', colors['bad'])


def switch_theme(page, theme):
    page.get_by_role('button', name='Settings', exact=True).click()
    page.get_by_role('dialog', name='Settings').locator(f'#sh-theme [data-theme="{theme}"]').click()
    page.keyboard.press('Escape')
    return palette(page, theme)


def expect_python_palette(editor, colors, literal):
    expect = playwright.expect
    expect(editor.get_by_text('return', exact=True)).to_have_css('color', colors['accent-ink'])
    expect(editor.get_by_text('build', exact=True)).to_have_css('color', colors['code-name'])
    expect(editor.get_by_text(literal, exact=True)).to_have_css('color', colors['warn'])


def test_harness_code_and_diff_follow_live_theme_changes(themed_page):
    page, theme = themed_page
    page.goto(BASE + '/harness.html?mode=build&candidate=theme-copy')
    expect = playwright.expect

    editor = page.locator('#editor')
    expect(editor).to_be_visible()
    colors = palette(page, theme)
    expect_python_palette(editor, colors, "'example'")
    expect(page.locator('.harness-editor .cm-gutters')).to_have_css('border-right-color', colors['n-200'])

    edited_source = PYTHON_SOURCE + ", 42"
    editor.fill(edited_source)
    page.get_by_role('button', name='Compare edits').click()
    diff = page.get_by_role('region', name='File changes')
    before = diff.locator('.cm-merge-a')
    after = diff.locator('.cm-merge-b')
    expect_python_palette(before, colors, "'example'")
    expect_python_palette(after, colors, "'example'")
    expect(after.get_by_text('42', exact=True)).to_have_css('color', colors['code-number'])

    colors = switch_theme(page, 'dark' if theme == 'light' else 'light')
    expect_python_palette(before, colors, "'example'")
    expect_python_palette(after, colors, "'example'")
    expect(before.locator('.cm-changedLine')).to_have_css('background-color', colors['bad-soft'])
    expect(after.locator('.cm-changedLine')).to_have_css('background-color', colors['ok-soft'])

    page.get_by_role('button', name='Back to editor').click()
    expect_python_palette(editor, colors, "'example'")
    expect(editor.get_by_text('42', exact=True)).to_have_css('color', colors['code-number'])
    page.locator('[data-path="config.json"]').click()
    page.get_by_role('alertdialog').get_by_role('button', name='Leave', exact=True).click()
    expect(editor.get_by_text('"limit"', exact=True)).to_have_css('color', colors['code-name'])
    expect(editor.get_by_text('42', exact=True)).to_have_css('color', colors['code-number'])


def test_method_source_follows_live_theme_changes(themed_page):
    page, theme = themed_page
    page.goto(BASE + '/launch.html')
    page.get_by_text('Create a custom RSI method', exact=True).click()
    page.get_by_role('button', name='Load no-op template').click()

    editor = page.get_by_label('Python method source')
    playwright.expect(editor).to_contain_text('example')
    expect_python_palette(editor, palette(page, theme), "'example'")
    colors = switch_theme(page, 'dark' if theme == 'light' else 'light')
    expect_python_palette(editor, colors, "'example'")
    playwright.expect(page.locator('#custom-method-source .cm-gutters')).to_have_css('border-right-color', colors['n-200'])


def test_runs_colors_follow_the_selected_theme(themed_page):
    page, theme = themed_page
    page.goto(BASE + '/#/runs')
    colors = palette(page, theme)
    expect = playwright.expect

    kinds = page.get_by_role('group', name='Run type')
    kind = kinds.locator('[aria-pressed="true"]')
    marker = kinds.locator('.segmented-indicator')
    expect(marker).to_be_visible()
    expect(marker).to_have_css('background-color', colors['accent-soft'])
    assert colors['accent-line'] in marker.evaluate('element => getComputedStyle(element).boxShadow')
    assert marker.bounding_box() == pytest.approx(kind.bounding_box(), abs=1)
    expect(kind).to_have_css('color', colors['accent-ink'])
    expect(page.locator('#runs-table tr[data-active="true"]')).to_have_css('background-color', colors['accent-soft'])

    accent = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()")
    curve = page.get_by_role('img', name='Learning curve · Example run')
    expect(curve.locator(f'svg path[stroke="{accent}"]')).to_have_css('stroke', colors['accent'])
    points = curve.locator(f'svg path[fill="{accent}"]')
    expect(points).to_have_count(2)
    for point in points.all():
        expect(point).to_have_css('fill', colors['accent'])

    page.get_by_role('button', name='Score vs. calls').click()
    scatter = page.get_by_role('img', name='Score vs. calls · Example run')
    expect(scatter.locator(f'svg path[fill="{accent}"]')).to_have_count(1)

    failure = page.locator('#runs-table tr[data-run="fixture-failed"] .badge')
    expect_error_palette(failure, colors)

    page.get_by_role('button', name='Learning curve').click()
    page.get_by_role('button', name='Pin to compare').click()
    page.locator('tr[data-run="fixture-peer"] .run-select').click()
    comparison = page.get_by_role('img', name='Learning curve · Comparable run, Example run')
    expect(comparison.locator('svg')).to_be_visible()
    alternative = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--warn').trim()")
    expect(comparison.locator(f'svg path[stroke="{alternative}"][fill="none"]')).to_have_count(1)

    page.locator('tr[data-run="fixture-other"] .run-select').click()
    expect(page.get_by_role('img', name='Learning curve · Other pool').locator('svg')).to_be_visible()


def test_submit_upload_and_error_colors_follow_the_selected_theme(themed_page):
    page, theme = themed_page
    page.goto(BASE + '/submit.html')
    colors = palette(page, theme)
    expect = playwright.expect

    dropzone = page.locator('#dropzone')
    idle = dropzone.evaluate("element => getComputedStyle(element).backgroundColor")
    dropzone.dispatch_event('dragover')
    expect(dropzone).to_have_css('border-top-color', colors['accent'])
    expect(dropzone).to_have_css('background-color', colors['accent-soft'])
    assert idle != colors['accent-soft']
    dropzone.dispatch_event('dragleave')
    expect(dropzone).to_have_css('background-color', idle)

    page.locator('#archive').set_input_files({'name': 'fixture.txt', 'mimeType': 'text/plain', 'buffer': b'test'})
    expect_error_palette(page.locator('#submit-global-error'), colors)

    page.goto(BASE + '/submit.html?submission=fixture-failed')
    status = page.locator('#state-pill')
    expect(status).to_have_text('Failed')
    expect_error_palette(status, colors)
    expect_error_palette(page.locator('#state-error'), colors)


def test_primary_actions_and_field_focus_follow_the_selected_theme(themed_page):
    page, theme = themed_page
    page.goto(BASE + '/domain.html')
    colors = palette(page, theme)
    expect = playwright.expect
    expect(page.locator('#domain-start')).to_have_css('background-color', colors['accent'])
    harness = page.get_by_role('combobox', name='Select a starting Harness')
    expect(harness).to_be_enabled()
    expect(harness).to_have_text('Codex', use_inner_text=True)
    harness.press('ArrowDown')
    options = dropdown_popup(harness)
    expect(options).to_have_css('background-color', colors['surface-glass'])
    expect(options.get_by_role('option', name='Codex')).to_have_attribute('aria-selected', 'true')
    harness.press('Escape')
    expect(options).to_be_hidden()
    expect(harness).to_be_focused()

    harness.press('ArrowDown')
    harness.press('l')
    loop = options.get_by_role('option', name='Loop')
    expect(harness).to_have_attribute('aria-activedescendant', loop.get_attribute('id'))
    harness.press('Enter')
    expect(options).to_be_hidden()
    expect(harness).to_have_text('Loop', use_inner_text=True)
    expect(harness).to_have_attribute('value', 'loop')
    expect(page.locator('html')).to_have_css('color-scheme', theme)

    page.goto(BASE + '/launch.html')
    launch = page.locator('#go')
    expect(launch).to_be_disabled()
    expect(launch).to_have_css('background-color', colors['accent'])


def test_settings_select_uses_the_console_palette_inside_the_modal(themed_page):
    page, theme = themed_page
    page.goto(BASE + '/#/runs')
    colors = palette(page, theme)
    expect = playwright.expect

    settings = page.get_by_role('button', name='Settings', exact=True)
    settings.click()
    dialog = page.get_by_role('dialog', name='Settings')
    expect(dialog).to_have_css('background-color', colors['surface-glass'])
    assert dialog.evaluate("element => getComputedStyle(element, '::backdrop').backgroundColor") == colors['backdrop']
    language = dialog.get_by_role('combobox', name='Language')
    popup = dropdown_popup(language)
    expect(language).to_have_attribute('aria-expanded', 'false')
    language.click()
    expect(language).to_have_attribute('aria-expanded', 'true')
    expect(popup).to_have_css('background-color', colors['surface-glass'])
    expect(popup).to_have_css('color', colors['n-900'])
    expect(popup).to_have_css('border-top-color', colors['n-200'])
    expect(popup.get_by_role('option', name='Automatic (browser)')).to_have_attribute('aria-selected', 'true')

    popup.get_by_role('option', name='中文', exact=True).click()
    expect(language).to_contain_text('中文')
    expect(language).to_be_focused()
    expect(popup).to_be_hidden()
    expect(dialog).to_be_visible()

    dialog.get_by_role('button', name='Cancel', exact=True).click()
    expect(language).to_contain_text('Automatic (browser)')
    language.press('ArrowDown')
    expect(popup).to_be_visible()
    page.keyboard.press('Escape')
    expect(popup).to_be_hidden()
    expect(dialog).to_be_visible()
    expect(language).to_be_focused()
    page.keyboard.press('Escape')
    expect(dialog).to_be_hidden()
    expect(settings).to_be_focused()


def test_runs_select_supports_keyboard_selection_and_outside_dismiss(themed_page):
    page, theme = themed_page
    page.goto(BASE + '/#/runs')
    colors = palette(page, theme)
    expect = playwright.expect
    table = page.locator('#runs-table')
    failure = table.get_by_role('button', name='Example failure')
    expect(failure).to_be_visible()
    expect(table.get_by_role('button', name='Example run')).to_be_visible()

    status = page.get_by_role('combobox', name='Status', exact=True)
    popup = dropdown_popup(status)
    status.press('Enter')
    expect(popup).to_be_visible()
    page.keyboard.press('Home')
    for _ in range(3):
        page.keyboard.press('ArrowDown')
    failed = popup.get_by_role('option', name='Failed', exact=True)
    expect(failed).to_have_css('background-color', colors['accent-soft'])
    expect(failed).to_have_css('color', colors['accent-ink'])
    expect(failed).to_have_attribute('aria-selected', 'false')
    page.keyboard.press('Enter')
    expect(popup).to_be_hidden()
    expect(status).to_be_focused()
    expect(status).to_have_attribute('value', 'failed')
    expect(failure).to_be_visible()
    expect(table.get_by_role('button', name='Example run')).to_have_count(0)

    status.click()
    expect(failed).to_have_attribute('aria-selected', 'true')
    status.click()
    expect(popup).to_be_hidden()
    status.click()
    page.get_by_role('heading', name='Runs', exact=True).click()
    expect(popup).to_be_hidden()
    expect(status).to_have_attribute('aria-expanded', 'false')
    expect(status).to_have_attribute('value', 'failed')

    status.evaluate("""element => Object.assign(element.style, {
        position: 'fixed', right: '4px', bottom: '4px'
    })""")
    status.press('u')
    expect(popup).to_be_visible()
    menu_rect = popup.bounding_box()
    trigger_rect = status.bounding_box()
    assert menu_rect['y'] + menu_rect['height'] <= trigger_rect['y']
    assert menu_rect['x'] + menu_rect['width'] <= page.viewport_size['width']
    page.keyboard.press('Enter')
    expect(status).to_have_attribute('value', 'unknown')
