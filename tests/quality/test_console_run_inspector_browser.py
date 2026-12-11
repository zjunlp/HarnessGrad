"""Exercise the built Console against synthetic, read-only Pi run records."""
from urllib.parse import parse_qs, urlsplit

from test_console_domain_browser import HOST, RUN_ID, playwright, serve, workspace

expect = playwright.expect
RUN_PATH = f"/api/domain/{RUN_ID}"
RUN = {
    "id": RUN_ID, "title": "Coastal observations", "runner": "pi", "stage": "build",
    "active": True, "detail_revision": "1",
    "insights": {"drafts": {"approved": 1}, "active_jobs": [], "elapsed_s": 120, "blocker": False},
}
REVIEW = {"id": "review-7", "title": "Depth check", "role": "verify", "status": "completed"}
SOURCE = {"id": "source-1", "title": "sonar.csv", "status": "loaded"}
TASK = {"id": "case-7", "title": "Echo sounding", "version": 2, "status": "approved"}
ORIGINAL_TASK_ID = "case-7@1"
LATEST_TASK_ID = "case-7@2"
PLUGIN = {"id": "assemble-2", "title": "tide-datum", "status": "adopted"}
EVALUATION = {"id": "validate-2", "title": "Candidate validation", "status": "completed"}
PUBLIC_EVENT = {
    "id": 1, "event": "pi_activity", "status": "completed", "at": 1700000000, "job": REVIEW["id"],
    "fields": {"operation": "tool_execution_end", "role": "verify", "tool": "read", "artifact_id": "event-1"},
}
REVIEW_EVENT = {
    "id": 2, "event": "job", "status": "completed", "at": 1700000002, "job": REVIEW["id"],
    "fields": {"operation": "verify", "role": "verify", "scenario_id": TASK["id"]},
}
ROWS = {
    "activity": [REVIEW],
    "sources": [SOURCE],
    "tasks": [TASK, {"id": "case-8", "title": "Salinity", "version": 1}],
    "plugins": [PLUGIN],
    "evaluation": [EVALUATION],
}
LATEST_TASK = TASK | {
    "blocks": [
        {"label": "Prompt", "text": "Give the depth with units."},
        {"label": "Evidence", "headers": ["File", "Offset"], "rows": [
            [{"section": "sources", "id": SOURCE["id"], "label": "Inspect sonar.csv"}, 0],
        ]},
    ],
    "links": [{"section": "tasks", "id": ORIGINAL_TASK_ID, "label": "Original draft"}],
}
DETAILS = {
    ("event", "event-1"): {
        "id": "event-1", "title": "Read source",
        "blocks": [{"label": "Result", "text": "Read the depth column."}],
    },
    ("activity", REVIEW["id"]): REVIEW | {
        "blocks": [{"label": "Feedback", "text": {"en": "Accept equivalent units", "zh": "允许等价单位"}}],
        "links": [{"section": "tasks", "id": TASK["id"], "label": "Open task 7"}],
    },
    ("tasks", TASK["id"]): LATEST_TASK,
    ("tasks", LATEST_TASK_ID): LATEST_TASK | {"id": LATEST_TASK_ID},
    ("tasks", ORIGINAL_TASK_ID): TASK | {
        "id": ORIGINAL_TASK_ID, "version": 1, "status": "returned",
        "blocks": [{"label": "Prompt", "text": "Round the depth to two decimals."}],
    },
    ("sources", SOURCE["id"]): SOURCE | {
        "blocks": [{"label": "Preview", "text": "<b>depth</b>,1800", "code": True}],
    },
    ("plugins", PLUGIN["id"]): PLUGIN | {
        "blocks": [{"label": "Change", "text": "Check the sign of the datum offset."}],
        "links": [{"section": "evaluation", "id": EVALUATION["id"], "label": "Open validation"}],
    },
    ("evaluation", EVALUATION["id"]): EVALUATION | {
        "blocks": [{"label": "Scores", "headers": ["Version", "Score"], "rows": [
            ["Incumbent", "65%"], ["Candidate", "90%"],
        ]}],
    },
    ("delivery", "report"): {
        "id": "report", "title": "Delivery report",
        "blocks": [{"label": "Remaining limitations", "text": "Only nearshore records were represented."}],
    },
}


def open_run(page, run=RUN, *, events=(), location="", task_page_two=None, compact_summary=False):
    requests = []

    def respond(route, path):
        assert route.request.method == "GET"
        if compact_summary and path == RUN_PATH + "/summary":
            return route.fulfill(json={key: run[key] for key in ("id", "active", "stage", "detail_revision")})
        if path in (RUN_PATH, RUN_PATH + "/summary"):
            return route.fulfill(json=run)
        if path == RUN_PATH + "/activity":
            return route.fulfill(json={"events": list(events), "available": True, "before": None})
        if path == RUN_PATH + "/records":
            query = parse_qs(urlsplit(route.request.url).query)
            section, = query["section"]
            if "revision_of" in query:
                assert section == "tasks"
                case_id, = query["revision_of"]
                assert "id" not in query and "page" not in query
                latest = next((row.get("version") for row in ROWS["tasks"] if row["id"] == case_id), None)
                return route.fulfill(json={"latest_version": latest})
            item = query.get("id", [None])[0]
            requests.append((section, item))
            if item is not None:
                return route.fulfill(json=DETAILS[section, item])
            if section == "tasks" and task_page_two is not None:
                if query["page"] == ["2"]:
                    return route.fulfill(json={"rows": task_page_two, "next_page": None})
                return route.fulfill(json={"rows": ROWS["tasks"], "next_page": 2})
            assert query["page"] == ["1"]
            term = query.get("q", [""])[0].casefold()
            rows = [row for row in ROWS.get(section, []) if term in row["title"].casefold()]
            return route.fulfill(json={"rows": rows, "next_page": None})
        return route.fulfill(json={"runs": []})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}" + location)
    return requests


def test_run_history_shows_loading_until_pi_detail_arrives(workspace):
    page, _ = workspace
    compact = {key: RUN[key] for key in ("id", "title", "runner", "stage")}
    detail = RUN | {"active": False, "activity": {"available": True}}
    reads = []
    delayed = []

    def respond(route, path):
        if path == "/api/domain":
            return route.fulfill(json={"runs": [compact]})
        reads.append(path)
        if path == RUN_PATH:
            delayed.append(route)
            return
        if path == RUN_PATH + "/activity":
            return route.fulfill(json={"events": [], "available": True, "before": None})
        return route.fulfill(status=404, json={"error": "not-found"})

    serve(page, respond)
    page.locator("#domain-run-list-button").click()
    with page.expect_request(HOST + RUN_PATH):
        page.locator(f'#domain-runs [data-run-id="{RUN_ID}"] a').click()
    expect(page.locator("#domain-overview")).to_have_text(compact["title"])
    expect(page.locator("#domain-detail-loading")).to_be_visible()
    expect(page.locator("#domain-work-sections")).to_have_count(0)
    assert reads == [RUN_PATH]

    with page.expect_response(HOST + RUN_PATH + "/activity"):
        delayed.pop().fulfill(json=detail)
    expect(page.locator("#domain-detail-loading")).to_have_count(0)
    expect(page.locator("#domain-work-sections button")).to_have_count(6)
    assert reads == [RUN_PATH, RUN_PATH + "/activity"]


def test_pi_preflight_has_the_current_workspace_before_state_is_written(workspace):
    page, _ = workspace
    preflight = RUN | {
        "stage": "preflight", "detail_revision": None,
        "insights": {"drafts": {}, "active_jobs": []},
        "job": {"operation": "preflight", "completed": 1, "total": 2},
        "command": {"status": "running", "can_pause": True},
    }
    open_run(page, preflight)
    expect(page.locator("#domain-work-sections button")).to_have_count(6)
    expect(page.locator("#domain-pause")).to_be_enabled()
    expect(page.locator("#domain-job-progress")).to_have_attribute("value", "1")
    expect(page.locator("#domain-stages")).to_have_count(0)


def test_older_activity_can_be_retried_in_place_after_a_read_failure(workspace):
    page, language = workspace
    newest = REVIEW_EVENT | {"id": 6, "job": "verify-latest"}
    earlier = REVIEW_EVENT | {"id": 2, "job": "verify-earlier"}
    detail = RUN | {"active": False, "activity": {"available": True, "latest": newest}}
    requests = []

    def respond(route, path):
        if path == RUN_PATH:
            return route.fulfill(json=detail)
        assert path == RUN_PATH + "/activity"
        query = parse_qs(urlsplit(route.request.url).query)
        if "before" not in query:
            return route.fulfill(json={"events": [newest], "available": True, "before": newest["id"]})
        requests.append(query["before"])
        if len(requests) == 1:
            return route.fulfill(status=503, json={"error": "domain-state-unavailable"})
        return route.fulfill(json={"events": [earlier], "available": True, "before": None})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}")
    timeline = page.locator("#domain-activity-scroll")
    footer = timeline.locator(".domain-activity__older")
    button = footer.locator("#domain-activity-older")
    latest_row = timeline.locator('[data-job="verify-latest"]')
    expect(latest_row).to_be_visible()
    button.click()
    expect(footer.get_by_role("alert")).to_have_text(
        "Could not load older activity." if language == "en" else "无法读取更早的活动记录。")
    expect(button).to_have_text(
        "Retry loading older activity" if language == "en" else "重试加载更早的记录")
    expect(button).to_be_enabled()
    expect(latest_row).to_be_visible()
    button.click()
    expect(timeline.locator('[data-job="verify-earlier"]')).to_be_visible()
    expect(latest_row).to_be_visible()
    expect(footer).to_have_count(0)
    assert requests == [["6"], ["6"]]


def test_reference_retry_and_replacement_failures_are_visible_inside_the_dialog(workspace):
    page, language = workspace
    en = language == "en"
    source_id = "source-7"
    source = {"id": source_id, "label": "Tide chart", "status": "failed", "reason": "unavailable_web",
              "retryable": True, "replaceable": True}
    detail = RUN | {"active": False, "references": [source]}
    requests = []

    def respond(route, path):
        if path in (RUN_PATH, RUN_PATH + "/summary"):
            return route.fulfill(json=detail)
        if path == RUN_PATH + "/retry-reference":
            assert route.request.method == "POST"
            requests.append(route.request.post_data_json)
            if len(requests) < 3:
                return route.fulfill(status=409, json={"error": "domain-reference-not-retryable"})
            source.update(status="loaded", retryable=False, replaceable=False)
            return route.fulfill(json=detail | {"detail_revision": "2"})
        assert path == RUN_PATH + "/records"
        return route.fulfill(json={"rows": [], "next_page": None})

    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}&section=sources")
    title = "Resolve failed references" if en else "处理失败资料"
    page.get_by_role("button", name=f"{title} (1)", exact=True).click()
    dialog = page.get_by_role("dialog", name=title)
    alert = dialog.get_by_role("alert")
    retry = dialog.get_by_role("button", name="Retry reference" if en else "重试资料", exact=True)
    retry.click()
    expect(alert).to_have_text("Could not retry this reference. Try again." if en else "无法重试这份资料。请稍后再试。")
    expect(retry).to_be_enabled()
    dialog.get_by_role("button", name="Replace reference" if en else "更换资料", exact=True).click()
    expect(alert).to_have_count(0)
    text = dialog.get_by_role("textbox", name="Reference text" if en else "参考文本")
    text.fill("Replacement measurements")
    submit = dialog.get_by_role("button", name="Replace and retry" if en else "更换并重试", exact=True)
    submit.click()
    expect(alert).to_have_text(
        "Could not replace this reference. Check the input and try again." if en else "无法更换这份资料。请检查填写内容后重试。")
    expect(text).to_have_value("Replacement measurements")
    submit.click()
    expect(dialog.get_by_role("status")).to_have_text(
        "No references need attention." if en else "没有需要处理的参考资料。")
    expect(alert).to_have_count(0)
    assert requests == [
        {"source_id": source_id},
        {"source_id": source_id, "replacement": {"text": "Replacement measurements"}},
        {"source_id": source_id, "replacement": {"text": "Replacement measurements"}},
    ]


def test_run_loads_records_on_demand_and_follows_links_in_one_inspector(workspace):
    page, language = workspace
    requests = open_run(page)
    tabs = page.locator("#domain-work-sections button")
    expect(tabs).to_have_count(6)
    assert tabs.evaluate_all("buttons => buttons.map(b => b.id)") == [
        "domain-work-activity", "domain-work-sources", "domain-work-tasks",
        "domain-work-evaluation", "domain-work-plugins", "domain-work-delivery",
    ]
    expect(page.locator("#domain-work-activity")).to_have_attribute("aria-pressed", "true")
    review = page.locator(".run-record").filter(has_text="Depth check")
    expect(review).to_be_visible()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_be_hidden()
    assert set(requests) == {("activity", None)}

    review.press("Enter")
    expect(review).to_be_visible()
    expect(inspector).to_contain_text("Accept equivalent units" if language == "en" else "允许等价单位")
    inspector.get_by_role("button", name="Open task 7").click()
    expect(inspector).to_contain_text("Give the depth with units.")
    expect(inspector.get_by_role("cell", name="0", exact=True)).to_be_visible()
    inspector.get_by_role("button", name="Inspect sonar.csv").click()
    expect(inspector).to_contain_text("<b>depth</b>,1800")
    expect(inspector).not_to_contain_text("Give the depth with units.")
    inspector.get_by_role("button", name="Back to Echo sounding" if language == "en" else "返回Echo sounding").click()
    expect(inspector).to_contain_text("Give the depth with units.")
    page.go_back()
    expect(inspector).to_contain_text("Accept equivalent units" if language == "en" else "允许等价单位")
    page.keyboard.press("Escape")
    expect(inspector).to_be_hidden()
    expect(review).to_be_focused()


def test_task_filter_and_revision_survive_navigation(workspace):
    page, language = workspace
    open_run(page)
    tasks = page.locator("#domain-tasks-card")
    page.locator("#domain-work-tasks").click()
    rows = tasks.locator(".run-record")
    expect(rows).to_have_count(2)
    search = tasks.get_by_role("searchbox")
    search.fill("echo")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text("Echo sounding")
    page.locator("#domain-work-sources").click()
    expect(page.locator(".run-record").filter(has_text="sonar.csv")).to_be_visible()
    page.locator("#domain-work-tasks").click()
    expect(search).to_have_value("echo")
    expect(rows).to_have_count(1)

    rows.click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("Give the depth with units.")
    assert parse_qs(urlsplit(page.url).query)["item"] == [LATEST_TASK_ID]
    inspector.get_by_role("button", name="Original draft").click()
    expect(inspector).to_contain_text("Round the depth to two decimals.")
    expect(inspector.get_by_text("Version 1" if language == "en" else "版本 1", exact=True)).to_be_visible()
    assert parse_qs(urlsplit(page.url).query) == {
        "run": [RUN_ID], "section": ["tasks"], "view": ["tasks"], "item": [ORIGINAL_TASK_ID],
    }
    page.go_back()
    expect(inspector).to_contain_text("Give the depth with units.")
    page.go_forward()
    expect(inspector).to_contain_text("Round the depth to two decimals.")
    page.reload()
    expect(page.locator("#domain-work-tasks")).to_have_attribute("aria-pressed", "true")
    expect(inspector).to_contain_text("Round the depth to two decimals.")
    inspector.locator("#run-inspector-close").click()
    expect(inspector).to_be_hidden()


def test_timeline_opens_job_and_public_event_details(workspace):
    page, language = workspace
    open_run(page, RUN | {"activity": {"available": True, "latest": REVIEW_EVENT}},
             events=(REVIEW_EVENT, PUBLIC_EVENT))
    timeline = page.locator("#domain-activity-history-content")
    review = timeline.locator(f'button[data-record-id="{REVIEW["id"]}"]')
    event = timeline.locator('button[data-record-id="event-1"]')
    expect(review).to_be_visible()
    expect(event).to_be_hidden()
    review.click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("Depth check")
    expect(review).to_have_attribute("aria-current", "true")
    page.keyboard.press("Escape")
    expect(inspector).to_be_hidden()
    expect(review).to_be_focused()

    timeline.get_by_role("button", name="All details" if language == "en" else "全部明细", exact=True).click()
    event.click()
    expect(event).to_have_attribute("aria-current", "true")
    expect(inspector).to_contain_text("Read the depth column.")
    assert parse_qs(urlsplit(page.url).query)["view"] == ["event"]


def test_frozen_run_exposes_delivery_report_and_linked_evaluation(workspace):
    page, _ = workspace
    open_run(page, RUN | {"stage": "frozen", "active": False, "plugin_bundle": {"status": "ready"}})
    expect(page.locator("#domain-work-delivery")).to_have_attribute("aria-pressed", "true")
    inspector = page.locator("#run-inspector")
    expect(inspector).to_be_hidden()
    page.locator("#run-delivery-report").click()
    expect(inspector).to_contain_text("Only nearshore records were represented.")
    page.keyboard.press("Escape")
    expect(inspector).to_be_hidden()

    page.locator("#domain-work-plugins").click()
    page.locator("#domain-plugins-card .run-record").filter(has_text="tide-datum").click()
    expect(inspector).to_contain_text("Check the sign of the datum offset.")
    inspector.get_by_role("button", name="Open validation").click()
    expect(inspector.get_by_role("row", name="Incumbent 65%")).to_be_visible()
    expect(inspector.get_by_role("row", name="Candidate 90%")).to_be_visible()


def test_live_progress_and_the_run_inputs_load_separately(workspace, monkeypatch):
    page, language = workspace
    run = RUN | {"insights": RUN["insights"] | {"active_jobs": [
        {"id": "writer", "kind": "build", "action": "tool", "tool": "mcp__harnessgrad__read_source"},
        {"id": "fetch", "kind": "fetch", "status": "running", "parent": "writer", "network": {
            "host": "tides.example", "route": "proxy", "event": "web_download", "status": "progress",
            "at": 1700000000, "bytes_received": 64, "bytes_total": 100}},
    ]}}
    monkeypatch.setitem(DETAILS, ("overview", "config"), {
        "id": "config", "title": "Fixture configuration",
        "blocks": [{"label": "Workflow model", "text": "saved-model"}],
    })
    requests = open_run(page, run)
    current = page.get_by_role("region", name="Current jobs" if language == "en" else "当前任务")
    expect(current).to_contain_text("tides.example")
    expect(current).to_contain_text("64%")
    expect(current).not_to_contain_text("mcp__")
    assert ("overview", "config") not in requests
    page.get_by_role("button", name="Run configuration" if language == "en" else "本次配置").click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("saved-model")
    expect(page.locator("#domain-view-process")).to_have_count(0)
    inspector.get_by_role("button", name="Expand" if language == "en" else "展开", exact=True).click()
    expect(page.locator("#domain-run-content")).to_be_hidden()
    page.keyboard.press("Escape")
    expect(inspector).to_be_visible()
    expect(page.locator("#domain-run-content")).to_be_visible()
    page.keyboard.press("Escape")
    expect(inspector).to_be_hidden()


def test_draft_is_preserved_when_newer_revision_arrives(workspace, monkeypatch):
    page, language = workspace
    run = RUN.copy()
    old = DETAILS["tasks", LATEST_TASK_ID]
    monkeypatch.setitem(DETAILS, ("tasks", LATEST_TASK_ID), old | {"blocks": [
        {"label": "Question", "text": "Original text", "group": "question"},
        *[{"label": "Example", "text": "Context " * 30, "group": "question"} for _ in range(8)],
        {"label": "Review", "text": "Accept metres", "group": "review"},
    ]})
    monkeypatch.setitem(DETAILS, ("tasks", "case-7@3"), {
        "title": "Echo sounding", "version": 3, "blocks": [{"label": "Prompt", "text": "Updated text"}],
    })
    open_run(page, run)
    page.locator("#domain-work-tasks").click()
    page.locator("#domain-tasks-card .run-record").first.click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("Original text")
    assert inspector.locator(".run-subsections").evaluate("nav => nav.clientHeight >= nav.firstElementChild.clientHeight")
    inspector.get_by_role("button", name="Review" if language == "en" else "验题记录", exact=True).click()
    expect(inspector).to_contain_text("Accept metres")
    monkeypatch.setitem(ROWS, "tasks", [TASK | {"version": 3}])
    run.update(detail_revision="2", active=False, stage="frozen")
    newer = inspector.get_by_role("button", name="A newer draft is available. View it" if language == "en" else "已有新版题稿，查看新版")
    expect(newer).to_be_visible(timeout=10000)
    expect(inspector).to_contain_text("Accept metres")
    expect(page.locator("#domain-work-tasks")).to_have_attribute("aria-pressed", "true")
    newer.click()
    expect(inspector).to_contain_text("Updated text")
    expect(newer).to_have_count(0)


def test_split_inspector_keeps_the_selected_row_focused(workspace, monkeypatch):
    page, _ = workspace
    monkeypatch.setitem(DETAILS, ("tasks", "case-8@1"), ROWS["tasks"][1] | {
        "blocks": [{"label": "Prompt", "text": "Calculate the salinity."}],
    })
    open_run(page)
    page.locator("#domain-work-tasks").click()
    tasks = page.locator("#domain-tasks-card")
    first = tasks.get_by_role("button", name="Echo sounding", exact=False)
    second = tasks.get_by_role("button", name="Salinity", exact=False)
    inspector = page.locator("#run-inspector")
    first.press("Enter")
    expect(inspector).to_contain_text("Give the depth with units.")
    expect(first).to_be_focused()
    # Put the top of the inspector above the viewport without scrolling the visible rows away.
    main = page.locator("#console-main")
    scrolled = main.evaluate("""main => {
        main.querySelector('#domain-detail').style.paddingBottom = '100vh';
        main.scrollTop += main.querySelector('#run-inspector').getBoundingClientRect().top + 8;
        return main.scrollTop;
    }""")
    expect(second).to_be_in_viewport()
    second.press("Enter")
    expect(inspector).to_contain_text("Calculate the salinity.")
    expect(second).to_be_focused()
    assert main.evaluate("main => main.scrollTop") == scrolled
    page.keyboard.press("Escape")
    expect(inspector).to_be_hidden()
    expect(second).to_be_focused()


def test_run_information_can_return_to_the_detail_it_temporarily_replaced(workspace, monkeypatch):
    page, language = workspace
    monkeypatch.setitem(DETAILS, ("overview", "config"), {
        "id": "config", "title": "Run settings fixture", "blocks": [{"label": "Model", "text": "saved-model"}],
    })
    monkeypatch.setitem(DETAILS, ("overview", "usage"), {
        "id": "usage", "title": "Usage fixture", "blocks": [{"label": "Requests", "text": "Five calls"}],
    })
    open_run(page)
    page.locator("#domain-work-tasks").click()
    page.locator("#domain-tasks-card .run-record").first.click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("Give the depth with units.")
    original = page.url
    config = page.get_by_role("button", name="Run configuration" if language == "en" else "本次配置", exact=True)
    usage = page.get_by_role("button", name="Time and usage" if language == "en" else "耗时与用量", exact=True)
    back = inspector.get_by_role("button", name="← Back to details" if language == "en" else "← 返回详情", exact=True)

    config.click()
    expect(inspector).to_contain_text("saved-model")
    back.click()
    expect(inspector).to_contain_text("Give the depth with units.")
    assert page.url == original

    config.click()
    usage.click()
    expect(inspector).to_contain_text("Five calls")
    back.click()
    expect(inspector).to_contain_text("Give the depth with units.")
    assert page.url == original


def test_grouped_details_appear_as_soon_as_a_live_record_finishes(workspace, monkeypatch):
    page, language = workspace
    run = RUN | {"insights": RUN["insights"] | {"active_jobs": [
        {"id": REVIEW["id"], "kind": "verify", "artifact_id": "event-1"},
    ]}}
    partial = {"id": "event-1", "title": "Read source", "blocks": [{"label": "Status", "text": "In progress"}]}
    monkeypatch.setitem(DETAILS, ("event", "event-1"), partial)
    open_run(page, run)
    page.get_by_role("region", name="Current jobs" if language == "en" else "当前任务").get_by_role("button").click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("In progress")
    monkeypatch.setitem(DETAILS, ("event", "event-1"), partial | {"blocks": [
        {"label": "Question", "text": "What is the depth?", "group": "question"},
        {"label": "Review", "text": "Accept equivalent units", "group": "review"},
    ]})
    run.update(detail_revision="2", active=False)
    first = inspector.get_by_role("button", name="Question and answer" if language == "en" else "题面与答案")
    expect(first).to_have_attribute("aria-pressed", "true", timeout=10000)
    expect(inspector).to_contain_text("What is the depth?")


def test_live_detail_removes_expansion_when_text_is_replaced(workspace, monkeypatch):
    page, language = workspace
    run = RUN | {"insights": RUN["insights"] | {"active_jobs": [
        {"id": REVIEW["id"], "kind": "verify", "artifact_id": "event-1"},
    ]}}
    text = "\n".join(f"Line {i}" for i in range(55))
    partial = {"id": "event-1", "title": "Read source", "blocks": [
        {"label": "Preview", "text": text}, {"label": "Result", "text": text},
    ]}
    monkeypatch.setitem(DETAILS, ("event", "event-1"), partial)
    open_run(page, run)
    page.get_by_role("region", name="Current jobs" if language == "en" else "当前任务").get_by_role("button").click()
    inspector = page.locator("#run-inspector")
    show = "Show all" if language == "en" else "展开全文"
    collapse = "Collapse" if language == "en" else "收起"
    inspector.locator(".run-block").filter(has_text="Preview").get_by_role("button", name=show, exact=True).click()
    inspector.locator(".run-block").filter(has_text="Result").get_by_role("button", name=show, exact=True).click()
    expect(inspector.get_by_role("button", name=collapse, exact=True)).to_have_count(2)

    monkeypatch.setitem(DETAILS, ("event", "event-1"), partial | {"blocks": [
        {"label": "Preview", "headers": ["Depth"], "rows": [[1800]]},
        {"label": "Result", "text": "Finished."},
    ]})
    run.update(detail_revision="2", active=False)
    expect(inspector.get_by_role("cell", name="1800", exact=True)).to_be_visible(timeout=10000)
    expect(inspector.get_by_text("Finished.", exact=True)).to_be_visible()
    expect(inspector.get_by_role("button", name=collapse, exact=True)).to_have_count(0)
    expect(inspector.get_by_role("button", name=show, exact=True)).to_have_count(0)
    expect(inspector.locator(".run-text[data-expanded]")).to_have_count(0)


def test_newer_draft_notice_survives_paging_without_refreshing_pinned_content(workspace, monkeypatch):
    page, language = workspace
    run = RUN.copy()
    requests = open_run(page, run, location=f"&section=tasks&view=tasks&item={ORIGINAL_TASK_ID}",
                        task_page_two=[{"id": "case-9", "title": "Tides", "version": 1}])
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("Round the depth to two decimals.")
    newer = inspector.get_by_role("button", name="A newer draft is available. View it" if language == "en" else "已有新版题稿，查看新版")
    expect(newer).to_be_visible()
    tasks = page.locator("#domain-tasks-card")
    tasks.get_by_role("button", name="Next" if language == "en" else "下一页", exact=True).click()
    expect(tasks).to_contain_text("Tides")
    expect(newer).to_be_visible()

    monkeypatch.setitem(ROWS, "tasks", [TASK | {"version": 3}])
    monkeypatch.setitem(DETAILS, ("tasks", "case-7@3"), {
        "title": "Echo sounding", "version": 3, "blocks": [{"label": "Prompt", "text": "Version three question."}],
    })
    with page.expect_response(lambda response: "revision_of=case-7" in response.url) as revised:
        run.update(detail_revision="2", active=False)
    assert revised.value.json() == {"latest_version": 3}
    expect(inspector).to_contain_text("Round the depth to two decimals.")
    newer.click()
    expect(inspector).to_contain_text("Version three question.")
    assert requests.count(("tasks", ORIGINAL_TASK_ID)) == 1


def test_same_timestamp_revision_refreshes_run_and_notifies_open_activity_question(workspace, monkeypatch):
    from harnessgrad.customization.workflow.public_summary import revision_label

    page, language = workspace
    before = revision_label([1, 21, 2048, 1000, 1000])
    after = revision_label([1, 22, 2048, 1000, 1000])
    run = RUN | {"detail_revision": before}
    implicit = TASK["id"]
    newest = f"{implicit}@3"
    monkeypatch.setitem(DETAILS, ("tasks", implicit), TASK | {"blocks": [
        {"label": "Question", "text": "Read the sounding.", "group": "question"},
        {"label": "Review", "text": "Keep the original review.", "group": "review"},
    ]})
    requests = open_run(page, run, compact_summary=True)
    page.locator(".run-record").filter(has_text="Depth check").click()
    inspector = page.locator("#run-inspector")
    with page.expect_response(lambda response: f"revision_of={implicit}" in response.url, timeout=10000) as initial:
        inspector.get_by_role("button", name="Open task 7").click()
    assert initial.value.json() == {"latest_version": 2}
    review = inspector.get_by_role("button", name="Review" if language == "en" else "验题记录", exact=True)
    review.click()
    expect(inspector).to_contain_text("Keep the original review.")
    assert parse_qs(urlsplit(page.url).query)["item"] == [implicit]
    newer = inspector.get_by_role("button", name="A newer draft is available. View it" if language == "en" else "已有新版题稿，查看新版")
    expect(newer).to_have_count(0)

    revised_record = TASK | {"id": newest, "version": 3, "blocks": [{"label": "Prompt", "text": "Use the corrected sounding."}]}
    monkeypatch.setitem(DETAILS, ("tasks", newest), revised_record)
    monkeypatch.setitem(DETAILS, ("tasks", implicit), revised_record | {"id": implicit})
    monkeypatch.setitem(ROWS, "tasks", [TASK | {"version": 3}])
    with page.expect_response(HOST + RUN_PATH, timeout=10000) as updated:
        run.update(detail_revision=after, insights=RUN["insights"] | {"drafts": {"approved": 2}})
    assert updated.value.json()["insights"]["drafts"] == {"approved": 2}
    summary = page.get_by_role("group", name="Draft status" if language == "en" else "题稿状态")
    expect(summary).to_contain_text("2")
    expect(newer).to_be_visible()
    expect(review).to_be_focused()
    expect(review).to_have_attribute("aria-pressed", "true")
    expect(inspector).to_contain_text("Keep the original review.")
    assert requests.count(("tasks", implicit)) == 1

    newer.click()
    expect(inspector).to_contain_text("Use the corrected sounding.")
    expect(newer).to_have_count(0)
    assert parse_qs(urlsplit(page.url).query)["item"] == [newest]
