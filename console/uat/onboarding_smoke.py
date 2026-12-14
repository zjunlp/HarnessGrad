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


def completed_improvement(page, base):
    run_link = page.locator('#open-launched-run')
    run_link.wait_for(timeout=15000)
    run_id = unquote(run_link.get_attribute('href').rsplit('/', 1)[-1])
    for _ in range(120):
        response = page.request.get(base + '/api/runs/' + run_id)
        data = response.json() if response.ok else {}
        row = data.get('row', {})
        # The exit receipt can arrive before the worker leaves the live process list.
        if row.get('launch_exit_code') is not None and row.get('status') != 'running':
            break
        time.sleep(1)
    else:
        raise AssertionError('no final run status and exit receipt within 120 seconds')
    if row['launch_exit_code'] != 0:
        log = page.request.get(base + '/api/runs/' + run_id + '/launch-log').json()
        raise AssertionError('mock run failed: ' + log.get('text', '')[-3000:])
    assert row['status'] == 'done' and len(data['rounds']) == 2
    assert all(point.get('n_harness_failed') == 0 for point in data['rounds'])
    return run_id, data['rounds']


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
        template = page.request.get(base + '/api/custom-methods/template')
        assert template.ok and template.json().get('source')
        registered = page.request.post(base + '/api/custom-methods', data={'name': method, 'source': template.json()['source']})
        assert registered.status == 201, registered.text()
        page.goto(base + '/harness.html?candidate=base', wait_until='networkidle')
        page.locator('#source-picker-button').click()
        page.locator('[data-source="base:loop"]').click()
        edit_and_save(page, 'harness.json', MANIFEST, initial)
        edit_and_save(page, 'agent.py', AGENT, candidate)
        page.click('#candidate-launch-link'); page.wait_for_selector('#selected-import')
        assert page.locator('#fill-demo').count() == 0
        assert page.locator('input[name="harness-source"][value="import"]').is_checked()
        assert page.locator('#selected-import strong').inner_text() == candidate
        assert not page.locator('#f-harness').count()
        assert page.locator('#f-jobs').input_value() == '1'
        assert page.locator('#f-task-backend').get_attribute('value') == 'mock'
        assert page.locator('#f-dataset').get_attribute('value') == 'demo'
        archive = page.request.get(base + '/api/harness/archive?candidate=' + candidate)
        assert archive.ok
        with page.expect_file_chooser() as chooser:
            page.click('#reimport')
        chooser.value.set_files({'name': 'invalid.zip', 'mimeType': 'application/zip', 'buffer': b'invalid'})
        page.locator('#submit-file-error').wait_for()
        requirements = page.locator('aside[aria-labelledby="submit-boundary-title"]').inner_text()
        assert all(text in requirements for text in ('200 MiB', 'harness.json', 'entrypoint --task task.json --workdir dir'))
        assert page.locator('#go').is_disabled()
        with page.expect_response(lambda response: response.url.endswith('/api/harness/import')) as admission:
            page.locator('#archive').set_input_files({'name': 'harness.tar.gz', 'mimeType': 'application/gzip',
                                                       'buffer': archive.body()})
        assert admission.value.status == 201, admission.value.text()
        candidate = admission.value.json()['candidate']
        page.wait_for_url('**/launch.html?candidate=' + candidate)
        assert page.locator('#selected-import strong').inner_text() == candidate
        assert not page.locator('#f-harness').count()
        assert page.locator('#f-dataset').get_attribute('value') == 'demo'
        page.fill('#f-jobs', '1')
        assert page.locator('#f-method').count() == 0
        assert not page.locator('#f-experiment-name').count()
        page.click('#go')
        page.click('#launch-confirm')
        page.locator('#improve-baseline').wait_for(timeout=120000)
        baseline_id = page.locator('#open-launched-run').get_attribute('href').rsplit('/', 1)[-1]
        baseline = page.request.get(base + '/api/runs/' + baseline_id + '/baseline').json()
        assert baseline['status'] == 'ready' and len(baseline['tasks']) == 4
        measured = baseline['config']
        assert measured['harness'] == 'candidate:' + candidate
        assert (measured['dataset'], measured['sampling'], measured['task_backend'], measured['jobs'], measured['trials']) == (
            'demo', 'all', 'mock', 1, 1)
        assert baseline['score'] == 0.25 and set(baseline['tasks'].values()) == {0, 1}
        page.locator('#open-launched-run').click()
        page.locator('#run-rail h3').filter(has_text=f'demo · {candidate} · {baseline_id[-6:]}').wait_for()
        page.locator('a[href="/launch.html?baseline=' + baseline_id + '"]').click()
        page.wait_for_url('**/launch.html?baseline=' + baseline_id)
        page.reload()
        page.locator('#improve-baseline').wait_for()
        assert page.locator('#f-trials').count() == 0
        page.fill('#f-jobs', '2')
        assert not page.locator('#improve-baseline').count()
        page.fill('#f-jobs', '1')
        page.locator('#improve-baseline').click()
        assert page.locator('#create-method, #custom-method-source').count() == 0
        choose_option(page.locator('#f-method'), 'custom:' + method)
        choose_option(page.locator('#f-improver'), 'none')  # the authored method template is self-contained
        assert not page.locator('#f-experiment-name').count()
        page.fill('#f-rounds', '1')
        page.wait_for_function("!document.querySelector('#go').disabled", timeout=45000)
        assert page.locator('#f-task-backend').get_attribute('value') == 'mock'
        assert page.locator('#f-dataset').get_attribute('value') == 'demo'
        assert page.locator('#f-improver').get_attribute('value') == 'none'
        suffix = '（自定义）' if page.locator('html').get_attribute('lang').startswith('zh') else ' (custom)'
        assert page.locator('#scope').get_by_text(method + suffix, exact=True).is_visible()
        page.click('#go')
        page.click('#launch-confirm')
        run_id, rounds = completed_improvement(page, base)
        assert rounds[0]['score'] == baseline['score']
        page.goto(base + '/#/runs/' + run_id, wait_until='networkidle')
        run_name = f'demo · {candidate} · {run_id[-6:]}'
        page.fill('#f-q', run_name)
        page.locator('.run-select').filter(has_text=run_name).wait_for()
        page.locator('#run-rail h3').filter(has_text=run_name).wait_for()
        page.wait_for_selector('#show-launch-log'); page.click('#show-launch-log')
        page.locator('#launch-log pre').wait_for()
        page.goto(base + '/launch.html')
        assert page.locator('input[value="evaluate"]').is_checked()
        page.locator('input[value="improve"]').check()
        assert not page.locator('#baseline-title').count() and page.locator('#go').is_disabled()
        choose_option(page.locator('#f-dataset'), 'demo')
        page.locator('input[name="harness-source"][value="library"]').check()
        page.click('#f-harness')
        page.locator('#launch-versions input').fill(candidate)
        page.locator(f'#launch-versions [data-source="candidate:{candidate}"]').click()
        assert page.locator('#f-harness').get_attribute('value') == 'candidate:' + candidate
        choose_option(page.locator('#f-task-backend'), 'mock')
        choose_option(page.locator('#f-method'), 'noop')
        choose_option(page.locator('#f-improver'), 'none')
        page.fill('#f-rounds', '1')
        page.fill('#f-jobs', '1')
        page.locator('input[value="evaluate"]').check()
        page.click('#go')
        assert page.locator('#launch-confirm-summary').get_by_text('Improvement rounds', exact=True).count() == 0
        page.click('#launch-cancel')
        page.locator('input[value="improve"]').check()
        assert page.locator('#f-method').get_attribute('value') == 'noop'
        page.click('#go')
        assert page.locator('#launch-confirm-summary').get_by_text('No-op', exact=True).is_visible()
        with page.expect_request(lambda r: r.method == 'POST' and urlsplit(r.url).path == '/api/runs') as launch:
            page.click('#launch-confirm')
        payload = launch.value.post_data_json
        assert payload['record_baseline'] is False and not payload.get('baseline_run')
        assert payload['harness'] == 'candidate:' + candidate
        assert 'experiment_name' not in payload
        assert payload['method'] == 'noop' and payload['rounds'] == 1 and payload['trials'] == 1
        direct_id, direct_rounds = completed_improvement(page, base)
        assert [r['score'] for r in direct_rounds] == [0.25, 0.25]
        assert not errors, errors
        print(json.dumps({'reuse_run': run_id, 'direct_run': direct_id, 'baseline': baseline_id,
                          'reused_round_0': rounds[0]['score'], 'direct_scores': [r['score'] for r in direct_rounds]}))
        browser.close()


if __name__ == '__main__':
    main()
