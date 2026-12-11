"""Verify that temporary details and related records preserve run navigation."""
from test_console_domain_browser import HOST, workspace
from test_console_run_inspector_browser import DETAILS, LATEST_TASK_ID, RUN, SOURCE, expect, open_run


def test_run_information_leaves_each_tabs_selected_record_intact(workspace, monkeypatch):
    page, language = workspace
    en = language == "en"
    for item, message in (
        ("plan", "Include three measurement tasks."),
        ("blocker", "Waiting for a station record."),
        ("config", "Use the fixed Codex version."),
        ("usage", "Twelve recorded requests."),
    ):
        monkeypatch.setitem(DETAILS, ("overview", item), {
            "id": item, "title": item, "blocks": [{"label": "Fixture", "text": message}],
        })
    run = RUN | {"insights": RUN["insights"] | {"blocker": True, "plan_revision": 1}}
    open_run(page, run)
    tasks = page.locator("#domain-work-tasks")
    sources = page.locator("#domain-work-sources")
    task = page.locator("#domain-tasks-card .run-record").filter(has_text="Echo sounding")
    source = page.locator("#domain-sources-card .run-record").filter(has_text="sonar.csv")
    inspector = page.locator("#run-inspector")
    back = inspector.get_by_role("button", name="← Back to details" if en else "← 返回详情", exact=True)

    tasks.click()
    task.click()
    expect(inspector).to_contain_text("Give the depth with units.")
    original_task_url = page.url
    sources.click()
    source.click()
    expect(inspector).to_contain_text("<b>depth</b>,1800")
    original_source_url = page.url
    tasks.click()
    expect(task).to_have_attribute("aria-current", "true")
    expect(page).to_have_url(original_task_url)

    plan = page.get_by_role("button", name="Coverage and difficulty" if en else "覆盖与难度", exact=True)
    blocker = page.get_by_role("button", name="View cause and affected jobs" if en else "查看原因和受影响的任务", exact=True)
    config = page.get_by_role("button", name="Run configuration" if en else "本次配置", exact=True)
    usage = page.get_by_role("button", name="Time and usage" if en else "耗时与用量", exact=True)
    for control, content in (
        (plan, "Include three measurement tasks."),
        (blocker, "Waiting for a station record."),
        (config, "Use the fixed Codex version."),
        (usage, "Twelve recorded requests."),
    ):
        control.click()
        expect(inspector).to_contain_text(content)
        expect(back).to_be_visible()
        sources.click()
        expect(page).to_have_url(original_source_url)
        expect(inspector).to_contain_text("<b>depth</b>,1800")
        tasks.click()
        expect(page).to_have_url(original_task_url)
        expect(inspector).to_contain_text("Give the depth with units.")

    for control, content, expand in (
        (plan, "Include three measurement tasks.", True),
        (blocker, "Waiting for a station record.", False),
    ):
        control.click()
        expect(inspector).to_contain_text(content)
        if expand:
            inspector.get_by_role("button", name="Expand" if en else "展开", exact=True).click()
            expect(page.locator("#domain-run-content")).to_be_hidden()
            inspector.locator("#run-inspector-close").click()
        else:
            page.keyboard.press("Escape")
        expect(inspector).to_be_hidden()
        expect(page.locator("#domain-run-content")).to_be_visible()
        expect(tasks).to_have_attribute("aria-pressed", "true")
        sources.click()
        expect(page).to_have_url(original_source_url)
        tasks.click()
        expect(page).to_have_url(original_task_url)
        expect(inspector).to_contain_text("Give the depth with units.")

    inspector.locator("#run-inspector-close").click()
    expect(inspector).to_be_hidden()
    sources.click()
    tasks.click()
    expect(inspector).to_be_hidden()


def test_detail_back_follows_each_entry_when_a_record_is_revisited(workspace, monkeypatch):
    page, language = workspace
    en = language == "en"
    source_key = ("sources", SOURCE["id"])
    monkeypatch.setitem(DETAILS, source_key, DETAILS[source_key] | {
        "links": [{"section": "tasks", "id": LATEST_TASK_ID, "label": "Open the citing question"}],
    })
    open_run(page, location="&section=tasks")
    page.locator("#domain-tasks-card .run-record").filter(has_text="Echo sounding").click()
    inspector = page.locator("#run-inspector")
    expect(inspector).to_contain_text("Give the depth with units.")
    first_task = page.url
    inspector.get_by_role("button", name="Inspect sonar.csv", exact=True).click()
    expect(inspector).to_contain_text("<b>depth</b>,1800")
    source = page.url
    inspector.get_by_role("button", name="Open the citing question", exact=True).click()
    expect(page).to_have_url(first_task)
    inspector.get_by_role("button", name="Original draft", exact=True).click()
    expect(inspector).to_contain_text("Round the depth to two decimals.")
    original_draft = page.url
    history_length = page.evaluate("history.length")
    page.reload()
    expect(inspector).to_contain_text("Round the depth to two decimals.")

    def back_to(title):
        return inspector.get_by_role("button", name=("← Back to " if en else "← 返回") + title, exact=True)

    back_to("Echo sounding").click()
    expect(page).to_have_url(first_task)
    back_to("sonar.csv").click()
    expect(page).to_have_url(source)
    back_to("Echo sounding").click()
    expect(page).to_have_url(first_task)
    expect(back_to("sonar.csv")).to_have_count(0)
    assert page.evaluate("history.length") == history_length

    for location in (source, first_task, original_draft):
        page.go_forward()
        expect(page).to_have_url(location)
    expect(inspector).to_contain_text("Round the depth to two decimals.")


def test_ordinary_link_to_same_detail_does_not_reuse_the_old_parent(workspace):
    page, language = workspace
    en = language == "en"
    open_run(page, location="&section=tasks")
    page.locator("#domain-tasks-card .run-record").filter(has_text="Echo sounding").click()
    inspector = page.locator("#run-inspector")
    inspector.get_by_role("button", name="Inspect sonar.csv", exact=True).click()
    expect(inspector).to_contain_text("<b>depth</b>,1800")
    back = inspector.get_by_role("button", name="← Back to Echo sounding" if en else "← 返回Echo sounding", exact=True)
    expect(back).to_be_visible()
    detail_url = page.url

    page.evaluate("window.sameConsoleDocument = true")
    plugins = page.get_by_role("navigation", name="Console navigation" if en else "控制台导航").get_by_role(
        "link", name="Plugin library" if en else "插件库", exact=True,
    )
    plugins.click()
    expect(page).to_have_url(HOST + "/plugins.html")
    # Stand in for a saved deep link rendered on another Console page.
    page.evaluate("""href => {
        const a = document.createElement('a');
        a.href = href;
        a.textContent = 'Reopen saved detail';
        document.querySelector('#console-main').prepend(a);
    }""", detail_url)
    page.get_by_role("link", name="Reopen saved detail", exact=True).click()
    expect(page).to_have_url(detail_url)
    expect(inspector).to_contain_text("<b>depth</b>,1800")
    assert page.evaluate("window.sameConsoleDocument") is True
    expect(back).to_have_count(0)

    page.go_back()
    expect(page).to_have_url(HOST + "/plugins.html")
    page.go_back()
    expect(page).to_have_url(detail_url)
    expect(back).to_be_visible()
