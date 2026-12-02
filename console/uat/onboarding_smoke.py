#!/usr/bin/env python3
"""Exercise a private local Console using only the demo fixture and mock backend.

Creates uniquely named candidate/method/run records; it does not delete evidence.
The server must use a private external state root, runs root, and budget directory.
"""
from __future__ import annotations

import argparse
import json
import secrets
import time
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

if __name__ == "__main__" and not __package__:
    from dropdowns import choose_option
else:
    from console.uat.dropdowns import choose_option


MANIFEST = json.dumps({'name': 'uat', 'version': '0.1', 'path': '.',
                       'entrypoint': 'agent.py', 'backend': 'cli', 'install': None})
AGENT = '''#!/usr/bin/env python3
import argparse, json
from pathlib import Path
p = argparse.ArgumentParser(); p.add_argument('--task'); p.add_argument('--workdir'); a = p.parse_args()
Path(a.workdir, 'answer.txt').write_text('alpha')
Path(a.workdir, 'trace.jsonl').write_text(json.dumps({'usage': {'calls': 0, 'input_tokens': 0, 'output_tokens': 0}}) + '\\n')
'''


def edit_and_save(page, path, source, candidate):
    page.locator(f'#files [data-path="{path}"]').click()
    page.wait_for_function("path => document.querySelector('#editing')?.textContent.trim() === path", arg=path)
    page.locator('#editor[contenteditable=true]').fill(source)
    page.click('#save')
    dialog = page.locator('dialog[aria-labelledby="candidate-dialog-title"]')
    dialog.locator('#name').fill(candidate)
    dialog.locator('button[type="submit"]').click()
    page.wait_for_function(
        "name => document.querySelector('#source-current')?.textContent.trim() === name",
        arg=candidate,
        timeout=30000,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', required=True, help='temporary local Console URL, e.g. http://127.0.0.1:46991')
    args = parser.parse_args()
    base = args.url.rstrip('/')
    parsed = urlsplit(base)
    if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port or parsed.path:
        parser.error('use an explicit http://127.0.0.1:PORT URL')
    suffix = secrets.token_hex(4)
    initial, candidate, method = 'uat-manifest-' + suffix, 'uat-agent-' + suffix, 'uat_method_' + suffix
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 1450, 'height': 1000})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(base + '/harness.html?candidate=base', wait_until='networkidle')
        page.locator('.harness-source-picker summary').click()
        page.locator('[data-source="base:loop"]').click()
        edit_and_save(page, 'harness.json', MANIFEST, initial)
        edit_and_save(page, 'agent.py', AGENT, candidate)
        page.click('#candidate-launch-link'); page.wait_for_selector('#f-harness')
        assert page.locator('#f-harness').get_attribute('value') == 'candidate:' + candidate
        choose_option(page.locator('#f-dataset'), 'demo')
        choose_option(page.locator('#f-task-backend'), 'mock')
        page.fill('#f-jobs', '1')
        page.locator('details:has(#load-method-template) > summary').click()
        page.click('#load-method-template')
        page.wait_for_function(
            "document.querySelector('#custom-method-source .cm-content')?.textContent.includes('def propose')",
        )
        page.fill('#custom-method-name', method); page.click('#create-method')
        page.wait_for_function("name => document.querySelector('#f-method').value === 'custom:' + name", arg=method, timeout=30000)
        choose_option(page.locator('#f-improver'), 'none')  # the authored method template is self-contained
        page.fill('#f-rounds', '1')
        page.wait_for_function("!document.querySelector('#go').disabled", timeout=45000)
        assert page.locator('#f-task-backend').get_attribute('value') == 'mock'
        assert page.locator('#f-dataset').get_attribute('value') == 'demo'
        assert page.locator('#f-improver').get_attribute('value') == 'none'
        page.click('#go')
        page.click('#launch-confirm')
        run_link = page.locator('#open-launched-run')
        run_link.wait_for(timeout=15000)
        run_id = unquote(run_link.get_attribute('href').rsplit('/', 1)[-1])
        for _ in range(120):
            response = page.request.get(base + '/api/runs/' + run_id)
            data = response.json() if response.ok else {}
            row = data.get('row', {})
            if row.get('launch_exit_code') is not None:
                break
            time.sleep(1)
        else:
            raise AssertionError('driver exit receipt not produced within 120 seconds')
        if row['launch_exit_code'] != 0:
            log = page.request.get(base + '/api/runs/' + run_id + '/launch-log').json()
            raise AssertionError('mock run failed: ' + log.get('text', '')[-3000:])
        assert row['status'] == 'done' and len(data['rounds']) >= 1
        assert all(point.get('n_harness_failed') == 0 for point in data['rounds'])
        page.goto(base + '/#/runs/' + run_id, wait_until='networkidle')
        page.wait_for_selector('#show-launch-log'); page.click('#show-launch-log')
        page.locator('#launch-log pre').wait_for()
        assert not errors, errors
        print(json.dumps({'run_id': run_id, 'candidate': candidate, 'method': method,
                          'rounds': len(data['rounds']), 'exit_code': row['launch_exit_code']}))
        browser.close()


if __name__ == '__main__':
    main()
