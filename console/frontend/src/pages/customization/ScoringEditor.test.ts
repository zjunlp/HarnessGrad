import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import { initialInput, type Draft } from './customizationInput.ts';
import { scoringTemplates } from './scoringInput.ts';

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

function fields(draft: Draft, validationIndex?: number) {
  return renderToStaticMarkup(createElement(CaseFields, {
    draft, validationIndex, update() {}, busy: false, onReading() {},
  }));
}

test('advanced plans are collapsed by default with an editable JSON template and a file picker', () => {
  const html = fields(initialInput({}));
  assert.match(html, /Custom scoring/);
  assert.doesNotMatch(html, /<details[^>]*\bopen=/);
  assert.match(html, /Import JSON/);
  const link = html.match(/data:application\/json;charset=utf-8,([^"]+)/)?.[1];
  assert.ok(link);
  assert.deepEqual(JSON.parse(decodeURIComponent(link)), scoringTemplates.text);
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
