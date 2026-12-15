"""Offline desktop browser coverage for the Console plugin library."""
from pathlib import Path
import re
from urllib.parse import parse_qs, urlsplit

import pytest

from console.uat.dropdowns import choose_option
from console.web.transport import static_path

playwright = pytest.importorskip("playwright.sync_api")
STATIC = Path(__file__).resolve().parents[2] / "console" / "static"
HOST = "http://console.test"
STANDALONE_LIBRARY = "/plugins.html?library=standalone"


def plugin(ref, description, domain, category, kind, *, official=True, local=True, conflict=False, spdx="MIT"):
    return {
        "ref": ref, "description": description, "domains": [domain], "categories": [category], "kinds": [kind],
        "official": official, "local": local, "conflict": conflict, "license": spdx,
    }


OCEAN = plugin("coastlab/ocean-notes@1.2.3", "Review sea-level observations.", "ocean", "research", "skill")
RIVER = plugin("hydrology-lab/river-notes@2.0.0", "Review river-gauge observations.", "hydrology", "research", "skill")
TIDES = plugin("oceanmodeling/ocean-tides@2.1.0", "Query tidal records.", "ocean", "fieldwork", "mcp", local=False)
REEF = plugin("reef-catalog@0.9.0", "Read the reef inventory.", "ocean", "inventory", "skill",
              official=False, spdx=None)
CONFLICT = plugin("coastlab/coastline-report@1.4.0", "Inspect coastal reports.", "ocean", "reports", "mcp",
                  conflict=True)
PLUGINS = [OCEAN, RIVER, TIDES, REEF, CONFLICT]
PINNED_COMMIT = "b" * 40
OCEAN_DETAIL = {
    **OCEAN,
    "description": "Compare quality flags and align timestamps for tide-gauge observations.",
    "components": [{"name": "station-ingest", "kind": "skill", "format": "agent-skills"}],
    "network": True, "external_knowledge": False,
    "source_kind": "official",
    "upstream": {
        "repository": "https://github.com/coastlab/ocean-notes",
        "commit": PINNED_COMMIT,
        "path": "skills/ocean-notes",
        "url": f"https://github.com/coastlab/ocean-notes/tree/{PINNED_COMMIT}/skills/ocean-notes",
    },
    "license_files": ["LICENSE", "NOTICE"],
    "usage": "Provide a station identifier and select the observation interval.",
}


@pytest.fixture
def library():
    with playwright.sync_playwright() as driver:
        try:
            browser = driver.chromium.launch()
        except playwright.Error as exc:
            pytest.skip(f"Chromium unavailable: {exc}")
        try:
            context = browser.new_context(locale="en-US", viewport={"width": 1440, "height": 900})
            context.add_init_script("localStorage.setItem('hg.language', 'en')")
            page = context.new_page()
            requests = []
            errors = []

            def open_library(*, defer_initial=False, defer_detail=False, plugins=PLUGINS, detail=OCEAN_DETAIL,
                             additional_details=None, query="", control_time=False):
                if control_time:
                    page.clock.install()
                details = {detail["ref"]: detail, **(additional_details or {})}

                def serve(route):
                    url = urlsplit(route.request.url)
                    if url.netloc != "console.test":
                        return route.abort()
                    if url.path == "/api/plugins":
                        assert route.request.method == "GET"
                        assert url.query in ("", "refresh=1", "status=1")
                        requests.append(route)
                        if not defer_initial and len(requests) == 1:
                            assert not url.query
                            return route.fulfill(json={"plugins": plugins, "refreshing": False})
                        return
                    if url.path == "/api/plugins/detail":
                        assert route.request.method == "GET"
                        params = parse_qs(url.query)
                        assert set(params) == {"ref"} and len(params["ref"]) == 1
                        selected = details[params["ref"][0]]
                        requests.append(route)
                        if not defer_detail:
                            return route.fulfill(json={"plugin": selected})
                        return
                    if url.path.startswith("/api/"):
                        return route.fulfill(json={})
                    asset = static_path(url.path, root=STATIC)
                    return route.fulfill(path=asset) if asset else route.fulfill(status=404)

                page.route("**/*", serve)
                with page.expect_request("**/api/plugins"):
                    page.goto(HOST + STANDALONE_LIBRARY + query)
                return page, requests

            page.on("pageerror", lambda error: errors.append(str(error)))
            yield open_library
            assert not errors, errors
        finally:
            browser.close()


def entry(page, item):
    return page.locator(f'#plugin-results li[data-plugin-ref="{item["ref"]}"]')


def status(page, name):
    return page.locator("#plugin-state-filter").get_by_role("button", name=re.compile(r"^" + re.escape(name)))


def test_plugin_library_filters_and_switches_desktop_views(library):
    page, requests = library()
    expect = playwright.expect
    region = page.locator("#plugin-results")
    entries = region.locator("li[data-plugin-ref]")
    search = page.locator("#plugin-search")
    result_count = page.get_by_role("region", name="Plugin filters").get_by_role("status")
    expect(page.locator("#plugin-state-filter")).to_have_accessible_name("Plugin availability")
    expect(entries).to_have_count(5)
    expect(result_count).to_be_visible()
    expect(result_count).to_have_text("Showing 5 / 5")
    ocean = entry(page, OCEAN)
    expect(ocean.get_by_role("button", name="View details for ocean-notes", exact=True)).to_have_text("ocean-notes")
    expect(ocean.locator("[data-plugin-publisher]")).to_have_text("coastlab")
    expect(ocean.get_by_text("coastlab · v1.2.3", exact=True)).to_be_visible()
    expect(ocean.get_by_text(OCEAN["description"], exact=True)).to_be_visible()
    expect(ocean.locator('[data-kind="skill"] svg')).to_be_visible()
    expect(entry(page, TIDES).locator('[data-kind="mcp"] svg')).to_be_visible()

    view = page.locator("#plugin-view")
    grid = view.get_by_role("button", name="Grid", exact=True)
    list_view = view.get_by_role("button", name="List", exact=True)
    expect(region).to_have_attribute("data-view", "grid")
    expect(grid).to_have_attribute("aria-pressed", "true")
    first, second = entries.nth(0).bounding_box(), entries.nth(1).bounding_box()
    assert first["y"] == pytest.approx(second["y"], abs=2)
    assert first["x"] < second["x"]
    list_view.click()
    expect(list_view).to_have_attribute("aria-pressed", "true")
    expect(region).to_have_attribute("data-view", "list")
    first, second = entries.nth(0).bounding_box(), entries.nth(1).bounding_box()
    assert first["x"] == pytest.approx(second["x"], abs=2)
    assert first["y"] + first["height"] <= second["y"]
    grid.click()

    states = [
        ("Available locally", "available-locally", [OCEAN, RIVER]),
        ("Available to download", "available", [TIDES]),
        ("Local import", "local", [REEF]),
        ("Version conflict", "conflict", [CONFLICT]),
    ]
    for name, state, expected in states:
        option = status(page, name)
        expect(option).to_contain_text(str(len(expected)))
        option.click()
        expect(option).to_have_attribute("aria-pressed", "true")
        expect(entries).to_have_count(len(expected))
        for item in expected:
            expect(entry(page, item).locator("[data-status]")).to_have_attribute("data-status", state)
    all_states = status(page, "All")
    expect(all_states).to_contain_text("5")
    all_states.click()

    search.fill("COASTLab sea-level")
    expect(entries).to_have_count(1)
    expect(result_count).to_have_text("Showing 1 / 5")
    expect(ocean).to_be_visible()
    page.get_by_role("button", name="Clear search", exact=True).click()
    expect(search).to_have_value("")
    expect(search).to_be_focused()
    expect(entries).to_have_count(5)

    tags = [("Type", "skill", "Skill", 3), ("Domain", "ocean", "ocean", 2), ("Category", "research", "research", 1)]
    for label, value, tag, count in tags:
        toggle = ocean.get_by_role("button", name=tag, exact=True)
        toggle.click()
        expect(toggle).to_have_attribute("aria-pressed", "true")
        expect(page.get_by_role("combobox", name=label, exact=True)).to_have_attribute("value", value)
        expect(entries).to_have_count(count)
        expect(result_count).to_have_text(f"Showing {count} / 5")
    page.get_by_role("button", name="Clear filters", exact=True).click()
    expect(entries).to_have_count(5)

    choose_option(page.get_by_role("combobox", name="Type", exact=True), "mcp")
    expect(entries).to_have_count(2)
    search.fill("no such plugin")
    expect(entries).to_have_count(0)
    expect(result_count).to_have_text("Showing 0 / 5")
    expect(page.get_by_text("No plugins match your filters.", exact=True)).to_be_visible()
    page.get_by_role("button", name="Reset filters", exact=True).click()
    expect(search).to_have_value("")
    expect(search).to_be_focused()
    expect(entries).to_have_count(5)
    assert len(requests) == 1


def test_plugin_drawer_browses_filtered_results_without_leaving_the_drawer(library):
    tides_detail = {**TIDES, "components": []}
    page, _ = library(plugins=PLUGINS[:3], additional_details={TIDES["ref"]: tides_detail}, query="&q=ocean&view=list")
    expect = playwright.expect
    opener = entry(page, OCEAN).get_by_role("button", name="View details for ocean-notes")
    opener.press("Enter")
    drawer = page.get_by_role("dialog")
    heading = drawer.locator("#plugin-detail-title")
    previous = drawer.get_by_role("button", name="Previous plugin")
    next_plugin = drawer.get_by_role("button", name="Next plugin")
    close = drawer.get_by_role("button", name="Close plugin details")

    expect(heading).to_have_text("ocean-notes")
    expect(close).to_be_focused()
    expect(previous).to_be_disabled()
    expect(next_plugin).to_be_enabled()
    page.keyboard.press("ArrowLeft")
    expect(heading).to_have_text("ocean-notes")

    next_plugin.click()
    expect(heading).to_have_text("ocean-tides")
    expect(next_plugin).to_be_disabled()
    expect(next_plugin).to_be_focused()
    expect(drawer.get_by_text(TIDES["ref"], exact=True)).to_be_visible()
    assert parse_qs(urlsplit(page.url).query) == {
        "library": ["standalone"], "q": ["ocean"], "view": ["list"], "ref": [TIDES["ref"]],
    }
    page.keyboard.press("ArrowRight")
    expect(heading).to_have_text("ocean-tides")

    # Leave an editor's arrow keys alone if one is present in the drawer.
    drawer.evaluate("""node => {
        const input = document.createElement('input');
        input.setAttribute('aria-label', 'Test editor');
        input.value = '123';
        node.querySelector('.drawer__body').prepend(input);
        input.setSelectionRange(2, 2);
        input.focus();
    }""")
    page.keyboard.press("ArrowLeft")
    expect(heading).to_have_text("ocean-tides")
    assert drawer.get_by_role("textbox", name="Test editor").evaluate("node => node.selectionStart") == 1

    drawer.get_by_role("button", name="Copy plugin reference").focus()
    page.keyboard.press("ArrowLeft")
    expect(heading).to_have_text("ocean-notes")
    expect(heading).to_be_focused()
    page.keyboard.press("ArrowRight")
    expect(heading).to_have_text("ocean-tides")
    page.go_back()
    expect(drawer).to_be_hidden()
    expect(opener).to_be_focused()
    assert parse_qs(urlsplit(page.url).query) == {"library": ["standalone"], "q": ["ocean"], "view": ["list"]}
    page.go_forward()
    expect(heading).to_have_text("ocean-tides")
    page.keyboard.press("Escape")
    expect(drawer).to_be_hidden()
    expect(opener).to_be_focused()
    expect(page.locator("#plugin-results")).to_have_attribute("data-view", "list")


def test_plugin_drawer_deep_link_can_open_an_excluded_plugin(library):
    page, _ = library(query="&q=river&ref=coastlab%2Focean-notes%401.2.3")
    expect = playwright.expect
    drawer = page.get_by_role("dialog", name="ocean-notes")
    expect(drawer).to_be_visible()
    expect(drawer.get_by_role("button", name="Previous plugin")).to_be_disabled()
    expect(drawer.get_by_role("button", name="Next plugin")).to_be_disabled()
    page.keyboard.press("ArrowRight")
    expect(drawer).to_be_visible()
    page.keyboard.press("Escape")
    expect(drawer).to_be_hidden()
    expect(entry(page, RIVER)).to_be_visible()
    assert parse_qs(urlsplit(page.url).query) == {"library": ["standalone"], "q": ["river"]}


def test_plugin_library_copies_versioned_reference_and_restores_drawer_focus(library):
    page, _ = library()
    expect = playwright.expect
    ocean = entry(page, OCEAN)
    opener = ocean.get_by_role("button", name="View details for ocean-notes", exact=True)
    opener.press("Enter")
    drawer = page.get_by_role("dialog", name="ocean-notes", exact=True)
    close = drawer.get_by_role("button", name="Close plugin details", exact=True)
    expect(drawer).to_be_visible()
    expect(close).to_be_focused()
    expect(drawer.get_by_text(OCEAN_DETAIL["description"], exact=True)).to_be_visible()
    expect(drawer.get_by_text(OCEAN["ref"], exact=True)).to_be_visible()
    copy = drawer.get_by_role("button", name="Copy plugin reference", exact=True)
    copy.click()
    expect(copy).to_have_attribute("data-copied", "true")

    page.keyboard.press("Escape")
    expect(drawer).to_be_hidden()
    expect(opener).to_be_focused()
    expect(page.get_by_text("Copied to clipboard", exact=True)).to_be_visible()
    search = page.locator("#plugin-search")
    search.press("Control+v")
    expect(search).to_have_value(OCEAN["ref"])
    opener.press("Space")
    expect(drawer).to_be_visible()
    close.click()
    expect(drawer).to_be_hidden()
    expect(opener).to_be_focused()

    opener.press("Enter")
    drawer.get_by_role("button", name="ocean", exact=True).click()
    expect(drawer).to_be_hidden()
    expect(page.get_by_role("combobox", name="Domain", exact=True)).to_have_attribute("value", "ocean")
    assert parse_qs(urlsplit(page.url).query).get("domain") == ["ocean"]


def test_plugin_name_tooltip_only_follows_hover_over_a_truncated_title(library):
    long_name = "ocean-observation-quality-control-and-tide-gauge-comparison"
    long_plugin = {**OCEAN, "ref": f"coastlab/{long_name}@1.2.3"}
    page, _ = library(plugins=[OCEAN, long_plugin, *PLUGINS[2:]], detail={**OCEAN_DETAIL, **long_plugin}, control_time=True)
    page.emulate_media(reduced_motion="reduce")
    expect = playwright.expect
    short_title = entry(page, OCEAN).locator(".plugin-entry__name")
    card = entry(page, long_plugin)
    title = card.locator(".plugin-entry__name")
    opener = card.get_by_role("button", name=f"View details for {long_name}", exact=True)
    tooltip = page.get_by_role("tooltip").filter(has_text=long_name)

    expect(title).to_be_visible()
    assert not short_title.evaluate("title => title.scrollWidth > title.clientWidth")
    assert title.evaluate("title => title.scrollWidth > title.clientWidth")
    card.evaluate("card => { card.style.overflow = 'hidden' }")

    page.keyboard.press("Tab")
    opener.focus()
    expect(tooltip).to_be_visible()
    page.keyboard.press("Escape")
    expect(tooltip).to_be_hidden()
    page.keyboard.press("Tab")
    expect(tooltip).to_be_hidden()

    short_title.hover()
    page.clock.run_for(300)
    expect(tooltip).to_be_hidden()

    # The heading button covers the card; use a real pointer on the description
    # to verify both its hover behavior and its click behavior.
    body = card.locator(".plugin-entry__description").bounding_box()
    center = (body["x"] + body["width"] / 2, body["y"] + body["height"] / 2)
    page.mouse.move(*center)
    page.clock.run_for(300)
    expect(tooltip).to_be_hidden()

    title.hover()
    expect(tooltip).to_be_visible()
    expect(tooltip).to_have_text(long_name)
    assert tooltip.evaluate("popup => popup.parentElement === document.body")
    label_box = title.bounding_box()
    tooltip_box = tooltip.bounding_box()
    assert tooltip_box["y"] < card.bounding_box()["y"]
    label_center = label_box["x"] + label_box["width"] / 2
    assert tooltip_box["x"] <= label_center <= tooltip_box["x"] + tooltip_box["width"]
    assert 0 <= label_box["y"] - (tooltip_box["y"] + tooltip_box["height"]) <= 16

    title.click()
    drawer = page.get_by_role("dialog", name=long_name, exact=True)
    expect(drawer).to_be_visible()
    expect(tooltip).to_be_hidden()
    page.keyboard.press("Escape")
    expect(drawer).to_be_hidden()
    expect(opener).to_be_focused()
    page.clock.run_for(300)
    expect(tooltip).to_be_hidden()

    page.mouse.move(*center)
    expect(tooltip).to_be_hidden()
    title.hover()
    expect(tooltip).to_be_visible()
    page.mouse.click(*center)
    expect(drawer).to_be_visible()
    expect(tooltip).to_be_hidden()


def test_plugin_drawer_loads_detailed_metadata_and_retries_in_place(library):
    page, requests = library(defer_detail=True)
    expect = playwright.expect
    ocean = entry(page, OCEAN)
    opener = ocean.get_by_role("button", name="View details for ocean-notes", exact=True)
    expect(opener).to_be_visible()
    assert len(requests) == 1

    def detail_request(request):
        url = urlsplit(request.url)
        return url.path == "/api/plugins/detail" and parse_qs(url.query) == {"ref": [OCEAN["ref"]]}

    with page.expect_request(detail_request):
        opener.press("Enter")
    drawer = page.get_by_role("dialog", name="ocean-notes", exact=True)
    loading = drawer.locator("#plugin-detail-loading")
    error = drawer.locator("#plugin-detail-error")
    expect(loading).to_have_text("Loading plugin details…")
    expect(drawer.get_by_text(OCEAN["description"], exact=True)).to_be_visible()
    expect(drawer.get_by_text(OCEAN["ref"], exact=True)).to_be_visible()
    expect(drawer.get_by_role("heading", name="Runtime requirements", exact=True)).to_have_count(0)

    requests[1].fulfill(status=503, json={"error": "plugin-library-unavailable"})
    expect(error).to_contain_text("Could not load plugin details.")
    expect(drawer.get_by_text(OCEAN["description"], exact=True)).to_be_visible()
    with page.expect_request(detail_request):
        drawer.get_by_role("button", name="Retry", exact=True).click()
    expect(loading).to_be_visible()
    expect(error).to_be_hidden()
    requests[2].fulfill(json={"plugin": OCEAN_DETAIL})

    expect(loading).to_be_hidden()
    for heading in ("What it does", "Usage", "Components", "Runtime requirements", "Source and license"):
        expect(drawer.get_by_role("heading", name=heading, exact=True)).to_be_visible()
    expect(drawer.get_by_text(OCEAN_DETAIL["description"], exact=True)).to_be_visible()
    expect(drawer.get_by_text(OCEAN_DETAIL["usage"], exact=True)).to_be_visible()
    expect(drawer.get_by_text("station-ingest", exact=True)).to_be_visible()
    expect(drawer.get_by_text("agent-skills", exact=True)).to_be_visible()
    for label, value in (("Internet access", "Required"), ("External knowledge", "No requirement declared"),
                         ("Source type", "Official catalog"), ("License", "MIT")):
        fact = drawer.get_by_text(label, exact=True).locator("..")
        expect(fact.locator("dd")).to_have_text(value)
    expect(drawer.get_by_text("License files", exact=True)).to_be_visible()
    expect(drawer.get_by_text("LICENSE", exact=True)).to_be_visible()
    expect(drawer.get_by_text("NOTICE", exact=True)).to_be_visible()
    expect(drawer.get_by_role("link", name="github.com/coastlab/ocean-notes", exact=True)).to_have_attribute(
        "href", OCEAN_DETAIL["upstream"]["repository"]
    )
    expect(drawer.get_by_role("link", name="Source at this revision", exact=True)).to_have_attribute(
        "href", OCEAN_DETAIL["upstream"]["url"]
    )
    assert len(requests) == 3


def test_plugin_library_loads_cold_and_keeps_results_through_retry(library):
    page, requests = library(defer_initial=True)
    expect = playwright.expect
    entries = page.locator("#plugin-results li[data-plugin-ref]")
    refresh = page.get_by_role("button", name="Refresh plugin library", exact=True)
    skeleton = page.locator('[role="status"][data-kind="cards"]')
    expect(skeleton).to_be_visible()
    expect(skeleton).to_have_text("Loading plugins…")
    expect(skeleton.locator(".feedback-skeleton-card")).to_have_count(6)
    expect(entries).to_have_count(0)
    requests[0].fulfill(json={"plugins": PLUGINS, "refreshing": False})
    expect(skeleton).to_be_hidden()
    expect(entries).to_have_count(5)
    expect(status(page, "Version conflict")).to_be_visible()

    with page.expect_request(HOST + "/api/plugins?refresh=1"):
        refresh.click()
    expect(refresh).to_be_disabled()
    expect(page.locator("#plugin-results").locator("..")).to_have_attribute("aria-busy", "true")
    expect(entries).to_have_count(5)
    expect(skeleton).to_be_hidden()
    requests[1].fulfill(status=503, json={"error": "plugin-library-unavailable"})
    expect(page.get_by_role("alert").filter(has_text="Could not load plugins.")).to_be_visible()
    expect(entries).to_have_count(5)
    retry = page.get_by_role("button", name="Retry", exact=True)
    with page.expect_request(HOST + "/api/plugins?refresh=1"):
        retry.click()
    expect(entries).to_have_count(5)
    requests[2].fulfill(json={"plugins": PLUGINS[:-1], "refreshing": False})
    expect(entries).to_have_count(4)
    expect(status(page, "Version conflict")).to_have_count(0)
    expect(page.get_by_role("alert").filter(has_text="Could not load plugins.")).to_be_hidden()


def test_plugin_library_displays_existing_catalog_during_background_refresh(library):
    page, requests = library(defer_initial=True)
    expect = playwright.expect
    skeleton = page.locator('[role="status"][data-kind="cards"]')
    refresh = page.get_by_role("button", name="Refresh plugin library", exact=True)
    entries = page.locator("#plugin-results li[data-plugin-ref]")
    expect(skeleton).to_be_visible()
    with page.expect_request(HOST + "/api/plugins?status=1"):
        requests[0].fulfill(json={"plugins": PLUGINS, "refreshing": True})
        expect(entries).to_have_count(5)
        expect(skeleton).to_be_hidden()

    search = page.locator("#plugin-search")
    search.fill("sea-level")
    expect(entries).to_have_count(1)
    old_description = entry(page, OCEAN).get_by_text(OCEAN["description"], exact=True)
    expect(old_description).to_be_visible()
    expect(refresh).to_be_disabled()
    with page.expect_request(HOST + "/api/plugins?status=1"):
        requests[1].fulfill(json={"refreshing": True})
    expect(old_description).to_be_visible()
    expect(skeleton).to_be_hidden()
    with page.expect_request(HOST + "/api/plugins"):
        requests[2].fulfill(json={"refreshing": False})
    expect(old_description).to_be_visible()
    expect(refresh).to_be_disabled()

    updated = {**OCEAN, "description": "Review the updated sea-level observations."}
    requests[3].fulfill(json={"plugins": [updated, RIVER, TIDES, REEF], "refreshing": False})
    expect(entry(page, updated).get_by_text(updated["description"], exact=True)).to_be_visible()
    expect(old_description).to_have_count(0)
    expect(search).to_have_value("sea-level")
    expect(entries).to_have_count(1)
    expect(refresh).to_be_enabled()
    assert [urlsplit(route.request.url).query for route in requests] == ["", "status=1", "status=1", ""]
