"""Drive demo + mock on a fresh, isolated local Console. Creates a method, a library and six runs."""
import argparse
import secrets
import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

if __name__ == "__main__" and not __package__:
    from dropdowns import choose_option
else:
    from console.uat.dropdowns import choose_option


EDIT = '''    path = candidate / 'agent.py'
    original = path.read_text(encoding='utf-8')
    changed = original.replace('"HG_AGENT_OUTPUT_LIMIT", "4000"', '"HG_AGENT_OUTPUT_LIMIT", "2000"')
    if changed == original:
        return False
    path.write_text(changed, encoding='utf-8')
    return True'''


def launch(page, base, version=None, method=None):
    if version:
        page.goto(f"{base}/#/version?library={version['library']}&node={version['version']}")
        page.get_by_role("link", name="评测此版本").click()
    else:
        page.goto(base + "/launch.html")
    reference = "library:{library}:{version}".format(**version) if version else "loop"
    expect(page.locator("#f-harness")).to_have_attribute("value", reference)
    expect(page.locator("#f-dataset")).to_have_attribute("value", "demo")
    expect(page.locator("#f-task-backend")).to_have_attribute("value", "mock")
    if method:
        page.locator('input[value="improve"]').check()
        choose_option(page.locator("#f-method"), method)
        choose_option(page.locator("#f-improver"), "none")
        page.fill("#f-rounds", "1")
    else:
        expect(page.locator('input[value="evaluate"]')).to_be_checked()
    page.fill("#f-jobs", "1")
    page.click("#go")
    page.click("#launch-confirm")
    link = page.locator("#open-launched-run")
    link.wait_for(timeout=15000)
    run = link.get_attribute("href").rsplit("/", 1)[-1]
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        response = page.request.get(base + "/api/runs/" + run)
        row = response.json().get("row", {}) if response.ok else {}
        if row.get("launch_exit_code") is not None:
            break
        page.wait_for_timeout(350)
    else:
        raise AssertionError("Launch timed out: " + run)
    result = row.get("versioning") or {}
    print(method or "evaluate", run, row.get("launch_exit_code"), result, flush=True)
    assert row["launch_exit_code"] == 0 and result.get("status") == "saved"
    return result


def exercise(page, base):
    def versions():
        catalogue = page.request.get(base + "/api/harness/libraries").json()["libraries"]
        lib = next(item for item in catalogue if item["id"] == root["library"])
        return {node["id"]: node for node in lib["versions"]}

    root = launch(page, base)
    assert len(versions()) == 1
    assert launch(page, base, root, "noop") == root
    assert len(versions()) == 1
    first = launch(page, base, root, "raise_step_cap")
    assert versions()[first["version"]]["parent"] == root["version"]
    assert launch(page, base, first) == first and len(versions()) == 2
    method = "demo_compact_" + secrets.token_hex(3)
    source = page.request.get(base + "/api/custom-methods/template").json()["source"]
    assert source.count("    return False") == 1
    created = page.request.post(base + "/api/custom-methods", data={
        "name": method, "source": source.replace("    return False", EDIT)})
    assert created.status == 201
    child = launch(page, base, first, "custom:" + method)
    other = launch(page, base, root, "custom:" + method)
    nodes = versions()
    assert len(nodes) == 4
    assert nodes[child["version"]]["parent"] == first["version"]
    assert nodes[other["version"]]["parent"] == root["version"]
    for node in nodes.values():
        print(node["label"], [(m["round"], m["score"]) for m in node["measurements"]], flush=True)
        assert all(m["score"] is not None and m["tasks"] == 4 for m in node["measurements"])
    url = f"{base}/#/version?library={root['library']}&node={first['version']}"
    page.goto(url)
    tree = page.get_by_role("region", name="版本树")
    # Built-ins translate with the UI. A custom method keeps its author-supplied name.
    sibling = f"v1.1-b {method}"
    for caption in ("v1.0 loop 初始版本", "v1.1 提高步数上限", f"v1.2 {method}", sibling):
        expect(tree.get_by_role("link", name=caption, exact=True)).to_be_visible()
    expect(page.locator("#library-version-title")).to_have_text("v1.1 提高步数上限")
    page.click("#shell-toggle-language")
    expect(page).to_have_title("HarnessGrad · Version")
    expect(page.locator("#library-version-title")).to_have_text("v1.1 Raise step cap")
    expect(page.get_by_role("link", name=f"v1.2 {method}", exact=True)).to_be_visible()
    page.click("#shell-toggle-language")
    expect(page).to_have_title("HarnessGrad · 版本")
    expect(page.locator("#library-compare")).to_contain_text("v1.0 loop")
    expect(page.locator(".obs-diff-code .add").filter(has_text="HG_AGENT_MAX_STEPS")).to_contain_text('"50"')
    choose_option(page.locator("#library-compare"), other["version"])
    expect(page.locator(".obs-diff-code .del").filter(has_text="HG_AGENT_OUTPUT_LIMIT")).to_contain_text('"2000"')
    page.get_by_role("button", name="源码文件", exact=True).click()
    expect(page.locator(".obs-code")).to_contain_text("entrypoint")
    page.get_by_role("button", name="agent.py", exact=True).click()
    expect(page.locator(".obs-code")).to_contain_text("HG_AGENT_OUTPUT_LIMIT")
    # Compare must preserve both the chosen sibling and a partially scrolled workspace.
    main = page.locator("#console-main")
    position = main.evaluate("el => { el.scrollTop = 64; return [el.scrollTop, el.clientWidth] }")
    assert position[0] > 0
    page.get_by_role("button", name="版本对比", exact=True).click()
    expect(page.locator("#library-compare")).to_contain_text(sibling)
    assert main.evaluate("el => [el.scrollTop, el.clientWidth]") == position
    page.get_by_role("button", name="评测记录", exact=True).click()
    expect(page.locator("#library-measurements tbody tr")).to_have_count(3)
    page.get_by_role("button", name="原始轮次", exact=True).click()
    expect(page.get_by_text("事实卡", exact=True)).to_be_visible()
    expect(page.get_by_text("查看轨迹", exact=True)).to_be_visible()
    page.get_by_role("button", name="版本对比", exact=True).click()
    expect(page.locator("#library-compare")).to_contain_text(sibling)
    expect(page.locator(".obs-diff-code .del").filter(has_text="HG_AGENT_OUTPUT_LIMIT")).to_contain_text('"2000"')
    tree.get_by_role("link", name=sibling, exact=True).click()
    expect(page.locator("#library-version-title")).to_have_text(sibling)
    page.get_by_role("link", name="评测此版本").click()
    expect(page.locator("#scope")).to_contain_text(sibling)
    page.click("#shell-toggle-language")
    expect(page.locator("#scope")).to_contain_text(sibling)
    print(url, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    args = parser.parse_args()
    base = args.url.rstrip("/")
    url = urlsplit(base)
    if url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port or url.path:
        parser.error("use an explicit local http://127.0.0.1:PORT URL")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(locale="zh-CN", viewport={"width": 1440, "height": 960})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        exercise(page, base)
        assert not errors, errors
        browser.close()


if __name__ == "__main__":
    main()
