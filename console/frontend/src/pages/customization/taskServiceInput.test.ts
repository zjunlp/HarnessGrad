import { editCases } from './commission.fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, TaskService } from '../../../../../customization/contract';
import { checkIssue, inheritedExpectations, initialInput, startRequest, type Draft } from './customizationInput.ts';
import { browserExample } from './taskService.fixture.ts';
import { activeService, browserMode } from './taskServiceInput.ts';

const en = (text: string) => text;
const zh = (_en: string, text: string) => text;
const version = 'fixture';
const unavailable = { available: false, reason: 'No local Chromium' };

function browserDraft(): Draft {
  return { ...initialInput({}), ...browserExample(en) };
}

test('English and Chinese browser tasks combine the purchase request, checked CSV quote and read-only page operations', () => {
  for (const t of [en, zh]) {
    const draft = { ...initialInput({}), ...browserExample(t) };
    assert.equal(checkIssue(draft), undefined);
    assert.equal(checkIssue(draft, { available: true }), undefined);
    assert.equal(checkIssue(draft, unavailable), 'browser');
    const request = startRequest(draft, {}, version);
    const { inputs, outputs, reply, service, evaluators } = request.fileTask!;
    assert.equal(request.policy, 'specified');
    assert.match(request.trial!, /request\.csv.*quote\.csv/);
    assert.equal(inputs['request.csv'], 'sku,quantity\nP12,4\n');
    assert.equal(outputs['quote.csv'], 'sku,supplier,quantity,total\nP12,B,4,44\n');
    assert.deepEqual(evaluators, { 'quote.csv': { kind: 'csv' } });
    assert.equal(reply, 'optional');
    assert.equal(service?.browser?.title, t('Supplier quotes', '供应商报价'));
    assert.deepEqual(service?.routes.map(r => r.expect), ['required', 'required', 'forbidden']);
    assert.equal(service?.routes[2].label, t('Place order', '提交订单'));
    assert.doesNotMatch(JSON.stringify([request.goal, request.trial, inputs, service?.browser]), /P12,B,4,44/);
  }
});

test('switching to direct calls retains the editable page but excludes titles and labels from submission', () => {
  const draft = browserDraft();
  const service = draft.files!.service!;
  draft.files!.service = browserMode(service, false);
  const asApi = startRequest(draft, {}, version).fileTask!.service!;
  assert.equal(checkIssue(draft, unavailable), undefined);
  assert.doesNotMatch(JSON.stringify(asApi), /browser|label|apiOnly|Supplier quotes|View offer/);
  assert.deepEqual(asApi.routes.map(r => r.path), service.routes.map(r => r.path));
  draft.files!.service = browserMode(draft.files!.service, true);
  assert.deepEqual(startRequest(draft, {}, version).fileTask!.service, service);
  const empty = browserMode(undefined, true);
  assert.equal(checkIssue({ ...draft, files: { ...draft.files!, service: empty } }), 'service');
  assert.deepEqual(activeService(browserMode(empty, false)), { routes: [{ method: 'GET', path: '', response: '' }] });
});

test('required browser cases retain their own settings and need the browser even for a trial', () => {
  const extraTask = startRequest(browserDraft(), {}, version).fileTask!;
  const validation = { prompt: 'Another quote', fileTask: extraTask, expected: '' };
  const run: Run = {
    id: 'prior', title: 'Fixture', goal: 'Quotes', trial: 'Public quote', trialId: 'public', stage: 'waiting', mode: 'offline',
    createdAt: 1, updatedAt: 1, harnessVersion: version, planner: 'fake', actor: 'fake', activities: [],
  };
  const edit = editCases(run, [validation]);
  const draft = initialInput(edit);
  assert.deepEqual(startRequest(draft, edit, version), { parentId: run.id });
  assert.equal(checkIssue(draft, unavailable), 'browser');
  const trial = { ...draft, policy: 'trial' as const };
  assert.equal(checkIssue(trial, unavailable), 'browser');
  assert.equal(checkIssue({ ...trial, checks: [{ ...draft.checks[0], mandatory: false }] }, unavailable), undefined);
  assert.deepEqual(startRequest(trial, edit, version), { parentId: run.id, policy: 'trial' });
  const service = draft.checks[0].files!.service!;
  service.browser!.title = 'Revised page';
  service.routes[0].label = 'Revised button';
  const saved = startRequest(draft, edit, version).materialGroups![0].cases![0].fileTask!.service!;
  assert.equal(saved.browser!.title, 'Revised page');
  assert.equal(saved.routes[0].label, 'Revised button');
  assert.equal(extraTask.service!.browser!.title, 'Supplier quotes');
  assert.equal(extraTask.service!.routes[0].label, 'View offer A');
});

test('case identity follows visible page layout, text and mode independently of grading', () => {
  const draft = browserDraft();
  const files = draft.files!;
  const service = files.service!;
  function issue(other: TaskService) {
    return checkIssue({ ...draft, checks: [{
      key: 0, prompt: draft.trial, files: { ...files, service: other }, expected: '', exact: false,
      scoring: '', reuseScoring: false,
    }] });
  }
  const routes = service.routes.map(({ expect, ...route }) => route);
  const layout = routes.map(({ method, path }) => ({ method, path }));
  assert.equal(issue({ ...service, routes }), 'duplicate');
  const reversed = { ...service, routes: [...routes].reverse() };
  assert.equal(issue(reversed), undefined);
  assert.equal(issue({ ...reversed, browser: { ...service.browser!, layout } }), 'duplicate');
  assert.equal(issue(activeService(browserMode(service, false))), undefined);
  for (const change of [{ title: 'Other' }, { intro: 'Different' }]) {
    const modified = { ...service, browser: { ...service.browser!, ...change } };
    assert.equal(issue(modified), undefined);
    assert.equal(inheritedExpectations(draft, { ...draft, files: { ...files, service: modified } })[0].service, true);
  }
  const changed = structuredClone(service);
  changed.routes[0].label = 'Revised button';
  assert.equal(issue(changed), undefined);
  changed.routes[0].from = 'unavailable';
  changed.routes[1].from = 'unavailable';
  changed.initial = 'other';
  assert.equal(issue(changed), 'service');
});

test('reverification starts a linked active run with the previous package as its initial draft', () => {
  const parent: Run = {
    id: 'prior', title: 'Fixture', goal: 'Quotes', stage: 'ready', mode: 'offline',
    createdAt: 1, updatedAt: 1, harnessVersion: version, planner: 'fake', actor: 'fake', activities: [],
  };
  const edit = { parent, redeliver: '请补齐验装样例后重新交付。' };
  const input = initialInput(edit);
  const request = startRequest(input, edit, version);
  assert.equal(request.parentId, parent.id);
  assert.equal(request.baselineId, parent.id);
  assert.equal(request.reuseSkill, undefined);
  assert.match(request.goal!, /Quotes.*\n.*重新交付/);
});
