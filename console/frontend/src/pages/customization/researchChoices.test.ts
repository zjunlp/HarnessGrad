import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run } from '../../../../../customization/contract';
import { currentResearch, initialInput, researchSources, startRequest, updateResearch, type Draft } from './customizationInput.ts';

const parent: Run = {
  id: 'prior', title: 'Fixture', goal: 'Sort by code', stage: 'ready', mode: 'offline',
  createdAt: 1, updatedAt: 1, harnessVersion: 'v', planner: 'fake', actor: 'fake', activities: [],
  reference: 'A,1\nB,2', trialId: 'input-9', trial: 'B A', expected: 'A B', exact: true, goalAllowOutboundSearch: true,
  materialGroups: [{
    id: 'development-inputs', label: 'Example', purpose: 'development', caseCount: 1,
    mandatory: true, allowOutboundSearch: true, allowDistribution: false,
  }],
};

test('editing a retained answer removes just that clue and never grants a new field', () => {
  const draft = initialInput({ parent });
  assert.equal(Object.keys(currentResearch(draft, parent).picks).length, 5);
  const changed = updateResearch(draft, { dailyRequest: 'internal', expected: 'internal' }, parent);
  const body = startRequest(changed, { parent }, 'v');
  assert.equal(body.goalAllowOutboundSearch, true);
  assert.equal(body.research, 'selected');
  assert.deepEqual(body.materialGroups?.[0].searchInputs, [
    { field: 'reference' }, { field: 'trial' }, { field: 'scoring' },
  ]);
  const replaced = updateResearch(changed, { goal: 'another goal' }, parent);
  assert.equal(startRequest(replaced, { parent }, 'v').goalAllowOutboundSearch, false);
});

test('only selections from displayed development checks and text files are submitted', () => {
  const row = { prompt: 'question', expected: 'answer', exact: true, files: undefined, scoring: '', reuseScoring: false };
  const draft: Draft = { ...initialInput({}), goal: 'my goal', trial: 'task',
    files: { inputs: [{ name: 'public.txt', content: 'abc' }], outputs: [{ name: 'private.bin', content: 'YQ==', encoding: 'base64' }] },
    checks: [{ ...row, key: 1, prompt: 'not selected' }, { ...row, key: 2 }],
  };
  const sources = researchSources(draft);
  assert.ok(sources.some(item => item.row?.key === 1));
  assert.equal(sources.find(item => item.ref.field === 'output')?.text, undefined);
  const file = sources.find(item => item.ref.field === 'input')!;
  assert.equal(file.text, 'abc');
  const answer = sources.find(item => item.ref.field === 'expected' && item.row?.key === 2)!;
  draft.research = { mode: 'selected', picks: { [file.key]: [0, 2], [answer.key]: true } };
  const body = startRequest(draft, {}, 'v');
  assert.deepEqual(body.materialGroups?.map(group => group.searchInputs), [
    undefined, [{ field: 'expected', caseIndex: 0 }], [{ field: 'input', file: 'public.txt', range: [0, 2] }],
  ]);
  const replaced = updateResearch(draft, { files: structuredClone(draft.files) });
  assert.deepEqual(currentResearch(replaced).picks, { [answer.key]: true });
});

test('all means the listed inputs and blocking research leaves the full network control independent', () => {
  const draft = initialInput({ parent });
  draft.research = { ...currentResearch(draft, parent), mode: 'all' };
  const body = startRequest(draft, { parent }, 'v');
  assert.equal(body.research, 'selected');
  assert.equal(body.materialGroups?.[0].searchInputs?.length, 4);
  draft.research = { mode: 'off', picks: {} };
  const off = startRequest(draft, { parent }, 'v');
  assert.equal(off.research, 'off');
  assert.equal(off.outboundPolicy, undefined);
  draft.noNetwork = true;
  assert.deepEqual(startRequest(draft, { parent }, 'v').outboundPolicy, {
    remoteModel: false, toolNetwork: false, hostedSearch: false,
  });
});
