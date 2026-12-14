"""Exercise the compiled Console trace and version pages on synthetic receipts."""

import json
import os
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

from console.uat.dropdowns import choose_option
from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(os.environ.get("HG_OBSERVABILITY_STATIC") or Path(__file__).resolve().parents[2] / "console" / "static")
BASE = "http://console.test"
RUN = {"id": "sample", "pretty": "Fixture run", "rounds": 2, "has_curve": True}
OTHER_RUN = {"id": "other", "pretty": "Second fixture run", "rounds": 1, "has_curve": True}
POINTS = [
    {"round": 0, "score": 0.0, "traces": 2, "has_state": True},
    {"round": 1, "score": 0.5, "traces": 0, "has_state": False},
    {"round": 2, "score": 1.0, "traces": 2, "has_state": True},
]
PATCH = """diff --git a/agent.py b/agent.py
--- a/agent.py
+++ b/agent.py
@@ -1 +1 @@
-value = 'previous'
+value = 'current'
"""
COMMAND = "./run --code 'print(\"hello\")' --show"
MARKUP = '<img src="fixture-image" alt="raw record">'


@pytest.fixture
def held_responses():
    return {}


@pytest.fixture
def browser_page(held_responses):
    with playwright.sync_playwright() as runner:
        try:
            browser = runner.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        with browser.new_context(locale="en-US", viewport={"width": 1440, "height": 880}) as context:
            requests = []
            posts = []

            def serve(route, *, release=False):
                request = route.request
                url = urlparse(request.url)
                if url.netloc != "console.test":
                    return route.abort()
                if not release:
                    requests.append((url.path, parse_qs(url.query)))
                    key = (url.path, url.query)
                    if key in held_responses:
                        held_responses[key].append(lambda: serve(route, release=True))
                        return
                if request.method == "POST":
                    posts.append((url.path, request.post_data_json))
                    if url.path == "/api/explain":
                        return route.fulfill(json={"degraded": True, "parse_error": "fixture parse error", "raw": MARKUP})
                    if url.path == "/api/harness/from-round":
                        return route.fulfill(json={"candidate": "fixture-candidate"})
                    return route.abort()
                if request.method != "GET":
                    return route.abort()
                if url.path == "/api/runs":
                    return route.fulfill(json={"rows": [RUN, OTHER_RUN]})
                if url.path == "/api/runs/sample":
                    return route.fulfill(json={"row": RUN, "rounds": POINTS})
                if url.path == "/api/runs/other":
                    return route.fulfill(json={"row": OTHER_RUN, "rounds": [{"round": 7, "score": 0.3}]})
                if url.path.endswith("/traces"):
                    r = int(url.path.split("/")[-2])
                    return route.fulfill(json={"tasks": [
                        {"name": f"task-{r}-1.jsonl", "task_id": "synthetic-task", "trial": 1, "score": int(r == 2), "steps": 4},
                        {"name": f"task-{r}-2.jsonl", "task_id": "synthetic-task", "trial": 2, "score": 0, "steps": 2},
                    ]})
                if url.path.endswith("/trace"):
                    r = int(url.path.split("/")[-2])
                    trial = int(parse_qs(url.query)["name"][0].rsplit("-", 1)[1].split(".")[0])
                    return route.fulfill(json={"task_id": "synthetic-task", "trial": trial,
                                               "score": int(r == 2 and trial == 1),
                                               "detail": f"fixture r{r}" + (" trial 2" if trial == 2 else ""),
                                               "events": [
                                                   {"kind": "command", "step": 0, "exit": 0, "command": COMMAND,
                                                    "output": "\n".join(f"line {i}" for i in range(18)), "output_chars": 133},
                                                   {"kind": "structured", "line": 2, "value": {"unknown": MARKUP, "nested": [None, False]}},
                                                   {"kind": "raw", "line": 3, "text": MARKUP},
                                                   {"kind": "reply", "step": 2, "text": '{"message":"fixture reply"}', "truncated": True},
                                               ]})
                if url.path == "/api/runs/sample/rounds/2":
                    return route.fulfill(json={"round": 2, "has_state": True, "traces": 2, "verdicts": 3,
                                               "files": [{"path": "agent.py", "size": 18}, {"path": "config.py", "size": 20}],
                                               "has_patch": True, "patch_size": len(PATCH), "patch": PATCH,
                                               "stat": {"from": "123456789", "to": "abcdefghi"}})
                if url.path == "/api/runs/sample/rounds/1":
                    return route.fulfill(json={"round": 1, "has_state": False, "has_patch": False})
                if url.path == "/api/runs/sample/rounds/2/file":
                    if parse_qs(url.query)["path"] == ["config.py"]:
                        return route.fulfill(json={"path": "config.py", "size": 20, "text": "current setting = 2\n"})
                    return route.fulfill(json={"path": "agent.py", "size": 18, "text": "value = 'current'\n"})
                if url.path == "/api/runs/sample/range-diff":
                    return route.fulfill(json={"files": ["agent.py"], "diff": PATCH, "added": 1, "removed": 1})
                if url.path.startswith("/api/"):
                    return route.fulfill(json={})
                asset = static_path(url.path, root=STATIC)
                return route.fulfill(path=asset) if asset else route.fulfill(status=404)

            context.route("**/*", lambda route: serve(route))
            yield context.new_page(), requests, posts
        browser.close()


def test_trace_live_round_follows_saved_tasks_without_moving_selection(browser_page):
    page, _, posts = browser_page
    expect = playwright.expect
    tasks = []
    row = {**RUN, 'status': 'running', 'progress': {'phase': 'evaluating', 'round': '3'}}
    def detail(route):
        current = {'round': 3, 'traces': len(tasks)}
        if row['status'] == 'running':
            return route.fulfill(json={'row': row, 'rounds': POINTS, 'pending_trace_rounds': [{**current, 'live': True}]})
        return route.fulfill(json={'row': row, 'rounds': [*POINTS, {**current, 'score': 0.5}]})

    page.route(BASE + '/api/runs/sample', detail)
    def traces(route):
        if not tasks:
            return route.fulfill(status=400, json={'error': 'round 3 is not in this run'})
        return route.fulfill(json={'tasks': tasks})

    page.route(BASE + '/api/runs/sample/rounds/3/traces', traces)
    page.goto(BASE + '/trace.html?run=sample&round=2')
    expect(page.locator('#vhead .detail')).to_have_text('fixture r2')
    page.get_by_role('button', name='View live round').click()
    expect(page.locator('#round')).to_have_attribute('value', '3')
    expect(page.locator('#tasks')).to_contain_text('Waiting for the first saved trace')
    tasks.append({'name': 'task-3-2.jsonl', 'task_id': 'synthetic-task', 'trial': 2, 'score': 0})
    expect(page.locator('#vhead .detail')).to_have_text('fixture r3 trial 2', timeout=8000)
    choose_option(page.locator('#trace-compare'), '0')
    expect(page.get_by_text('fixture r0 trial 2', exact=True)).to_be_visible()
    tasks.insert(0, {'name': 'task-3-1.jsonl', 'task_id': 'synthetic-task', 'trial': 1, 'score': None})
    expect(page.locator('#tasks [data-name]')).to_have_count(2, timeout=8000)
    expect(page.locator('#tasks [data-name="task-3-1.jsonl"]')).to_contain_text('Trial 1')
    expect(page.locator('#tasks [data-name="task-3-2.jsonl"]')).to_contain_text('Trial 2')
    expect(page.locator('#tasks [aria-current=true]')).to_have_attribute('data-name', 'task-3-2.jsonl')
    expect(page.locator('#tasks [data-name="task-3-1.jsonl"]')).to_contain_text('—')
    expect(page.locator('#vhead .detail')).to_have_text('fixture r3 trial 2')
    row['status'] = 'done'
    tasks[1]['name'] = 'archived-3-2.jsonl'
    expect(page.locator('#tasks [aria-current=true]')).to_have_attribute('data-name', 'archived-3-2.jsonl', timeout=8000)
    expect(page.locator('#vhead .detail')).to_have_text('fixture r3 trial 2')
    expect(page.get_by_text('fixture r0 trial 2', exact=True)).to_be_visible()
    assert not posts


def test_trace_deep_link_preserves_raw_events_and_compares_the_same_trial(browser_page):
    page, requests, posts = browser_page
    expect = playwright.expect
    page.add_init_script("localStorage.setItem('hg.theme', 'light')")
    page.goto(BASE + "/trace.html?run=sample&round=2")
    expect(page.locator("#run")).to_have_attribute("value", "sample")
    expect(page.locator("#round")).to_have_attribute("value", "2")
    expect(page.locator("#tasks [data-name]")).to_have_count(2)
    all_tasks = page.locator('[data-filter="all"]')
    passing = page.locator('[data-filter="pass"]')
    filters = page.get_by_role("group", name="Task result")
    indicator = filters.locator(".segmented-indicator")
    expect(indicator).to_have_css("background-color", "rgb(229, 241, 233)")
    expect(all_tasks).to_have_attribute("aria-pressed", "true")
    expect(passing).to_have_attribute("aria-pressed", "false")
    passing.click()
    expect(passing).to_have_attribute("aria-pressed", "true")
    expect(all_tasks).to_have_attribute("aria-pressed", "false")
    page.wait_for_function("""() => {
        const segment = document.querySelector('.segmented-control [data-filter="pass"]');
        const indicator = segment.parentElement.querySelector('.segmented-indicator');
        return Math.abs(segment.getBoundingClientRect().left - indicator.getBoundingClientRect().left) < 1;
    }""")
    expect(page.locator("#tasks [data-name]")).to_have_count(1)
    page.keyboard.press("/")
    expect(page.locator("#q")).to_be_focused()
    page.locator("#q").fill("no-such-task")
    expect(page.locator("#tasks [data-name]")).to_have_count(0)
    page.reload()
    expect(passing).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#q")).to_have_value("no-such-task")
    page.locator("#q").clear()

    events = page.locator("#tl [data-event]")
    expect(events).to_have_count(4)
    expect(events.first.locator("[data-event-body]")).to_have_count(0)
    events.nth(0).locator("summary").first.click()
    expect(events.nth(0).locator(".trace-code")).to_have_text('print("hello")')
    events.nth(0).get_by_text("View original command", exact=False).click()
    expect(events.nth(0).locator("details pre")).to_have_text(COMMAND)
    events.nth(0).locator("button[data-expand]").click()
    expect(events.nth(0).locator('pre[data-full="true"]')).to_contain_text("line 17")
    events.nth(1).locator("summary").first.click()
    expect(events.nth(1).locator("pre")).to_have_text(json.dumps({"unknown": MARKUP, "nested": [None, False]}, indent=2))
    events.nth(2).locator("summary").first.click()
    expect(events.nth(2).locator("pre")).to_have_text(MARKUP)
    expect(page.locator("#tl img")).to_have_count(0)
    events.nth(3).locator("summary").first.click()
    expect(events.nth(3)).to_contain_text("Content truncated")

    choose_option(page.get_by_label("Compare this task with"), "0")
    expect(page.get_by_text("fixture r0", exact=True)).to_be_visible()
    assert ("/api/runs/sample/rounds/0/trace", {"name": ["task-0-1.jsonl"]}) in requests

    task_list = page.locator("#tasks")
    task_divider = page.get_by_role("separator", name="Resize task list")
    initial_width = task_list.bounding_box()["width"]
    task_divider.press("ArrowRight")
    assert task_list.bounding_box()["width"] == initial_width + 16
    record = page.locator("#tl")
    record_divider = page.get_by_role("separator", name="Resize trace comparison")
    initial_record_width = record.bounding_box()["width"]
    record_divider.press("ArrowLeft")
    assert record.bounding_box()["width"] == initial_record_width - 16

    page.reload()
    expect(task_divider).to_have_attribute("aria-valuenow", str(int(initial_width + 16)))
    assert task_list.bounding_box()["width"] == initial_width + 16
    choose_option(page.get_by_label("Compare this task with"), "0")
    expect(record_divider).to_have_attribute("aria-valuenow", str(int(initial_record_width - 16)))
    assert record.bounding_box()["width"] == initial_record_width - 16
    assert not posts


def test_library_source_opens_original_round_in_place(browser_page):
    page, requests, posts = browser_page
    expect = playwright.expect
    version = {"id": "seed", "ref": "library:loop:seed", "number": "v1.0", "label": "Seed",
               "parent": None, "files": 0, "created": 0, "origin": {"kind": "round", "run": "sample", "round": 0}}
    page.route(BASE + "/api/harness/libraries", lambda route: route.fulfill(json={
        "libraries": [{"id": "loop", "name": "Loop", "versions": [version]}]}))
    page.route(BASE + "/api/harness/libraries/loop/seed", lambda route: route.fulfill(json={"files": []}))
    url = BASE + "/#/version?library=loop&node=seed"
    page.goto(url)
    expect(page.get_by_role("button", name="Source files")).to_have_attribute("aria-pressed", "true")
    page.get_by_role("button", name="sample · r0").click()
    expect(page.get_by_role("button", name="Original round")).to_have_attribute("aria-pressed", "true")
    expect(page.locator(".diff-head")).to_contain_text("Recorded patch")
    expect(page.locator('.library-workspace a[aria-current="true"]')).to_contain_text("Seed")
    expect(page).to_have_url(url)
    assert ("/api/runs/sample/rounds/0", {}) in requests
    assert not posts


@pytest.mark.parametrize("manual", [False, True])
def test_library_measurement_uses_exact_run_and_round_without_leaving_tree(browser_page, manual):
    page, _, posts = browser_page
    expect = playwright.expect
    origin = {"kind": "base", "name": "loop"} if manual else {"kind": "round", "run": "sample", "round": 0}
    measurements = [{"run": run, "round": 2, "at": 0, "tasks": 2, "dataset": "demo"}
                    for run in ("sample", "other")]
    node = {"id": "seed", "ref": "library:loop:seed", "number": "v1.0", "label": "Seed", "parent": None,
            "files": 0, "created": 0, "origin": origin, "measurements": measurements}
    page.route(BASE + "/api/harness/libraries", lambda route: route.fulfill(json={
        "libraries": [{"id": "loop", "name": "Loop", "versions": [node]}]}))
    page.route(BASE + "/api/harness/libraries/loop/seed", lambda route: route.fulfill(json={"files": []}))
    page.route(BASE + "/api/runs/other/rounds/2", lambda route: route.fulfill(json={
        "round": 2, "has_patch": False, "traces": 1, "verdicts": 1}))
    url = BASE + "/#/version?library=loop&node=seed"
    page.goto(url)
    for run in ("sample", "other"):
        page.get_by_role("button", name="Measurements", exact=True).click()
        page.locator("#library-measurements").get_by_role("button", name=run + " · r2").click()
        expect(page.get_by_role("button", name="Original round")).to_have_attribute("aria-pressed", "true")
        expect(page.get_by_role("link", name="Open trace")).to_have_attribute("href", f"/trace.html?run={run}&round=2")
        expect(page.locator(".ln.add")).to_have_count(1 if run == "sample" else 0)
        expect(page.locator('.library-workspace a[aria-current="true"]')).to_contain_text("Seed")
        expect(page).to_have_url(url)
    if not manual:
        page.get_by_role("button", name="sample · r0").click()
        expect(page.locator('[data-recorded-run="sample"][data-recorded-round="0"] .diff-head')).to_be_visible()
        expect(page).to_have_url(url)
    assert not posts


def test_runs_show_changes_and_rounds_in_place(browser_page):
    page, _, posts = browser_page
    expect = playwright.expect
    rounds = [*POINTS[:-1], {**POINTS[-1], "harness_sha": "abcdefgh"}]
    page.route(BASE + "/api/runs/sample", lambda route: route.fulfill(json={"row": RUN, "rounds": rounds}))
    url = BASE + "/#/runs/sample"
    page.goto(url)
    drawer = page.get_by_role("dialog", name="Original round")
    for selector, rnd in [("#go-harness", 2), ('tr[data-round="0"] button', 0),
                          ('tr[data-round="1"] td:nth-child(2)', 1), ('tr[data-round="2"] .row-id button', 2)]:
        page.locator("#run-rail " + selector).click()
        expect(drawer.locator(f'[data-recorded-run="sample"][data-recorded-round="{rnd}"] .diff-head')).to_be_visible()
        expect(drawer.locator(".ln.add")).to_have_count(1 if rnd == 2 else 0)
        expect(page).to_have_url(url)
        page.keyboard.press("Escape")
        expect(drawer).to_be_hidden()
    assert not posts


def test_version_bookmark_preserves_patch_file_and_recoverability(browser_page):
    page, requests, posts = browser_page
    expect = playwright.expect
    page.add_init_script("localStorage.setItem('hg.theme', 'dark')")
    page.goto(BASE + "/#/harness/sample/2")
    expect(page.locator("#h-current")).to_have_text("sample · r2")
    expect(page.locator("#h-current")).to_have_css("background-color", "rgb(29, 44, 38)")
    expect(page.locator("#h-editor .diff-head")).to_contain_text("12345678 → abcdefgh")
    expect(page.locator("#h-editor .ln.add")).to_contain_text("value = 'current'")
    expect(page.locator("#h-editor .ln.del")).to_contain_text("value = 'previous'")
    page.get_by_role("button", name="Compare snapshots", exact=True).click()
    expect(page.locator("#h-editor .diff-head")).to_contain_text("r0 → r2")
    assert ("/api/runs/sample/range-diff", {"from": ["0"], "to": ["2"]}) in requests
    page.get_by_role("button", name="Back to patch", exact=True).click()
    expect(page.locator("#h-editor .diff-head")).to_contain_text("round-2.patch")

    page.locator('#h-tree [data-file="agent.py"]').click()
    expect(page.locator("#h-editor .ln .txt")).to_have_text("value = 'current'")
    page.locator("#h-explain-btn").click()
    expect(page.locator("#h-explain pre")).to_have_text(MARKUP)
    expect(page.locator("#h-explain img")).to_have_count(0)
    assert posts == [("/api/explain", {"run": "sample", "round": 2})]

    choose_option(page.locator("#h-round"), "1")
    expect(page.locator("#h-editor .diff-head")).to_contain_text("round-1.patch")
    page.locator("#h-edit-btn").click()
    expect(page.locator("#h-start-hint")).to_contain_text("no recoverable state or snapshot")
    assert len(posts) == 1

    choose_option(page.locator("#h-round"), "2")
    page.locator("#h-edit-btn").click()
    expect(page).to_have_url(BASE + "/harness.html?candidate=fixture-candidate")
    assert posts[-1] == ("/api/harness/from-round", {"run": "sample", "round": 2})


def test_version_panes_resize_and_remember_widths(browser_page):
    page, _, _ = browser_page
    expect = playwright.expect
    page.goto(BASE + "/#/harness/sample/2")
    preview = page.locator("#h-editor")
    expect(preview.locator(".diff-head")).to_contain_text("round-2.patch")
    files = page.get_by_role("separator", name="Resize version files")
    facts = page.get_by_role("separator", name="Resize version facts")
    files_default = int(files.get_attribute("aria-valuenow"))
    facts_default = int(facts.get_attribute("aria-valuenow"))
    preview_default = preview.bounding_box()["width"]

    files.press("ArrowRight")
    box = facts.bounding_box()
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 24, y, steps=4)
    page.mouse.up()
    expect(files).to_have_attribute("aria-valuenow", str(files_default + 16))
    expect(facts).to_have_attribute("aria-valuenow", str(facts_default + 24))
    assert preview.bounding_box()["width"] == preview_default - 40

    page.reload()
    expect(files).to_have_attribute("aria-valuenow", str(files_default + 16))
    expect(facts).to_have_attribute("aria-valuenow", str(facts_default + 24))
    assert page.locator("#h-tree").bounding_box()["width"] == files_default + 16
    assert page.locator("#h-explain").bounding_box()["width"] == facts_default + 24

    files.press("End")
    facts.press("End")
    assert preview.bounding_box()["width"] >= 320
    files.dblclick()
    facts.dblclick()
    expect(files).to_have_attribute("aria-valuenow", str(files_default))
    expect(facts).to_have_attribute("aria-valuenow", str(facts_default))


def next_paint(page):
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")


def release_response(held_responses, key):
    (respond,) = held_responses.pop(key)
    respond()


def test_trace_task_switch_preserves_layout_and_waits_for_matching_records(browser_page, held_responses):
    page, _, posts = browser_page
    expect = playwright.expect
    page.goto(BASE + "/trace.html?run=sample&round=2")
    expect(page.locator("#vhead .detail")).to_have_text("fixture r2")
    compare = page.get_by_label("Compare this task with")
    choose_option(compare, "0")
    expect(page.get_by_text("fixture r0", exact=True)).to_be_visible()

    pane = page.locator(".obs-trace-main")
    original_size = pane.bounding_box()
    compare_position = compare.bounding_box()
    trace = ("/api/runs/sample/rounds/2/trace", "name=task-2-2.jsonl")
    peer = ("/api/runs/sample/rounds/0/trace", "name=task-0-2.jsonl")
    for key in (trace, peer):
        held_responses[key] = []
    with page.expect_request(lambda request: "/trace?name=task-2-2.jsonl" in request.url):
        page.locator('#tasks [data-name="task-2-2.jsonl"]').click()
    expect(pane).to_have_attribute("aria-busy", "true")
    expect(pane.get_by_text("Loading trace…", exact=True)).to_be_visible()
    expect(pane.get_by_text("Loading comparison…", exact=True)).to_be_visible()
    expect(pane.get_by_text("trial 2", exact=True)).to_be_visible()
    expect(pane.locator("[data-event], .detail")).to_have_count(0)
    next_paint(page)
    assert compare.bounding_box() == compare_position
    assert pane.bounding_box() == original_size

    release_response(held_responses, peer)
    expect(pane.get_by_text("fixture r0 trial 2", exact=True)).to_be_visible()
    expect(pane.get_by_text("Loading trace…", exact=True)).to_be_visible()
    release_response(held_responses, trace)
    expect(page.locator("#vhead .detail")).to_have_text("fixture r2 trial 2")
    expect(pane).to_have_attribute("aria-busy", "false")
    assert compare.bounding_box() == compare_position

    tasks = page.locator("#tasks")
    tasks_size = tasks.bounding_box()
    round_size = pane.bounding_box()
    round_list = ("/api/runs/sample/rounds/0/traces", "")
    held_responses[round_list] = []
    with page.expect_request(BASE + round_list[0]):
        choose_option(page.locator("#round"), "0")
    expect(tasks.get_by_text("Loading list…", exact=True)).to_be_visible()
    expect(tasks.locator("[data-name]")).to_have_count(0)
    expect(pane.locator("[data-event], .detail")).to_have_count(0)
    next_paint(page)
    assert tasks.bounding_box() == tasks_size
    assert pane.bounding_box() == round_size
    release_response(held_responses, round_list)
    expect(page.locator("#vhead .detail")).to_have_text("fixture r0")
    expect(tasks.locator('[data-name="task-0-1.jsonl"]')).to_be_visible()
    assert not posts


def test_version_switches_preserve_preview_and_open_picker_layout(browser_page, held_responses):
    page, _, posts = browser_page
    expect = playwright.expect
    page.goto(BASE + "/#/harness/sample/2")
    pane = page.locator("#h-editor")
    facts = page.locator("#h-explain")
    expect(pane.locator(".diff-head")).to_contain_text("round-2.patch")

    previous_size = pane.bounding_box()
    snapshot = ("/api/runs/sample/range-diff", "from=0&to=2")
    held_responses[snapshot] = []
    with page.expect_request(lambda request: "/range-diff?from=0&to=2" in request.url):
        page.get_by_role("button", name="Compare snapshots", exact=True).click()
    expect(pane.get_by_text("Comparing snapshots…", exact=True)).to_be_visible()
    expect(pane.locator(".ln")).to_have_count(0)
    next_paint(page)
    assert pane.bounding_box() == previous_size
    release_response(held_responses, snapshot)
    expect(pane.locator(".diff-head")).to_contain_text("r0 → r2")

    page.locator('#h-tree [data-file="agent.py"]').click()
    expect(pane.locator(".ln .txt")).to_have_text("value = 'current'")
    previous_size = pane.bounding_box()
    source = ("/api/runs/sample/rounds/2/file", "path=config.py")
    held_responses[source] = []
    with page.expect_request(lambda request: "/file?path=config.py" in request.url):
        page.locator('#h-tree [data-file="config.py"]').click()
    expect(pane.get_by_text("Loading file…", exact=True)).to_be_visible()
    expect(pane.locator(".ln")).to_have_count(0)
    next_paint(page)
    assert pane.bounding_box() == previous_size
    release_response(held_responses, source)
    expect(pane.locator(".ln .txt")).to_have_text("current setting = 2")

    page.locator('#h-mode [data-mode="diff"]').click()
    page.get_by_role("button", name="Back to patch", exact=True).click()
    expect(pane.locator(".diff-head")).to_contain_text("round-2.patch")
    compare = pane.get_by_label("Compare with")
    compare_position = compare.bounding_box()
    previous_size = pane.bounding_box()
    version_round = ("/api/runs/sample/rounds/1", "")
    held_responses[version_round] = []
    with page.expect_request(BASE + version_round[0]):
        choose_option(page.locator("#h-round"), "1")
    expect(page.locator("#h-current")).to_have_text("sample · r1")
    expect(pane.get_by_text("Loading version…", exact=True)).to_be_visible()
    expect(pane.locator(".diff-head")).to_have_count(0)
    expect(facts.get_by_text("Loading recorded facts…", exact=True)).to_be_visible()
    next_paint(page)
    assert pane.bounding_box() == previous_size
    assert compare.bounding_box() == compare_position
    release_response(held_responses, version_round)
    expect(pane.locator(".diff-head")).to_contain_text("round-1.patch")

    picker_button = page.locator("#h-tree-btn")
    picker = page.locator("#h-picker")
    page.get_by_role("heading", name="Versions").click()
    page.keyboard.press("/")
    expect(picker.get_by_role("searchbox", name="Search runs")).to_be_focused()
    page.keyboard.press("Escape")
    expect(picker).to_be_hidden()
    expect(picker_button).to_be_focused()
    picker_button.click()
    page.locator('#h-picker [data-family="other"]').click()
    other = picker.locator('[data-run="other"]')
    round_select = page.locator("#h-round")
    picker_size = picker.bounding_box()
    row_position = other.bounding_box()
    round_position = round_select.bounding_box()
    facts_size = facts.bounding_box()
    detail = ("/api/runs/other", "")
    held_responses[detail] = []
    with page.expect_request(BASE + detail[0]):
        other.click()
    expect(picker).to_be_visible()
    expect(picker.get_by_text("Loading rounds…", exact=True)).to_be_visible()
    expect(picker.locator("[data-round]")).to_have_count(0)
    expect(round_select).to_be_disabled()
    expect(pane.get_by_text("Loading version…", exact=True)).to_be_visible()
    expect(facts.get_by_text("Loading recorded facts…", exact=True)).to_be_visible()
    expect(pane.locator(".ln")).to_have_count(0)
    next_paint(page)
    assert picker.bounding_box() == picker_size
    assert other.bounding_box() == row_position
    assert round_select.bounding_box() == round_position
    assert facts.bounding_box() == facts_size
    release_response(held_responses, detail)
    other_round = picker.locator('[data-round="7"]')
    expect(other_round).to_be_visible()
    other_round.click()
    expect(picker).to_be_hidden()
    expect(picker_button).to_be_focused()
    expect(pane.locator(".diff-head")).to_contain_text("round-7.patch")
    assert not posts


def test_trace_run_picker_groups_searches_and_selects_correct_run(browser_page):
    page, _, posts = browser_page
    expect = playwright.expect
    rows = [{**RUN, "dataset": "demo", "kind": "study", "agent_model": "mock", "harness": "loop"},
            {**OTHER_RUN, "dataset": "second", "kind": "eval", "agent_model": "fixture-model"}]
    page.route(BASE + "/api/runs", lambda route: route.fulfill(json={"rows": rows}))
    page.goto(BASE + "/trace.html?run=sample&round=2")
    expect(page.locator("#round")).to_have_attribute("value", "2")
    for selector in ("#run", "#round"):
        trigger = page.locator(selector)
        icon = trigger.locator("[data-chevron]")
        expect(icon).to_be_visible()
        box, arrow = trigger.bounding_box(), icon.bounding_box()
        assert abs(arrow["y"] + arrow["height"] / 2 - box["y"] - box["height"] / 2) < 1
    page.click("#run")
    popup = page.locator("#trace-run-options")
    search = popup.get_by_role("searchbox")
    expect(search).to_be_focused()
    expect(popup.locator("[data-dataset]")).to_have_count(2)
    popup.locator('[data-dataset="second"]').click()
    expect(popup.locator('[data-source="run:other"]')).to_have_count(0)
    search.fill("second fixture-model")
    expect(popup.locator('[data-source="run:other"]')).to_be_visible()
    expect(popup.locator('[data-source="run:sample"]')).to_have_count(0)
    search.press("Escape")
    expect(page.locator("#run")).to_be_focused()
    page.click("#run")
    search.fill("")
    popup.get_by_role("button", name="Evaluation 1").click()
    expect(popup.locator("[data-kind=run]")).to_have_count(1)
    popup.locator('[data-source="run:other"]').click()
    expect(page.locator("#run")).to_have_attribute("value", "other")
    expect(page).to_have_url(BASE + "/trace.html?run=other")
    assert not posts


def test_trace_tree_keeps_branches_retests_and_unlinked_runs_distinct(browser_page):
    page, _, posts = browser_page
    expect = playwright.expect
    versions = [
        {"id": "seed", "number": "v1.0", "label": "Seed", "parent": None},
        {"id": "first", "number": "v1.1", "label": "First", "parent": "seed"},
        {"id": "deep", "number": "v1.2", "label": "Deep", "parent": "first"},
        {"id": "alt", "number": "v1.1-b", "label": "Alternative", "parent": "seed"},
    ]
    libraries = [{"id": "loop", "name": "Loop library", "versions": versions},
                 {"id": "fork", "name": "Another library", "versions": versions[:1]}]

    def linked(run, version, kind="study", library="loop"):
        return {**run, "dataset": "demo", "kind": kind, "versioning": {
            "status": "saved", "library": library, "version": version}}

    rows = [linked(RUN, "deep"), linked(OTHER_RUN, "deep", "eval"),
            linked({**RUN, "id": "branch"}, "alt"), linked({**RUN, "id": "separate"}, "seed", library="fork"),
            linked({**RUN, "id": "legacy"}, "missing")]
    page.route(BASE + "/api/runs", lambda route: route.fulfill(json={"rows": rows}))
    page.route(BASE + "/api/harness/libraries", lambda route: route.fulfill(json={"libraries": libraries}))
    page.goto(BASE + "/trace.html?run=sample&round=2")
    expect(page.locator("#run")).to_contain_text("v1.2 Deep")
    page.click("#run")
    popup = page.locator("#trace-run-options")
    search = popup.get_by_role("searchbox")
    tree = popup.locator('[data-library="loop"]')
    seed = tree.locator('[data-version="seed"]')
    first = seed.locator('[data-version="first"]')
    deep = first.locator('[data-version="deep"]')
    expect(deep.locator("[data-kind=run]")).to_have_count(2)
    expect(deep.locator('[aria-current="true"]')).to_have_attribute("data-source", "run:sample")
    expect(popup.locator("[data-kind=run]")).to_have_count(5)
    expect(popup.locator('[data-library="fork"] [data-source="run:separate"]')).to_be_visible()
    expect(popup.locator('[data-source="run:legacy"]')).to_be_visible()
    expect(popup.locator('.picker-run-tree [data-source="run:legacy"]')).to_have_count(0)
    first.locator(":scope > button").click()
    expect(deep).to_have_count(0)
    expect(seed.locator('[data-version="alt"] [data-source="run:branch"]')).to_be_visible()
    expect(page.locator("#run")).to_have_attribute("value", "sample")
    search.fill("loop v1.2 other")
    expect(popup.locator("[data-kind=run]")).to_have_count(1)
    expect(deep.locator('[data-source="run:other"]')).to_be_visible()
    expect(tree.locator('[data-version="alt"]')).to_have_count(0)
    search.fill("")
    popup.get_by_role("button", name="Evaluation 1").click()
    expect(tree.locator("[data-version]")).to_have_count(3)
    expect(deep.locator("[data-kind=run]")).to_have_count(1)
    deep.locator('[data-source="run:other"]').click()
    expect(page.locator("#run")).to_have_attribute("value", "other")
    expect(page.locator("#trace-run-options")).to_be_hidden()
    assert not posts
