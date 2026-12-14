"""Offline desktop-browser coverage of keyboard selection in the Runs table."""
import asyncio
import os
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import pytest

from console.web.transport import static_path

playwright = pytest.importorskip('playwright.sync_api')
STATIC = Path(os.environ.get('HG_RUNS_STATIC') or Path(__file__).resolve().parents[2] / 'console' / 'static')
BASE = 'http://console.test'


def test_runs_keyboard_selection_preserves_focus_and_scroll():
    rows = {
        f'fixture/experiment-{i:02d}': {
            'id': f'fixture/experiment-{i:02d}', 'pretty': f'Example {i:02d}',
            'kind': 'study', 'dataset': 'synthetic', 'harness': 'demo-harness',
            'pool': 'validation', 'status': 'done', 'has_curve': True, 'rounds': 2,
        }
        for i in range(24)
    }
    failed_id = "fixture/experiment-01"
    rows[failed_id].update(status="failed", improver_harness="dsh")
    eval_id = 'fixture/eval <1>'
    eval_row = {**next(iter(rows.values())), 'id': eval_id, 'kind': 'eval'}
    details = []

    def serve(route):
        request = route.request
        url = urlparse(request.url)
        if url.netloc != 'console.test' or request.method != 'GET':
            return route.abort()
        if url.path == '/api/runs':
            kind = parse_qs(url.query).get('kind', [''])[0]
            return route.fulfill(json={'rows': [
                row for row in [*rows.values(), eval_row] if not kind or row['kind'] == kind
            ]})
        if url.path.startswith('/api/runs/'):
            run_id = unquote(url.path.removeprefix('/api/runs/'))
            details.append(run_id)
            row = eval_row if run_id == eval_id else rows.get(run_id)
            if run_id == failed_id:
                return route.fulfill(json={'row': row, 'rounds': [{'round': 1, 'score': .4}],
                                           'dsh_truncation': {'round': 2, 'limit': 32768}})
            return route.fulfill(json={'row': row, 'rounds': []}) if row else route.fulfill(status=404, json={})
        if url.path.startswith('/api/'):
            return route.fulfill(json={})
        file = static_path(url.path, root=STATIC)
        if file is None:
            return route.fulfill(status=404)
        return route.fulfill(path=file)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        context = browser.new_context(locale='en-US', viewport={'width': 1024, 'height': 800})
        context.route('**/*', serve)
        page = context.new_page()
        page.goto(BASE + '/?kind=study#/runs')

        expect = playwright.expect
        run_ids = list(rows)
        panel = page.locator('.runs-list-panel')
        buttons = panel.locator('.run-select')
        rail_id = page.locator('#run-rail .card-title .sub').first
        expect(buttons).to_have_count(len(rows))
        expect(rail_id).to_have_text(run_ids[0])
        expect(buttons.first).to_have_accessible_name(f'Example 00, {run_ids[0]}')

        def expect_focus(index):
            expect(buttons.nth(index)).to_be_focused()
            expect(buttons.nth(index)).to_have_attribute('tabindex', '0')
            expect(panel.locator('.run-select[tabindex="0"]')).to_have_count(1)

        def expect_selection(index):
            run_id = run_ids[index]
            expect(rail_id).to_have_text(run_id)
            expect(buttons.nth(index)).to_have_attribute('aria-current', 'true')
            expect(panel.locator('.run-select[aria-current="true"]')).to_have_count(1)
            expect(panel.locator('tr[data-active="true"]')).to_have_attribute('data-run', run_id)
            assert page.url == BASE + '/?kind=study#/runs/' + quote(run_id, safe='')

        page.keyboard.press('/')
        expect(page.locator('#f-q')).to_be_focused()
        page.keyboard.press('Tab')
        expect(panel).to_be_focused()
        page.keyboard.press('Tab')
        expect_focus(0)
        page.keyboard.press('ArrowUp')
        expect_focus(0)
        page.keyboard.press('ArrowDown')
        expect_focus(1)
        assert details == [run_ids[0]]
        assert page.url == BASE + '/?kind=study#/runs'
        page.keyboard.press('Enter')
        expect_selection(1)
        expect(page.locator('#dsh-output-limit')).to_contain_text("round 2 (requested 32768 tokens)")
        expect_focus(1)

        horizontal = panel.evaluate('(panel) => { panel.scrollLeft = 300; return panel.scrollLeft; }')
        assert horizontal > 0
        page.keyboard.press('End')
        expect_focus(len(rows) - 1)
        expect_selection(1)
        expect(panel.locator('tr').last).to_have_css('outline-style', 'solid')
        vertical = panel.evaluate('(panel) => panel.scrollTop')
        assert vertical > 0
        page.keyboard.press('Space')
        expect_selection(len(rows) - 1)
        expect(page.locator('#dsh-output-limit')).to_have_count(0)
        expect_focus(len(rows) - 1)
        assert panel.evaluate('(panel) => [panel.scrollLeft, panel.scrollTop]') == [horizontal, vertical]

        page.keyboard.press('Home')
        expect_focus(0)
        assert panel.evaluate('(panel) => panel.scrollLeft') == horizontal
        assert panel.evaluate('(panel) => panel.scrollTop') < vertical
        assert details == [run_ids[0], run_ids[1], run_ids[-1]]
        panel.locator(f'tr[data-run="{run_ids[2]}"] td').nth(2).click()
        expect_selection(2)
        buttons.nth(2).focus()
        page.evaluate('(id) => { location.hash = `/runs/${encodeURIComponent(id)}`; }', run_ids[3])
        expect_selection(3)
        expect_focus(2)

        page.goto(BASE + '/?kind=study#/runs/' + quote(eval_id, safe=''))
        expect(rail_id).to_have_text(eval_id)
        expect(page.locator('.runs-kinds [data-kind="eval"]')).to_have_attribute('aria-pressed', 'true')
        expect(panel.locator('tr[data-active="true"]')).to_have_attribute('data-run', eval_id)

        page.goto(BASE + '/#/runs/missing')
        expect(page.locator('#run-rail [role="alert"]')).to_contain_text('Run not found')
        expect(panel.locator('tr[data-active="true"]')).to_have_count(0)

        search = page.locator('#f-q')
        search.fill('no matching experiment')
        expect(page.locator('#runs-table [data-illustrated="true"]')).to_contain_text('No runs match your filters.')
        expect(page.get_by_role('button', name='Clear filters')).to_be_visible()
        page.get_by_role('button', name='Clear search').click()
        expect(search).to_be_empty()
        expect(search).to_be_focused()
        expect(buttons).to_have_count(len(rows) + 1)
        expect(page.locator('.runs-kinds [data-kind=""]')).to_have_attribute('aria-pressed', 'true')
        assert 'q' not in parse_qs(urlparse(page.url).query)

        page.locator('.runs-kinds [data-kind="unknown"]').click()
        expect(page.locator('#runs-table [data-illustrated="true"]')).to_contain_text('No runs in this view.')
        page.get_by_role('button', name='Show all runs').click()
        expect(buttons).to_have_count(len(rows) + 1)
        context.close()
        browser.close()


def test_live_progress_updates_phase_and_task_count_without_reload():
    progress = dict(phase="improving", round="2", rounds_total=3, tasks_done=0, tasks_total=100)
    row = dict(id="fixture-progress", kind="study", status="running", curve_state="missing")
    rounds = []

    def serve(route):
        url = urlparse(route.request.url)
        if url.netloc != "console.test" or route.request.method != "GET":
            return route.abort()
        if url.path == "/api/health":
            live = [{"run_id": row["id"]}] if row["status"] == "running" else []
            return route.fulfill(json={"running": live})
        if url.path == "/api/runs":
            return route.fulfill(json={"rows": [row]})
        if url.path == "/api/runs/fixture-progress":
            return route.fulfill(json={"row": row, "rounds": rounds})
        if url.path.startswith("/api/"):
            return route.fulfill(json={})
        file = static_path(url.path, root=STATIC)
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        context = browser.new_context(locale="zh-CN", viewport={"width": 1280, "height": 800})
        context.route("**/*", serve)
        page = context.new_page()
        page.goto(BASE + "/#/runs/fixture-progress")
        rail = page.locator("#run-rail")
        table = page.locator("#runs-table")
        expect = playwright.expect
        expect(page.locator("#live")).to_contain_text("fixture-progress")
        expect(rail).to_contain_text("等待首轮评测结果")
        expect(rail).not_to_contain_text("测量文件不存在")
        row.update(rounds=2, progress=progress, curve_state="ok")
        rounds.append({"round": 1, "score": .4})
        expect(rail).to_contain_text("正在改进 Harness", timeout=8000)
        expect(rail).to_contain_text("第 2 / 3 轮")
        expect(rail).to_contain_text("0 / 100 题")
        expect(table).to_contain_text("改进中")
        expect(table).to_contain_text("R2")
        expect(rail.get_by_role("progressbar")).to_have_count(0)
        progress.update(phase="evaluating", tasks_done=17)
        expect(rail).to_contain_text("正在评测", timeout=8000)
        expect(table).to_contain_text("17 / 100 题", timeout=8000)
        expect(rail.get_by_role("progressbar")).to_have_attribute("aria-valuenow", "17")
        page.locator("#shell-toggle-language").click()
        expect(rail).to_contain_text("Evaluating")
        expect(rail).to_contain_text("17 / 100 tasks")
        row.update(status="done", progress=dict(recorded=True, round="3", done=100))
        expect(rail).to_contain_text("Last recorded round: r3", timeout=8000)
        expect(page.locator("#live")).to_contain_text("No active drivers")
        expect(rail.get_by_role("progressbar")).to_have_count(0)
        context.close()
        browser.close()


@pytest.mark.parametrize('viewport_width', [1280, 1366])
def test_runs_keeps_layout_when_details_kind_and_chart_load_slowly(viewport_width):
    async_playwright = pytest.importorskip('playwright.async_api')
    study_rows = [
        {'id': f'study-{index}', 'pretty': f'Study {index}', 'kind': 'study', 'dataset': 'Synthetic benchmark',
         'harness': 'Synthetic harness', 'pool': 'validation', 'status': 'done', 'has_curve': True}
        for index in range(24)
    ]
    evaluation = {**study_rows[0], 'id': 'eval-01', 'pretty': 'Evaluation 01', 'kind': 'eval'}
    by_id = {row['id']: row for row in [*study_rows, evaluation]}
    rounds = [{'round': index, 'score': index / 10, 'calls_per_task': index} for index in range(8)]

    async def scenario():
        async with async_playwright.async_playwright() as p:
            try:
                browser = await p.chromium.launch()
            except async_playwright.Error as exc:
                pytest.skip(f'Chromium unavailable: {exc}')
            context = await browser.new_context(locale='en-US', viewport={'width': viewport_width, 'height': 900})
            gates = {}

            def hold(key):
                started, release = asyncio.Event(), asyncio.Event()
                gates[key] = started, release
                return started, release

            async def serve(route):
                request = route.request
                url = urlparse(request.url)
                if url.netloc != 'console.test' or request.method != 'GET':
                    return await route.abort()
                kind = parse_qs(url.query).get('kind', [''])[0] if url.path == '/api/runs' else ''
                key = 'chart' if 'RunPlot-' in url.path else kind or url.path
                if key in gates:
                    started, release = gates[key]
                    started.set()
                    await release.wait()
                if url.path == '/api/runs':
                    return await route.fulfill(json={'rows': [evaluation] if kind == 'eval' else study_rows})
                if url.path.startswith('/api/runs/'):
                    row = by_id[url.path.removeprefix('/api/runs/')]
                    return await route.fulfill(json={'row': row, 'rounds': rounds})
                if url.path.startswith('/api/'):
                    return await route.fulfill(json={})
                file = static_path(url.path, root=STATIC)
                return await route.fulfill(path=file) if file else await route.fulfill(status=404)

            await context.route('**/*', serve)
            page = await context.new_page()
            errors = []
            page.on('pageerror', lambda exc: errors.append(str(exc)))
            expect = async_playwright.expect
            table = page.locator('.runs-list-panel')
            rail = page.locator('#run-rail')
            rail_id = rail.locator('.card-title .sub')
            chart = page.locator('#run-chart')
            search = page.locator('#f-q')
            details_busy = rail.locator('[aria-busy="true"][inert]')
            study_kind = page.locator('.runs-kinds [data-kind="study"]')
            eval_kind = page.locator('.runs-kinds [data-kind="eval"]')

            async def geometry():
                return await page.evaluate("""() => {
                    const rect = selector => {
                        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
                        return [x, y, width, height].map(Math.round);
                    };
                    return [rect('.runs-list-panel'), rect('#run-rail'), rect('#run-chart'), rect('#run-rail dl'), rect('#f-q')];
                }""")

            async def wait_for_chart(title):
                await expect(page.get_by_role('img', name=f'Learning curve · {title}').locator('svg')).to_be_visible()

            list_started, release_list = hold('study')
            started, release = hold('chart')
            try:
                await page.goto(BASE + '/?kind=study#/runs', wait_until='domcontentloaded')
                await asyncio.wait_for(list_started.wait(), timeout=5)
                await expect(page.locator('#runs-table .feedback-skeleton')).to_have_text('Loading runs…')
                await expect(rail.locator('.feedback-skeleton')).to_have_text('Loading run details…')
                assert not await page.get_by_role('region', name='Run filters').evaluate("el => el.classList.contains('card')")
                release_list.set()
                await asyncio.wait_for(started.wait(), timeout=5)
                await expect(chart.get_by_text('Loading chart…')).to_be_visible()
                await expect(chart.get_by_role('button', name='Learning curve')).to_be_visible()
                before = await geometry()
                table_box, rail_box, chart_box, *_ = before
                assert rail_box[1] == table_box[1]
                assert rail_box[0] >= table_box[0] + table_box[2]
                assert rail_box[2] >= 300
                assert chart_box[0] == table_box[0]
                assert chart_box[2] >= table_box[2]
                assert chart_box[1] >= rail_box[1] + rail_box[3]
            finally:
                release_list.set()
                release.set()
            await wait_for_chart('Study 0')
            assert await geometry() == before

            started, release = hold('/api/runs/study-1')
            button = table.locator('tr[data-run="study-1"] .run-select')
            try:
                await button.press('Enter')
                await asyncio.wait_for(started.wait(), timeout=5)
                await expect(rail.get_by_text('Loading details for Study 1…')).to_be_visible()
                await expect(details_busy).to_have_count(1)
                await expect(rail_id).to_have_text('study-0')
                await expect(button).to_be_focused()
                assert await geometry() == before
            finally:
                release.set()
            await wait_for_chart('Study 1')
            await expect(details_busy).to_have_count(0)
            await expect(button).to_be_focused()
            assert await geometry() == before

            slow_started, finish_slow = hold('/api/runs/study-4')
            revisit_started, finish_revisit = hold('/api/runs/study-1')
            try:
                await table.locator('tr[data-run="study-4"] .run-select').press('Enter')
                await asyncio.wait_for(slow_started.wait(), timeout=5)
                await expect(details_busy).to_have_count(1)
                async with page.expect_event('requestfailed', predicate=lambda request:
                        request.url.endswith('/api/runs/study-4')):
                    await button.press('Enter')
                await asyncio.wait_for(revisit_started.wait(), timeout=5)
                await expect(rail_id).to_have_text('study-1')
                await expect(details_busy).to_have_count(0)
            finally:
                finish_slow.set()
                finish_revisit.set()

            started, release = hold('/api/runs/study-2')
            try:
                await search.fill('Study 2')
                assert parse_qs(urlparse(page.url).query) == {'kind': ['study'], 'q': ['Study 2']}
                await asyncio.wait_for(started.wait(), timeout=5)
                await expect(rail.get_by_text('Loading details for Study 2…')).to_be_visible()
                await expect(rail_id).to_have_text('study-1')
                await expect(table.locator('tbody tr')).to_have_count(5)
                filtered = await geometry()
            finally:
                release.set()
            await wait_for_chart('Study 2')
            assert await geometry() == filtered

            started, release = hold('eval')
            try:
                await eval_kind.click()
                await asyncio.wait_for(started.wait(), timeout=5)
                await expect(eval_kind).to_have_attribute('aria-busy', 'true')
                await expect(study_kind).to_have_attribute('aria-pressed', 'true')
                await expect(table).to_have_attribute('aria-busy', 'true')
                await expect(table.locator('#runs-table')).to_have_attribute('inert', '')
                await expect(page.get_by_role('region', name='Run filters').locator('#f-count')).to_have_text('Loading runs…')
                await expect(table.get_by_text('Loading runs…')).to_have_count(0)
                await expect(search).to_have_value('Study 2')
                await expect(rail_id).to_have_text('study-2')
                assert await geometry() == filtered
            finally:
                release.set()
            await wait_for_chart('Evaluation 01')
            await expect(eval_kind).to_have_attribute('aria-pressed', 'true')
            await expect(page.locator('#f-count')).to_have_text('1 / 1 runs')
            await expect(search).to_have_value('')
            await expect(rail_id).to_have_text('eval-01')
            assert parse_qs(urlparse(page.url).query) == {'kind': ['eval']}
            handle = page.get_by_role('separator', name='Resize run details')
            await expect(handle).to_be_visible()
            width = (await rail.bounding_box())['width']
            await handle.press('ArrowLeft')
            await expect(handle).to_have_attribute('aria-valuenow', str(round(width + 16)))
            assert (await rail.bounding_box())['width'] == pytest.approx(width + 16, abs=1)
            assert not errors, errors
            await context.close()
            await browser.close()

    asyncio.run(scenario())


@pytest.mark.parametrize('first', ['list', 'detail'])
def test_finished_run_reconciles_independent_list_and_detail_polls(first):
    running = dict(id='fixture', status='running', kind='study')
    done = dict(running, status='done', best=0.25, rounds=1)
    finish = False

    def serve(route):
        path = urlparse(route.request.url).path
        if path == '/api/health':
            return route.fulfill(json={'running': [] if finish else [{'run_id': 'fixture'}]})
        if path == '/api/runs':
            # Simulate a cached list that is still running after detail has settled.
            return route.fulfill(json={'rows': [done if finish and first == 'list' else running]})
        if path == '/api/runs/fixture':
            return route.fulfill(json={'row': done if finish else running,
                                       'rounds': [{'round': 0, 'score': 0.25}] if finish else []})
        if path.startswith('/api/'):
            return route.fulfill(json={})
        file = static_path(path, root=STATIC)
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(locale='en-US')
        page.route('**/*', serve)
        page.goto(BASE + '/#/runs/fixture')
        table, rail = page.locator('#runs-table'), page.locator('#run-rail')
        playwright.expect(table).to_contain_text('Running')
        playwright.expect(rail).to_contain_text('Running')
        finish = True
        if first == 'list':
            # Resume only the list before the next scheduled detail poll.
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            playwright.expect(rail).to_contain_text('0.250', timeout=1500)
        else:
            playwright.expect(rail).to_contain_text('0.250')
        playwright.expect(table).to_contain_text('0.250', timeout=1000)
        playwright.expect(page.locator('#live')).not_to_contain_text('fixture', timeout=1000)
        browser.close()


def test_idle_runs_discover_other_window_launch_and_keep_selected_filter():
    rows = []
    requests = []

    def serve(route):
        url = urlparse(route.request.url)
        if url.netloc != 'console.test' or route.request.method != 'GET':
            return route.abort()
        if url.path == '/api/health':
            return route.fulfill(json={'runs_count': len(rows)})
        if url.path == '/api/runs':
            requests.append(url.query)
            return route.fulfill(json={'rows': rows})
        if url.path.startswith('/api/runs/'):
            return route.fulfill(json={'row': rows[0], 'rounds': [{'round': 1, 'score': 0.0}],
                                       'early_stop': {'completed': 1, 'requested': 3}})
        if url.path.startswith('/api/'):
            return route.fulfill(json={})
        file = static_path(url.path, root=STATIC)
        return route.fulfill(path=file) if file else route.fulfill(status=404)

    with playwright.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f'Chromium unavailable: {exc}')
        page = browser.new_page(locale='en-US')
        page.route('**/*', serve)
        page.goto(BASE + '/#/runs')
        expect = playwright.expect
        expect(page.locator('#show-all')).to_have_count(0)
        expect(page.locator('#runs-table')).to_contain_text('No runs in this view.')
        assert requests == ['']
        rows.append(dict(id='first', status='done', kind='study', rounds=2))
        expect(page.locator('.run-select')).to_have_count(1, timeout=12000)
        expect(page.locator('#early-stop')).to_contain_text('1 of 3')
        expect(page.locator('#sh-env')).to_contain_text('1 runs')
        page.locator('.runs-kinds [data-kind="study"]').click()
        expect(page.locator('.runs-kinds [data-kind="study"]')).to_have_attribute('aria-pressed', 'true')
        rows.append(dict(id='second', status='done', kind='study', rounds=2))
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        expect(page.locator('.run-select')).to_have_count(2)
        expect(page.locator('#sh-env')).to_contain_text('2 runs')
        assert requests[-2:] == ['kind=study', 'kind=study']
        browser.close()
