import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Run, Skill, Status } from '../../../../../customization/contract';

const { initialInput, startRequest, changeTrial, checkIssue, harnessOptions, baselines, requiredBy, unusedTools } =
  await import(new URL('./customizationInput.ts', import.meta.url).href) as typeof import('./customizationInput');

const version = 'test-codex';
const parent: Run = {
  id: 'prior', title: 'Fixture', goal: 'Sort by code', stage: 'ready', mode: 'offline',
  createdAt: 1, updatedAt: 1, harnessVersion: version, planner: 'fake', actor: 'fake', activities: [],
  reference: 'A,1\nB,2', trial: 'B A', expected: 'A B', exact: true,
  validation: { prompt: 'held-out-42', expected: 'private-answer-23', exact: true },
};

test('minimal request contains no implicit test, verdict, reference or private example', () => {
  const input = { ...initialInput({}), goal: parent.goal };
  assert.deepEqual(startRequest(input, {}, version, 'Answer'), { goal: input.goal, harnessVersion: version, policy: 'independent' });
});

test('the private check never becomes development input or part of a clarification', () => {
  const edit = { parent: { ...parent, stage: 'waiting' as const, question: 'Sort in which order?' }, clarify: true };
  const draft = { ...initialInput(edit), reply: 'Ascending.' };
  const { validation, ...rest } = startRequest(draft, edit, version, 'Answer');
  assert.deepEqual(validation, parent.validation);
  assert.equal(rest.parentId, parent.id);
  assert.equal(rest.goal, 'Sort by code\n\nSort in which order?\n\nAnswer\nAscending.');
  assert.equal(rest.reference, parent.reference);
  assert.equal(rest.trial, parent.trial);
  assert.equal(rest.expected, parent.expected);
  assert.equal(rest.exact, true);
  assert.doesNotMatch(JSON.stringify(rest), /held-out-42|private-answer-23/);
});

test('reusing a version keeps the reference and drops a stale answer when the task changes', () => {
  const edit = { parent, reuseSkill: true };
  const original = initialInput(edit);
  const next = { ...original, ...changeTrial(original, original, 'C B') };
  assert.deepEqual(startRequest(next, edit, version, 'Answer'), {
    parentId: parent.id, goal: parent.goal, trial: 'C B', reference: parent.reference,
    harnessVersion: version, reuseSkill: true, policy: 'independent',
  });
  const user = { ...next, expected: 'B C\n', exact: true };
  assert.equal(startRequest(user, edit, version, 'Answer').expected, 'B C\n');
});

test('single removal leaves the stored grading rules alone, including an omitted exact flag', () => {
  for (const exact of [true, false, undefined]) {
    const edit = { parent: { ...parent, exact }, reuseSkill: true, omitSkill: 'one' };
    const request = startRequest(initialInput(edit), edit, version, 'Answer');
    assert.deepEqual(request, {
      parentId: parent.id, goal: parent.goal, trial: parent.trial, harnessVersion: version, reuseSkill: true, omitSkill: 'one',
    });
  }
});

test('retrying a failed or cancelled comparison replays the original full set and the same changes', () => {
  for (const stage of ['failed', 'cancelled'] as const) {
    for (const changes of [
      { omitSkill: 'one', pruneUnusedTools: true },
      { variant: { remove: ['one'], replace: [{ name: 'two', catalogId: 'cat/two@1' }], pruneUnusedTools: true } },
    ]) {
      const interrupted: Run = {
        ...parent, ...changes, id: 'interrupted', parentId: 'full', stage, harness: 'pi', fileTask: trialFiles,
      };
      const edit = { parent: interrupted, reuseSkill: true };
      const draft = { ...initialInput(edit), trial: 'another trial', baselineId: 'other' };
      assert.deepEqual(startRequest(draft, edit, 'other-version', 'Answer', 'codex'), {
        ...changes, parentId: 'full', reuseSkill: true, goal: parent.goal, trial: parent.trial,
        harnessVersion: version, harness: 'pi', fileTask: trialFiles,
      });
      for (const followUp of [
        { parent: interrupted, reuseSkill: false },
        { parent: { ...interrupted, stage: 'ready' as const }, reuseSkill: true },
      ]) {
        const request = startRequest(draft, followUp, 'new-version', '');
        assert.equal(request.parentId, interrupted.id);
        assert.equal(request.trial, 'another trial');
        assert.ok(!request.variant && !request.omitSkill);
      }
    }
  }
});

test('multiple private checks retain independent matching rules and order on clarification only', () => {
  const additionalValidations = [
    { prompt: 'held-out-2', expected: 'accept either form', exact: false },
    { prompt: 'held-out-3', expected: '0003\n', exact: true },
  ];
  const prior = { ...parent, additionalValidations };
  const edit = { parent: prior, clarify: true };
  const draft = { ...initialInput(edit), reply: 'Use code order.' };
  assert.equal(checkIssue(draft), undefined);
  const { validation, additionalValidations: extra, ...rest } = startRequest(draft, edit, version, 'Answer');
  assert.deepEqual(validation, parent.validation);
  assert.deepEqual(extra, additionalValidations);
  assert.doesNotMatch(JSON.stringify(rest), /held-out|private-answer|accept either form|0003/);
  for (const action of [{ parent: prior }, { parent: prior, reuseSkill: true },
    { parent: prior, reuseSkill: true, omitSkill: 'one' }]) {
    const request = startRequest(initialInput(action), action, version, 'Answer');
    assert.ok(!('validation' in request || 'additionalValidations' in request));
  }
  const retained = { ...draft, checks: draft.checks.slice(1, 2) };
  const only = startRequest(retained, edit, version, 'Answer');
  assert.deepEqual(only.validation, additionalValidations[0]);
  assert.ok(!('additionalValidations' in only));
});

test('rejects empty private rows and exact repeats of the trial or another private row', () => {
  const draft = initialInput({ parent, clarify: true });
  const check = draft.checks[0];
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, prompt: 'other', expected: ' ' }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, prompt: ' \t\n ' }] }), 'incomplete');
  assert.equal(checkIssue({ ...draft, checks: [{ ...check, prompt: draft.trial }] }), 'duplicate');
  assert.equal(checkIssue({ ...draft, checks: [check, { ...check, expected: 'other', exact: false }] }), 'duplicate');
});

test('the complete prompt stays byte-for-byte intact in trial and validation inputs', () => {
  const edit = { parent, clarify: true };
  const draft = initialInput(edit);
  const prompts = ['  held-out-42  ', 'Ｂ A', 'B  A', 'B\nA', 'B\r\nA', 'B\tA', 'B A.', 'B A。', 'B A ', ' B A',
    'b A', 'e\u0301', 'é', '{"a":1,"b":2}', '{"b":2,"a":1}'];
  const checks = [draft.checks[0], ...prompts.map((prompt, i) => ({ ...draft.checks[0], key: i + 1, prompt }))];
  assert.equal(checkIssue({ ...draft, checks }), undefined);
  const request = startRequest({ ...draft, checks }, edit, version, '');
  assert.equal(request.trial, draft.trial);
  assert.deepEqual(request.additionalValidations?.map(row => row.prompt), prompts);
});

const { canResume, finished, newest, elapsedTime, runClock } =
  await import(new URL('./customizationState.ts', import.meta.url).href) as typeof import('./customizationState');

test('harness installations come from service status, with only installed versions selectable', () => {
  const status: Status = {
    harnesses: [], mode: 'offline', actor: '', planner: '', available: true, example: { goal: '', trial: '' },
  };
  const codex = { id: 'codex' as const, versions: [version] };
  assert.deepEqual(harnessOptions(status), []);
  const pi = { id: 'pi' as const, versions: ['1.0', '2.0'] };
  assert.deepEqual(harnessOptions({ ...status, harnesses: [pi] }), [pi]);
  assert.deepEqual(harnessOptions({ ...status, harnesses: [codex, pi] }), [codex, pi]);
  const edit = { parent: { ...parent, harness: pi.id } };
  const input = initialInput(edit);
  assert.equal(startRequest(input, edit, '2.0', '').harness, 'pi');
  assert.equal(startRequest(input, edit, version, '', 'codex').harness, 'codex');
});

const trialFiles = {
  inputs: { 'data/events.csv': 'code,year\r\nA,2024\r\n', 'order.txt': 'asc' },
  outputs: { 'counts.json': '{"A":1}\n', 'codes.txt': 'A\n' },
};
const privateFiles = {
  inputs: { 'data/events.csv': 'code,year\r\nprivate,2025\r\n', 'order.txt': 'asc' },
  outputs: { 'counts.json': '{"private":1}\n', 'codes.txt': 'private\n' },
};

test('file tasks preserve names and line endings and isolate private files from the public task', () => {
  const prior = { ...parent, fileTask: trialFiles, validation: { prompt: parent.trial!, expected: '', fileTask: privateFiles } };
  const edit = { parent: prior, clarify: true };
  const input = initialInput(edit);
  assert.equal(checkIssue(input), undefined);
  const { validation, ...rest } = startRequest(input, edit, '1.0', 'Answer', 'pi');
  assert.deepEqual(validation, prior.validation);
  assert.deepEqual(rest.fileTask, trialFiles);
  assert.equal(rest.harness, 'pi');
  assert.equal(rest.harnessVersion, '1.0');
  assert.ok(!('expected' in rest || 'exact' in rest));
  assert.doesNotMatch(JSON.stringify(rest), /private/);
  const omit = { parent: prior, omitSkill: 'sample', reuseSkill: true };
  const replay = startRequest(initialInput(omit), omit, version, '');
  assert.deepEqual(replay.fileTask, trialFiles);
  assert.ok(!('validation' in replay));
});

test('duplicate detection ignores output changes and input order but allows different file contents', () => {
  const prior = { ...parent, fileTask: trialFiles, validation: { prompt: parent.trial!, expected: '', fileTask: privateFiles } };
  const draft = initialInput({ parent: prior, clarify: true });
  assert.equal(checkIssue(draft), undefined);
  draft.checks[0].files!.inputs = draft.files!.inputs.slice().reverse();
  assert.equal(checkIssue(draft), 'duplicate');
  draft.checks[0].prompt = ' Ｂ  A ';
  assert.equal(checkIssue(draft), undefined);
});

test('file identity uses exact paths and original bytes, including across text and binary modes', () => {
  const inputs = { 'data/events.json': '{"a":1,"b":2}', 'order.txt': '\uFEFF升序\r\n' };
  const task = { ...trialFiles, inputs };
  const prior = { ...parent, fileTask: task, validation: { prompt: parent.trial!, expected: '', fileTask: task } };
  const draft = initialInput({ parent: prior, clarify: true });
  const [json, text] = draft.files!.inputs;
  const binary = { ...text, content: Buffer.from(text.content).toString('base64'), encoding: 'base64' as const };
  const files = draft.checks[0].files!;
  files.inputs = [binary, json];
  assert.equal(checkIssue(draft), 'duplicate');
  for (const changed of [
    [binary, { ...json, content: '{"b":2,"a":1}' }],
    [binary, { ...json, content: '{"a": 1,"b":2}' }],
    [text, { ...json, name: 'data/Events.json' }],
    [json, { ...text, content: '\uFEFF升序\n' }],
    [json, { ...text, content: '升序\r\n' }],
    [json, { ...binary, content: 'AA==' }],
    [json],
  ]) {
    files.inputs = changed;
    assert.equal(checkIssue(draft), undefined);
    assert.equal(checkIssue({ ...draft, checks: [...draft.checks, { ...draft.checks[0], key: 2 }] }), 'duplicate');
  }
  files.inputs = [json, text];
  draft.files!.inputs = [binary, json];
  assert.equal(checkIssue(draft), 'duplicate');
  assert.equal(startRequest(draft, {}, version, '').fileTask?.inputs['order.txt'], binary.content);
});

test('file tasks require a prompt and unique output paths, with optional inputs', () => {
  const draft = initialInput({ parent: { ...parent, fileTask: trialFiles } });
  const empty = { inputs: [], outputs: [] };
  assert.equal(checkIssue({ ...draft, trial: '' }), 'trial');
  assert.equal(checkIssue({ ...draft, files: empty }), 'output');
  const row = { name: 'result.txt', content: '' };
  assert.equal(checkIssue({ ...draft, files: { ...empty, outputs: [row] } }), undefined);
  assert.equal(checkIssue({ ...draft, files: { inputs: [row], outputs: [{ ...row, name: 'Result.TXT' }] } }), 'collision');
  assert.equal(checkIssue({ ...draft, files: { ...empty, outputs: [{ ...row, name: '../result.txt' }] } }), 'path');
  assert.equal(checkIssue({ ...draft, files: { ...empty, outputs: [{ ...row, content: '\0' }] } }), 'binary');
});

test('a resumed run supersedes a delayed pause without counting time spent paused', () => {
  const paused: Run = { ...parent, stage: 'paused', updatedAt: 30, elapsedMs: 20, resumable: true };
  const resumed: Run = { ...paused, stage: 'queued', resumedAt: 100, updatedAt: 100 };
  const pausing: Run = { ...resumed, stage: 'pausing' };
  assert.equal(finished(paused.stage), true);
  assert.equal(finished(pausing.stage), false);
  assert.equal(canResume(paused), true);
  assert.equal(canResume(resumed), false);
  assert.equal(canResume({ ...paused, stage: 'failed' }), true);
  assert.equal(canResume({ ...paused, resumable: false }), false);
  assert.equal(newest(paused, resumed), resumed);
  assert.equal(newest(resumed, paused), resumed);
  assert.equal(newest(pausing, resumed), pausing);
  assert.equal(newest(resumed, pausing), pausing);
  assert.equal(elapsedTime(paused, 150), 20);
  assert.equal(elapsedTime(resumed, 150), 70);
  const sameTick = { ...resumed, updatedAt: paused.updatedAt, activities: [{ at: 30, role: 'service' as const, text: 'Resumed' }] };
  assert.equal(newest(paused, sameTick), sameTick);
  assert.equal(newest(sameTick, paused), sameTick);
  assert.equal(elapsedTime({ ...parent, createdAt: 4, updatedAt: 13 }, 20), 9);
});

test('evaluation policies withhold private checks in trial mode and validate the requested evidence', () => {
  const draft = initialInput({ parent, clarify: true });
  draft.policy = 'trial';
  const request = startRequest(draft, { parent }, version, 'Answer');
  assert.equal(request.policy, 'trial');
  assert.ok(!request.validation && !request.additionalValidations);
  assert.doesNotMatch(JSON.stringify(request), /held-out|private-answer/);
  assert.equal(checkIssue({ ...draft, checks: [{ ...draft.checks[0], expected: '' }] }), undefined);
  draft.policy = 'specified';
  assert.equal(checkIssue({ ...draft, checks: [], expected: '' }), 'specified');
  assert.equal(checkIssue({ ...draft, checks: [] }), undefined);
  assert.equal(checkIssue({ ...draft, expected: '' }), undefined);
  assert.deepEqual(startRequest(draft, { parent }, version, 'Answer').validation, parent.validation);
  draft.policy = 'repair';
  assert.equal(checkIssue({ ...draft, trial: '' }), 'repair');
  assert.equal(checkIssue(draft), undefined);
  assert.equal(startRequest(draft, { parent }, version, 'Answer').policy, 'repair');
});

test('baseline is limited to compatible project deliveries and excluded for removal tests', () => {
  const selected = { ...parent, id: 'current', active: true, projectId: parent.id };
  const choices = baselines([parent, selected, { ...selected, projectId: 'elsewhere' },
    { ...selected, harness: 'pi' }, { ...selected, harnessVersion: 'other' },
    { ...selected, stage: 'unchanged' }], parent, 'codex', version);
  assert.deepEqual(choices.map(row => row.id), ['current', parent.id]);
  const draft = { ...initialInput({ parent }), baselineId: selected.id, pruneUnusedTools: true };
  const request = startRequest(draft, { parent }, version, '');
  assert.equal(request.baselineId, selected.id);
  assert.equal(request.pruneUnusedTools, undefined);
  const omit = startRequest(draft, { parent, reuseSkill: true, omitSkill: 'item' }, version, '');
  assert.equal(omit.baselineId, undefined);
  assert.equal(omit.pruneUnusedTools, true);
});

test('removal respects required dependencies and prunes only newly orphaned tools', () => {
  const tools: Skill[] = ['shared', 'leaf', 'standalone', 'stem'].map(name => ({ name, kind: 'tool', summary: '', markdown: '' }));
  tools[3].requires = [{ name: 'leaf' }];
  const skills: Skill[] = [...tools, { name: 'a', summary: '', markdown: '', requires: [{ name: 'shared' }, { name: 'stem' }] },
    { name: 'b', summary: '', markdown: '', requires: [{ name: 'shared', optional: true }] }];
  assert.deepEqual(requiredBy(skills, 'shared'), ['a']);
  assert.deepEqual(unusedTools(skills, 'a'), ['stem', 'leaf']);
  assert.deepEqual(unusedTools(skills, 'b'), []);
});

const { beginSubmission, completeSubmission, receipts } =
  await import(new URL('./customizationOperations.ts', import.meta.url).href) as typeof import('./customizationOperations');

function tab() {
  const values = new Map<string, string>();
  return {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => { values.set(name, value); },
    removeItem: (name: string) => { values.delete(name); },
    contents: () => JSON.stringify([...values]),
  };
}

test('HTTP clients need only getRandomValues to match a server SHA-256 and issue a UUIDv4', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const random = crypto.getRandomValues.bind(crypto);
  try {
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: random }, configurable: true });
    const body = { trial: '文档🧾', goal: '字段排序' };
    const first = beginSubmission(body, tab());
    assert.match(first.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const canonical = JSON.stringify({ goal: body.goal, trial: body.trial });
    assert.equal(first.digest, createHash('sha256').update(canonical).digest('hex'));
  } finally {
    Object.defineProperty(globalThis, 'crypto', previous);
  }
});

test('retry receipts survive reload without persisting prompts, private answers or uploaded text', () => {
  const store = tab();
  const input = { goal: parent.goal, validation: parent.validation, parentId: parent.id,
    fileTask: { inputs: { 'a.csv': 'private-file', 'b.csv': 'second' }, outputs: { 'c.csv': 'result' } } };
  const first = beginSubmission(input, store);
  assert.equal(store.getItem('hg.customization.submissions.v1'), JSON.stringify([first]));
  assert.doesNotMatch(store.contents(), /Sort by code|private|held-out|csv|second|result/);
  const reordered = { ...input, fileTask: { ...input.fileTask, inputs: { 'b.csv': 'second', 'a.csv': 'private-file' } } };
  assert.deepEqual(beginSubmission(reordered, { ...store }), first);
  assert.equal(receipts(store).length, 1);
  assert.equal(receipts(tab()).length, 0);
});

test('each changed request has its own ID, and explicit new work releases only the matching receipt', () => {
  const store = tab();
  const input = { goal: parent.goal, validation: parent.validation!, fileTask: trialFiles };
  const first = beginSubmission(input, store);
  const ids = new Set([first.id]);
  for (const change of [
    { goal: input.goal + ' ' },
    { validation: { ...input.validation, expected: 'changed answer' } },
    { fileTask: { ...trialFiles, inputs: { 'in.csv': 'changed' } } },
    { parentId: parent.id }, { harnessVersion: version },
  ]) ids.add(beginSubmission({ ...input, ...change }, store).id);
  assert.equal(ids.size, 6);
  assert.equal(beginSubmission(input, store).id, first.id);
  completeSubmission(first.id, store);
  assert.equal(receipts(store).length, 5);
  assert.equal(ids.has(beginSubmission(input, store).id), false);
  assert.throws(() => beginSubmission(input, { ...store, setItem() { throw new Error('quota'); } }), /quota/);
});

test('delayed reads and unrelated SSE snapshots cannot replace a newer result', () => {
  const progress: Run = { ...parent, stage: 'validating', updatedAt: 3 };
  const stale: Run = { ...parent, stage: 'planning', updatedAt: 2 };
  const done: Run = { ...progress, stage: 'ready' };
  assert.equal(newest(progress, stale), progress);
  assert.equal(newest(progress, { ...done, id: 'different', updatedAt: 7 }), progress);
  assert.equal(newest(progress, done), done);
  assert.equal(newest(done, progress), done);
});

test('the queue clock excludes waiting time for new and resumed jobs', () => {
  const queued: Run = { ...parent, stage: 'queued' };
  assert.equal(elapsedTime(queued, 120000), 0);
  assert.equal(elapsedTime({ ...queued, elapsedMs: 2400 }, 120000), 2400);
  assert.equal(elapsedTime({ ...queued, elapsedMs: 2400, resumedAt: 119000 }, 120000), 3400);
});

test('queue time, total runtime and an optional deadline are separate after resume', () => {
  const waiting = { ...parent, stage: 'queued' as const, updatedAt: 1000, elapsedMs: 61000 };
  assert.deepEqual(runClock(waiting, 11000), { elapsed: 61, waiting: 10, remaining: undefined });
  const active = { ...waiting, stage: 'planning' as const, updatedAt: 11000, resumedAt: 11000 };
  assert.equal(runClock(active, 11500).remaining, undefined);
  const limited = { ...active, deadlineAt: 16000 };
  assert.deepEqual(runClock(limited, 12100), { elapsed: 62, waiting: undefined, remaining: 4 });
  assert.equal(runClock(limited, 17000).remaining, 0);
  assert.equal(runClock({ ...limited, stage: 'paused' }, 13000).remaining, undefined);
});

const { componentLabel, componentUsage, usageLabel, requiredHarness, incompatibleWith, matchesComponent, deliveryConfigs } =
  await import(new URL('./componentTypes.ts', import.meta.url).href) as typeof import('./componentTypes');
const zh = (_en: string, text: string) => text;
const en = (text: string) => text;

test('catalog and registry distinguish six component types from import sources and handle older Skills', () => {
  const entry = { id: 'doc@1', name: 'doc', version: '1', description: 'Example', source: 'sample-repo', kind: 'github' };
  assert.equal(matchesComponent(entry, 'skill', '', zh), true);
  assert.equal(matchesComponent(entry, 'instruction', '', zh), false);
  const kinds = ['skill', 'instruction', 'reference', 'template', 'tool', 'mcp'] as const;
  assert.equal(new Set(kinds.map(kind => componentLabel(kind, zh))).size, kinds.length);
  for (const kind of kinds) {
    const row = { ...entry, component: { kind } };
    assert.equal(matchesComponent(row, kind, componentLabel(kind, zh), zh), true);
    assert.equal(matchesComponent(row, kind, kind.toUpperCase(), en), true);
    assert.equal(matchesComponent(row, '', 'sample-repo', en), true);
    assert.equal(matchesComponent(row, 'github', '', en), false);
  }
  const entryFile = { ...entry, component: { kind: 'template' as const, entry: 'assets/table.csv' } };
  assert.equal(matchesComponent(entryFile, 'template', 'table.csv', zh), true);
  assert.equal(matchesComponent(entryFile, 'reference', 'table.csv', zh), false);
});

test('MCP requires Codex and pruning follows only newly orphaned services and tools', () => {
  const service: Skill = { name: 'local', kind: 'mcp', entry: 'scripts/local.py', summary: '', markdown: '' };
  const source: Skill = { name: 'data', kind: 'reference', entry: 'references/a.csv', summary: '', markdown: '' };
  const consumer: Skill = { name: 'report', summary: '', markdown: '', requires: [{ name: 'local' }, { name: 'data' }] };
  const skills = [consumer, source, service];
  assert.equal(requiredHarness(service), 'codex');
  assert.equal(incompatibleWith(skills, 'pi'), service);
  assert.equal(incompatibleWith(skills, 'codex'), undefined);
  assert.equal(requiredHarness({ runtime: { harness: 'pi' } }), 'pi');
  assert.deepEqual(unusedTools(skills, consumer.name), ['local']);
  assert.deepEqual(unusedTools([...skills, { ...consumer, name: 'other' }], consumer.name), []);
  assert.deepEqual(requiredBy(skills, service.name), [consumer.name]);
});

test('component evidence distinguishes loads, reads and calls and describes configs only for actual deliveries', () => {
  const mk = (kind: Skill['kind']): Skill => ({ name: kind ?? 'legacy', kind, markdown: '', summary: '' });
  assert.match(usageLabel(mk('instruction'), en), /loaded/);
  assert.match(usageLabel(mk('template'), en), /Template read/);
  assert.match(usageLabel(mk('reference'), en), /Reference read/);
  assert.match(usageLabel(mk('tool'), en), /instructions read/);
  assert.match(usageLabel(mk('mcp'), en), /MCP called/);
  assert.equal(usageLabel(undefined, en), 'Component used');
  assert.match(componentUsage('mcp', zh), /Codex/);
  const delivery = { ...parent, skills: [mk('instruction'), mk('instruction'), mk('mcp')], downloadUrl: '/download' };
  assert.deepEqual(deliveryConfigs(delivery), ['AGENTS.md', 'codex-mcp.toml']);
  assert.deepEqual(deliveryConfigs({ ...delivery, stage: 'unchanged' }), []);
  assert.deepEqual(deliveryConfigs({ ...delivery, downloadUrl: undefined }), []);
  assert.deepEqual(deliveryConfigs({ ...parent, skill: mk(undefined), downloadUrl: '/download' }), []);
});
