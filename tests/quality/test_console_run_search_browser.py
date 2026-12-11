"""Offline browser coverage of server-side run record search and pagination."""
from urllib.parse import parse_qs, urlsplit

from console.uat.dropdowns import choose_option
from test_console_domain_browser import HOST, RUN_ID, playwright, serve, workspace

expect = playwright.expect
RUN_PATH = f"/api/domain/{RUN_ID}"
RECORDS_PATH = RUN_PATH + "/records"
RUN = {
    "id": RUN_ID, "title": "Coastal observations", "runner": "pi", "stage": "build",
    "active": False, "command": {"status": "paused"}, "detail_revision": "1",
    "insights": {"drafts": {}, "active_jobs": [], "elapsed_s": 120, "blocker": False},
}


def task(number, title, *, status="approved", purpose="validation", category="Water levels"):
    return {"id": f"case-{number}", "title": title, "status": status, "purpose": purpose,
            "category": category, "version": 1}


TASKS = [
    task(1, "Salinity gradients", status="draft", category="Water chemistry"),
    task(2, "Tidal range", status="draft"),
    task(3, "Tidal rise", purpose="train"),
    task(4, "Tidal mixing", category="Water chemistry"),
    task(5, "Tidal height"),
    task(6, "Tidal datum"),
]
FILTERS = ("status", "kind", "purpose", "category")


def query_of(url):
    return {key: values[0] for key, values in parse_qs(urlsplit(url).query).items()}


def respond(route, path):
    assert route.request.method == "GET"
    if path in (RUN_PATH, RUN_PATH + "/summary"):
        return route.fulfill(json=RUN)
    if path != RECORDS_PATH:
        return route.fulfill(json={"runs": []})
    query = query_of(route.request.url)
    rows = TASKS if query["section"] == "tasks" else []
    facets = {field: sorted({row[field] for row in rows if field in row}) for field in FILTERS}
    search = query.get("q", "").casefold()
    matches = [
        row for row in rows if search in row["title"].casefold()
        and all(not query.get(field) or row.get(field) == query[field] for field in FILTERS)
    ]
    # One record per page keeps the browser fixture small and exercises paging
    # when the first visible page does not contain the matching record or facet.
    number = int(query["page"])
    return route.fulfill(json={
        "rows": matches[number - 1:number],
        "next_page": number + 1 if number < len(matches) else None,
        "total": len(matches),
        "facets": facets,
    })


def is_question_page(request, number):
    if urlsplit(request.url).path != RECORDS_PATH:
        return False
    query = query_of(request.url)
    return query.get("section") == "tasks" and query.get("page") == str(number)


def test_question_search_and_facets_are_preserved_across_pages(workspace):
    page, language = workspace
    en = language == "en"
    serve(page, respond)
    page.goto(HOST + f"/domain.html?run={RUN_ID}&section=tasks")
    tasks = page.locator("#domain-tasks-card")
    rows = tasks.locator(".run-record")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text("Salinity gradients")
    search = tasks.get_by_role("searchbox", name="Search questions in this run" if en else "搜索本次运行的题目")
    search.fill("tidal")
    search.press("Enter")
    expect(rows).to_contain_text("Tidal range")

    choose_option(tasks.get_by_role("combobox", name="All statuses" if en else "全部状态"), "approved")
    expect(rows).to_contain_text("Tidal rise")
    choose_option(tasks.get_by_role("combobox", name="All splits" if en else "全部用途"), "validation")
    expect(rows).to_contain_text("Tidal mixing")
    choose_option(tasks.get_by_role("combobox", name="All categories" if en else "全部能力"), "Water levels")
    expect(rows).to_contain_text("Tidal height")

    filters = {"q": "tidal", "status": "approved", "purpose": "validation", "category": "Water levels"}
    next_page = tasks.get_by_role("button", name="Next" if en else "下一页", exact=True)
    previous_page = tasks.get_by_role("button", name="Previous" if en else "上一页", exact=True)
    with page.expect_request(lambda request: is_question_page(request, 2)) as forward:
        next_page.click()
    assert query_of(forward.value.url) == filters | {"section": "tasks", "page": "2"}
    expect(rows).to_contain_text("Tidal datum")
    expect(search).to_have_value("tidal")
    expect(tasks.get_by_role("status").filter(has_text="2 matching records" if en else "2 条匹配记录")).to_be_visible()
    expect(next_page).to_be_disabled()

    with page.expect_request(lambda request: is_question_page(request, 1)) as backward:
        previous_page.click()
    assert query_of(backward.value.url) == filters | {"section": "tasks", "page": "1"}
    expect(rows).to_contain_text("Tidal height")
    expect(search).to_have_value("tidal")
    expect(previous_page).to_be_disabled()


def test_source_list_keeps_reference_actions_in_its_toolbar(workspace):
    page, language = workspace
    en = language == "en"
    run = {
        **RUN, "can_add_reference": True,
        "references": [
            {"id": "guide", "label": "Field notes", "status": "loaded"},
            {"id": "appendix", "label": "Data file", "status": "failed",
             "retryable": True, "replaceable": True},
        ],
    }
    mutations = []

    def respond_sources(route, path):
        if route.request.method == "POST":
            assert path == RUN_PATH + "/retry-reference"
            mutations.append(route.request.post_data_json)
            run["detail_revision"] = "2"
            run["references"][1].update(status="loaded", retryable=False, replaceable=False)
            return route.fulfill(json=run)
        if path in (RUN_PATH, RUN_PATH + "/summary"):
            return route.fulfill(json=run)
        if path == RECORDS_PATH:
            assert query_of(route.request.url)["section"] == "sources"
            return route.fulfill(json={
                "rows": [
                    {"id": ref["id"], "title": ref["label"], "status": ref["status"], "kind": "reference"}
                    for ref in run["references"]
                ],
                "next_page": None,
                "total": 2,
            })
        return route.fulfill(json={"runs": []})

    serve(page, respond_sources)
    page.goto(HOST + f"/domain.html?run={RUN_ID}&section=sources")
    sources = page.locator("#domain-sources-card")
    expect(sources.locator(".run-record")).to_have_count(2)
    expect(sources.get_by_text("Field notes", exact=True)).to_have_count(1)
    add = sources.get_by_role("button", name="Add reference" if en else "补充参考资料")
    add.click()
    expect(sources.get_by_role("dialog", name="Add reference" if en else "补充参考资料")).to_be_visible()
    page.keyboard.press("Escape")
    label = "Resolve failed references" if en else "处理失败资料"
    sources.get_by_role("button", name=f"{label} (1)").click()
    dialog = sources.get_by_role("dialog", name=label)
    expect(dialog.get_by_text("Data file")).to_be_visible()
    expect(dialog.get_by_text("Field notes")).to_have_count(0)
    dialog.get_by_role("button", name="Replace reference" if en else "更换资料").click()
    dialog.get_by_role("textbox", name="Reference text" if en else "参考文本").fill("Replacement data")
    dialog.get_by_role("button", name="Replace and retry" if en else "更换并重试").click()
    expect(dialog.get_by_role("status")).to_have_text(
        "No references need attention." if en else "没有需要处理的参考资料。")
    assert mutations == [{"source_id": "appendix", "replacement": {"text": "Replacement data"}}]


def test_disabled_submit_arrow_explains_why_without_changing_the_button(workspace):
    page, language = workspace
    serve(page, lambda route, path: route.fulfill(json={"runs": []}))
    arrow = page.locator("#domain-start")
    expect(arrow).to_be_disabled()
    bounds = arrow.bounding_box()
    assert bounds is not None
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2)
    expect(page.get_by_role("tooltip")).to_have_text("Enter a task goal" if language == "en" else "请输入任务目标")
    page.mouse.move(0, 0)
    expect(page.get_by_role("tooltip")).to_have_count(0)


def test_long_detail_scrolls_with_the_inspector_after_expanding(workspace):
    page, language = workspace
    en = language == "en"
    source = {"id": "report", "title": "Field report", "kind": "reference"}

    def respond_detail(route, path):
        if path == RECORDS_PATH:
            if query_of(route.request.url).get("id") == "report":
                return route.fulfill(json={
                    **source,
                    "blocks": [{"label": "Preview", "text": "\n".join(f"Observation {i}" for i in range(60))}],
                })
            return route.fulfill(json={"rows": [source], "next_page": None})
        return respond(route, path)

    serve(page, respond_detail)
    page.goto(HOST + f"/domain.html?run={RUN_ID}&section=sources")
    sources = page.locator("#domain-sources-card")
    sources.get_by_role("button", name="Field report", exact=False).click()
    inspector = page.locator("#run-inspector")
    expect(sources).to_be_visible()
    assert sources.evaluate("node => getComputedStyle(node).maxBlockSize") == (
        inspector.evaluate("node => getComputedStyle(node).maxBlockSize"))
    preview = inspector.locator(".run-text")
    expect(preview).to_have_css("overflow-y", "hidden")
    assert preview.evaluate("node => node.scrollHeight > node.clientHeight")
    inspector.get_by_role("button", name="Show all" if en else "展开全文").click()
    assert preview.evaluate("node => node.scrollHeight === node.clientHeight")
    body = inspector.locator(".run-inspector-body")
    assert body.evaluate("node => node.scrollHeight > node.clientHeight")
