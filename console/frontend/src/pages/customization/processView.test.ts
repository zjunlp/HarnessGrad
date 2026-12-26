import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Activity, ActivityTrace, Run } from '../../../../../customization/contract';
import { executionTotals, processItems, processText } from './processView.ts';

function snapshot(activities: Activity[], extra: Partial<Run> = {}): Run {
  return {
    id: 'run', title: 'Trial', goal: 'Classify', stage: 'validating', createdAt: 10, updatedAt: 20000,
    planner: 'fixture', actor: 'fixture', harnessVersion: 'fixture', mode: 'offline', activities, ...extra,
  };
}

function activity(at: number, operationId: string, state: ActivityTrace['state'], extra: ActivityTrace = {}): Activity {
  return { at, role: 'candidate', text: 'test', trace: { work: 'answer', operationId, state, ...extra } };
}

test('parallel answers retain their own timing, case, request and revision when completions interleave', () => {
  const items = processItems(snapshot([
    activity(100, 'a', 'started', { caseNo: 1, candidate: 2, stepId: 's' }),
    activity(200, 'r', 'started', { parentId: 'a', request: 1 }),
    activity(300, 'b', 'started', { caseNo: 2, candidate: 1 }),
    activity(400, 'b', 'failed'),
    activity(450, 'r', 'receiving'),
    activity(460, 'r', 'completed'),
    activity(500, 'a', 'completed'),
    activity(550, 'next', 'started'),
  ], { steps: [{ id: 's', tool: 'prepare_trial', summary: 'Prepare', startedAt: 50, endedAt: 600, outcome: 'done' }] }));
  const answer = items.find(i => i.id === 'a')!;
  assert.deepEqual([answer.caseNo, answer.candidate, answer.parent, answer.end], [1, 2, 's', 500]);
  assert.equal(items.find(i => i.id === 'b')?.state, 'error');
  assert.equal(items.find(i => i.id === 'next')?.state, 'live');
  assert.equal(items.find(i => i.id === 'r')?.parent, answer.id);
  assert.equal(items.find(i => i.id === 'r')?.events.length, 3);
  const times = executionTotals(items);
  assert.equal(times.get('answer')?.ms, 400);
  assert.equal(times.get('planner')?.ms, 550);
});

test('a submitted research job keeps its own status when the agent checks it later', () => {
  const items = processItems(snapshot([], {
    researchJobs: [{ id: 'source', tool: 'download_source', startedAt: 15, status: 'running' }],
    steps: [
      { id: 'submit', jobId: 'source', tool: 'download_source', startedAt: 10, endedAt: 20, outcome: 'done',
        summary: 'Accepted', items: [{ title: 'Report', url: 'https://example.org/Report.pdf' }] },
      { id: 'check', jobId: 'source', tool: 'wait_research_job', startedAt: 30, endedAt: 50,
        outcome: 'done', summary: 'Still running' },
    ],
  }));
  assert.deepEqual(items.map(i => [i.id, i.state]), [['submit', 'done'], ['job-source', 'live'], ['check', 'done']]);
  assert.equal(items[1].parent, 'submit');
  assert.match(processText(items[0]), /report\.pdf/);
  assert.equal(executionTotals(items).get('planner')?.ms, 30);
});

test('an unrelated service event does not interrupt the main agent, but a resume ends previous waits', () => {
  const events: Activity[] = [
    { at: 100, role: 'planner', text: 'model', model: { phase: 'started' } },
    activity(150, 'a', 'started'),
    { at: 200, role: 'service', text: 'Check', trace: { work: 'grading' } },
  ];
  assert.equal(processItems(snapshot(events))[0].state, 'live');
  events.push({ at: 300, role: 'service', text: 'resumed', trace: { work: 'recovery', state: 'resumed' } });
  const items = processItems(snapshot(events, { resumedAt: 300 }));
  assert.deepEqual(items.slice(0, 2).map(i => i.state), ['interrupted', 'interrupted']);
});

test('unlinked history stays readable without inferring an experiment or a result', () => {
  const items = processItems(snapshot([
    { role: 'original', at: 200, text: 'case 2 started' },
    { role: 'original', at: 250, text: 'case 2 passed' },
    { role: 'candidate', at: 300, text: 'case 2 started' },
    { role: 'service', at: 400, text: 'service failed', trace: { stage: 'failed' } },
  ]));
  assert.equal(items.length, 3);
  assert.equal(items[0].caseNo, undefined);
  assert.equal(items[0].state, 'recorded');
  assert.match(processText(items[0]), /case 2 passed/);
  assert.equal(items[2].state, 'error');
  assert.equal(executionTotals(items).size, 0);
});
