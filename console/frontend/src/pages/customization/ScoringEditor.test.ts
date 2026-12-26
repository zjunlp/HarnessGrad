import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import { initialInput, type Draft } from './customizationInput.ts';
import { scoringTemplates } from './scoringInput.ts';
import { browserExample } from './taskService.fixture.ts';
import type { TaskEnvironmentInfo } from '../../../../../customization/contract';

const config = {
  plugins: [{
    name: 'scoring-editor-ssr',
    enforce: 'pre' as const,
    resolveId(id: string) {
      if (id.endsWith('.css')) return '\0test-css';
    },
    load(id: string) {
      if (id === '\0test-css') return 'export {};';
      if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
      if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
    },
  }],
};
const { module: { CaseFields } } = await runnerImport<typeof import('./CustomizationFields')>(
  fileURLToPath(new URL('./CustomizationFields.tsx', import.meta.url)), config);
const { module: { regrade, checkRegrade } } = await runnerImport<typeof import('./RegradeCase')>(
  fileURLToPath(new URL('./RegradeCase.tsx', import.meta.url)), config);

function fields(draft: Draft, validationIndex?: number, environments?: TaskEnvironmentInfo[]) {
  return renderToStaticMarkup(createElement(CaseFields, {
    draft, validationIndex, environments, update() {}, busy: false, onReading() {},
  }));
}

test('file reply controls never render implementation fragments', () => {
  const draft = initialInput({});
  const files = { inputs: [], outputs: [] };
  draft.files = files;
  draft.checks = [{ key: 0, prompt: 'Read it', expected: '', exact: false, scoring: '', reuseScoring: false, files }];
  for (const html of [fields(draft), fields(draft, 0)]) {
    assert.match(html, /Written reply/);
    assert.doesNotMatch(html, />\s*(?:return|;)\s*</);
  }
});

test('advanced plans are collapsed by default with an editable JSON template and a file picker', () => {
  const html = fields(initialInput({}));
  assert.match(html, /Custom scoring/);
  assert.doesNotMatch(html, /<details[^>]*\bopen=/);
  assert.match(html, /Import JSON/);
  const link = html.match(/data:application\/json;charset=utf-8,([^"]+)/)?.[1];
  assert.ok(link);
  assert.deepEqual(JSON.parse(decodeURIComponent(link)), scoringTemplates.text);
});

test('a case chooses one configured environment and shows its components without an empty file editor', () => {
  const draft = initialInput({});
  const environments = [{
    id: 'repo', title: 'Code review', description: 'Check <source> files',
    components: [{ id: 'tree', type: 'repository' }, { id: 'check', type: 'verifier' }],
  }];
  assert.doesNotMatch(fields(draft), /customization-trial-environment/);
  draft.checks.push({
    key: 0, prompt: 'Private trial', expected: '', exact: false, scoring: '', reuseScoring: false,
    files: { environment: 'repo', inputs: [], outputs: [] },
  });
  const trial = fields(draft, undefined, environments);
  assert.match(trial, /customization-trial-environment/);
  assert.doesNotMatch(trial, /Check &lt;source&gt;|verifier/);
  const html = fields(draft, 0, environments);
  assert.match(html, /customization-validation-prompt-environment[^]*?value="repo" selected/);
  assert.match(html, /Check &lt;source&gt; files[^]*?tree[^]*?repository[^]*?check[^]*?verifier/);
  assert.doesNotMatch(html, /data-files="inputs"|id="customization-validation-expected"[^>]*required/);
  assert.match(fields(draft, 0, []), /value="repo"[^]*?no longer available/);
});

test('the service editor starts collapsed and scopes named operation fields to their own case', () => {
  const draft = initialInput({});
  draft.checks.push({
    key: 0, prompt: 'Private trial', expected: '', exact: false, scoring: '', reuseScoring: false,
    files: { inputs: [], outputs: [], service: { initial: 'draft', routes: [
      { method: 'PATCH', path: '/doc', response: 'private <response>', from: 'draft', to: 'ready', expect: 'required' },
    ] } },
  });
  const trial = fields(draft);
  assert.match(trial, /Local service/);
  assert.match(trial, /customization-trial-service-add/);
  assert.doesNotMatch(trial, /customization-trial-service-example/);
  assert.doesNotMatch(trial, /private &lt;response|\/doc|customization-trial-service-0-path|<details[^>]*\bopen=/);
  const html = fields(draft, 0);
  const id = 'customization-validation-prompt-service';
  assert.match(html, /id="customization-validation-prompt-service"[^>]*open=/);
  for (const suffix of ['initial', '0-method', '0-path', '0-response', '0-from', '0-to', '0-expect', 'add', 'remove'])
    assert.ok(html.includes('id="' + id + '-' + suffix + '"'), suffix);
  assert.match(html, /PATCH[^]*?value="\/doc"[^]*?private &lt;response&gt;[^]*?value="draft"[^]*?value="ready"/);
  assert.doesNotMatch(html, /id="customization-validation-expected"[^>]*required|data-files="inputs"/);
  draft.checks[0].files!.service!.routes[0].path = '/bad?query';
  assert.match(fields(draft, 0), /role="alert"[^]*?Use a path/);
});

test('browser page fields render only in the selected case and preserve the public service editor', () => {
  const draft = initialInput({});
  const { trial, files } = browserExample(en => en);
  draft.checks.push({ key: 0, prompt: trial, files, expected: '', exact: false, scoring: '', reuseScoring: false });
  const trialHtml = fields(draft);
  assert.match(trialHtml, /customization-trial-service-browser/);
  assert.doesNotMatch(trialHtml, /Try a draft review example/);
  assert.doesNotMatch(trialHtml, /Supplier quotes|View offer|quote\.csv/);
  const html = fields(draft, 0);
  const id = 'customization-validation-prompt-service';
  for (const suffix of ['browser', 'title', 'intro', '0-label', '1-label', '2-label']) {
    assert.ok(html.includes('id="' + id + '-' + suffix + '"'), suffix);
  }
  assert.match(html, /Browser page[^]*?Supplier quotes[^]*?Choose a supplier[^]*?View offer A[^]*?Place order/);
  const preview = () => fields(draft, 0).split('id="' + id + '-preview"')[1].split('</details>')[0];
  assert.match(preview(), /View offer A[^]*?View offer B[^]*?Place order/);
  files.service.initial = 'ordered';
  assert.doesNotMatch(preview(), /Place order/);
  assert.doesNotMatch(html, /model sees methods and paths|id="customization-validation-expected"[^>]*required/);
});

test('a private plan replaces exact matching and standalone expectations only for the selected case', () => {
  const draft = initialInput({});
  draft.checks.push({
    key: 0, prompt: 'Private trial', expected: '', files: undefined, exact: false,
    scoring: JSON.stringify(scoringTemplates.python), reuseScoring: false,
  });
  const html = fields(draft, 0);
  assert.match(html, /id="customization-validation-prompt-scoring"/);
  assert.match(html, /id="customization-validation-exact" disabled/);
  assert.match(html, /check\.py/);
  assert.doesNotMatch(html, /id="customization-validation-expected"[^>]*required/);
  assert.doesNotMatch(fields(draft), /check\.py|Private trial/);
  draft.checks[0].scoring = '{';
  assert.match(fields(draft, 0), /Enter valid JSON/);
  draft.checks[0].scoring = '';
  draft.checks[0].reuseScoring = true;
  assert.match(fields(draft, 0), /Using the previous scoring plan[^]*?Stop reusing/);
});

test('regrading posts a UUID and rejects a private receipt or a response to a different request', async t => {
  const signal = new AbortController().signal;
  const operationId = '742c803f-989e-4629-99e6-5cc491cfd687';
  const report = { kind: 'development', check: {}, manualRegrade: {
    id: 2, operationId, comparison: 3, at: 1, reason: 'Fix criterion', grading: { status: 'validated' },
  } };
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/customization/runs/a%2Fb/regrade');
    assert.equal(init.method, 'POST');
    assert.equal(init.signal, signal);
    assert.deepEqual(JSON.parse(String(init.body)), {
      comparison: 3, reason: 'Fix criterion', scoring: scoringTemplates.python, operationId,
    });
    return Response.json(report);
  });
  const submit = () => regrade('a/b', 3, ' Fix criterion ', scoringTemplates.python, operationId, signal);
  assert.deepEqual(await submit(), report.manualRegrade);
  report.manualRegrade.comparison = 1;
  await assert.rejects(submit);
  report.manualRegrade.comparison = 3;
  report.kind = 'validation';
  await assert.rejects(submit);
  report.kind = 'development';
  report.manualRegrade.operationId = 'unrelated';
  await assert.rejects(submit);
  assert.equal(fetch.mock.callCount(), 4);
});

test('rechecking a report is a read-only lookup even when a previous evaluation is unresolved or unregistered', async t => {
  const signal = new AbortController().signal;
  const operationId = 'c05abf35-f440-4ff8-9d10-34d4fd8214b3';
  const report = { kind: 'development', manualRegrade: {
    id: 5, operationId, comparison: 2, at: 1, reason: 'Check', grading: { status: 'validated' },
  } };
  let status = 409;
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/customization/runs/a%2Fb/regrade/' + operationId);
    assert.equal(init.method, 'GET');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.body, undefined);
    return Response.json(status === 200 ? report : { message: 'Pending' }, { status });
  });
  const check = () => checkRegrade('a/b', 2, operationId, signal);
  await assert.rejects(check, /409/);
  status = 404;
  await assert.rejects(check, /404/);
  status = 200;
  assert.deepEqual(await check(), report.manualRegrade);
  report.manualRegrade.operationId = 'wrong';
  await assert.rejects(check);
  assert.equal(fetch.mock.callCount(), 4);
});
