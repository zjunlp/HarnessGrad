"""Verify that a reader can inspect older events while monitoring a live run."""

from console.uat.dropdowns import choose_option
from test_console_domain_browser import workspace
from test_console_run_inspector_browser import REVIEW, RUN, expect, open_run


def _activity_event(event_id, target, *, role="build", status="completed", job=None, kind="job", **fields):
    return {
        "id": event_id, "event": kind, "status": status, "at": 1700000000 + event_id, "job": job,
        "fields": {"operation": role, "role": role, "host": target, **fields},
    }


def test_live_timeline_follows_with_a_pinned_inspector_and_preserves_older_reading(workspace):
    page, _ = workspace
    initial = _activity_event(30, "pinned.example.org", role="verify", job=REVIEW["id"])
    events = [initial, *(_activity_event(index, f"history-{index}.example.org") for index in range(29, 0, -1))]
    open_run(page, RUN | {"activity": {"available": True, "latest": initial}}, events=events)
    timeline = page.locator("#domain-activity-history-content")
    viewport = timeline.locator("#domain-activity-scroll")
    newest = timeline.locator("#domain-activity-newest")

    timeline.locator(f'button[data-record-id="{REVIEW["id"]}"]').click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("Depth check")
    assert viewport.evaluate("node => node.scrollTop") == 0

    events.insert(0, _activity_event(31, "next.example.org"))
    expect(timeline.get_by_text("next.example.org", exact=True)).to_be_visible()
    expect(newest).to_be_hidden()
    expect(inspector).to_contain_text("Depth check")
    assert viewport.evaluate("node => node.scrollTop") == 0

    scroll_top = viewport.evaluate("node => { node.scrollTop = 180; return node.scrollTop; }")
    assert scroll_top > 0
    events.insert(0, _activity_event(32, "after-scroll.example.org"))
    expect(newest).to_be_visible()
    expect(timeline.get_by_text("after-scroll.example.org", exact=True)).to_have_count(0)
    assert viewport.evaluate("node => node.scrollTop") == scroll_top
    expect(inspector).to_contain_text("Depth check")

    newest.click()
    expect(timeline.get_by_text("after-scroll.example.org", exact=True)).to_be_visible()
    expect(newest).to_be_hidden()
    assert viewport.evaluate("node => node.scrollTop") == 0
    expect(inspector).to_contain_text("Depth check")


def test_anomaly_counter_counts_filtered_events_including_nested_steps(workspace):
    page, language = workspace
    build_job = "build-7"
    events = [
        _activity_event(5, "build.example.org", job=build_job, scenario_ids=["case-7", "case-8"]),
        _activity_event(4, "first.example.org", job=build_job, status="failed", kind="web_dns", scenario_id="case-7"),
        _activity_event(3, "second.example.org", job=build_job, status="failed", kind="web_dns", scenario_id="case-8"),
        _activity_event(2, "review.example.org", role="verify", status="failed", scenario_id="case-7"),
    ]
    open_run(page, RUN | {"activity": {"available": True, "latest": events[0]}}, events=events)
    timeline = page.locator("#domain-activity-history-content")
    switch = timeline.get_by_role("button", name="Anomalies only" if language == "en" else "仅看异常")
    count = switch.locator(".domain-activity__filter-count")
    group = timeline.locator(f'[data-job="{build_job}"]')
    expect(group.locator("details")).not_to_have_attribute("open", "")
    expect(count).to_have_text("3")
    expect(switch).to_have_accessible_description(
        "3 anomalous events match the filters, including nested steps"
        if language == "en" else "符合筛选条件的异常事件 3 条，含展开后可见的步骤"
    )

    choose_option(timeline.locator("#domain-activity-role"), "build")
    expect(count).to_have_text("2")
    choose_option(timeline.locator("#domain-activity-task"), "case-7")
    expect(count).to_have_text("1")
    expect(switch).to_have_accessible_description(
        "1 anomalous event matches the filters, including nested steps"
        if language == "en" else "符合筛选条件的异常事件 1 条，含展开后可见的步骤"
    )

    search = timeline.get_by_role("searchbox", name="Search loaded activity" if language == "en" else "搜索已加载的活动")
    search.fill("second.example.org")
    expect(count).to_have_text("0")
    search.fill("first.example.org")
    expect(count).to_have_text("1")

    switch.click()
    expect(switch).to_have_attribute("aria-pressed", "true")
    expect(count).to_have_text("1")
    timeline.get_by_role("button", name="All details" if language == "en" else "全部明细").click()
    expect(count).to_have_text("1")
