import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run, Stage } from '../../../../../customization/contract';
import type { AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';

// Render the actual panel, including collapsed content, without browser preferences.
const { module: { AcceptanceProgress, CustomizationAcceptance } } = await runnerImport<typeof import('./CustomizationAcceptance')>(
  fileURLToPath(new URL('./CustomizationAcceptance.tsx', import.meta.url)), {
    plugins: [{
      name: 'test-language',
      load(id) {
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
      },
    }],
  },
);

const review: AcceptanceSpace = {
  id: 'review', candidate: 1, startedAt: 1, updatedAt: 2, status: 'completed', cases: [], notes: [],
  summary: 'Private summary',
  conditions: [{
    id: 'C1', kind: 'research', requirement: 'Private goal', description: 'Private condition', method: 'Private method',
    status: 'unverified', reason: 'Private reason', stopReason: 'Private stopping reason', proofIds: ['P1'],
  }],
  proofs: [{
    id: 'P1', at: 2, kind: 'inspect_research', authorActivity: true, status: 'uncertain',
    summary: 'Private observation', conditionIds: ['C1'],
  }],
};

function render(stage: Stage, space: AcceptanceSpace, round?: number, standalone = false) {
  const run: Run = {
    id: 'run', stage, title: 'Fixture', goal: 'Read a source', createdAt: 1, updatedAt: 2, activities: [],
    mode: 'offline', harnessVersion: 'test', planner: 'fake', actor: 'fake',
    sources: [{ id: 'doc', url: 'https://example.org/guide', filename: 'guide.txt', excerpt: 'Guidance', title: 'Guide' }],
    evidence: [{ id: 'saved', kind: 'passage', sourceId: 'doc', at: 1000, title: 'Guide', excerpt: 'Private excerpt' }],
  };
  return renderToStaticMarkup(createElement(CustomizationAcceptance, { run, space, round, standalone }));
}

test('live and archived reviews show counts and the latest check type without private text', () => {
  const progress = { conditions: 9, cases: 3, proofs: 12, lastKind: 'inspect_research',
    reviewedCases: 2, rejectedDrafts: 4, executedCases: 2, gradedCases: 1 };
  for (const reviewed of [0, 8]) {
    const space = { ...review, progress: { ...progress, reviewed } };
    for (const html of [render('validating', { ...space, status: 'running' }), render('paused', space, 1)]) {
      assert.match(html, new RegExp('Conditions reviewed ' + reviewed + '/9'));
      assert.match(html, /Evidence records 12/);
      assert.match(html, /Case review passed 2/);
      assert.match(html, /Drafts returned 4/);
      assert.match(html, /Answers received 2/);
      assert.match(html, /Cases graded 1/);
      assert.match(html, /Latest check \/ Source access by the main agent/);
      assert.doesNotMatch(html, /Private|Conditions passed|inspect_research/);
    }
  }
  assert.doesNotMatch(render('validating', { ...review, progress }), /Conditions reviewed/);
});

test('private progress distinguishes the two versions without disclosing individual results', () => {
  const progress = { conditions: 9, cases: 3, proofs: 12, answers: { original: 1, candidate: 2 }, executedCases: 2 };
  const html = render('validating', { ...review, status: 'running', progress });
  assert.match(html, /First answers received · Baseline 1 · Revision 1 received 2/);
  assert.doesNotMatch(html, /Private|Conditions passed|Answers received 2/);
  const baseline = render('validating', { ...review, candidate: 0, status: 'running',
    casePlan: { rationale: 'Private', items: [], progress: { planned: 1, measured: 1, remaining: 0,
      plannedCalls: 3, plannedRepeats: 2, measuredRepeats: 1, observedRepeats: 2 } },
    progress: { ...progress, answers: { original: 1, candidate: 0 } } });
  assert.match(baseline, /First answers received · Baseline 1/);
  assert.match(baseline, /Same-input repeats 2/);
  assert.doesNotMatch(baseline, /Revision 0/);
});

test('ungraded sealed answers and unfinished reserved cases remain separate from verified cases', () => {
  const progress = { conditions: 5, cases: 4, proofs: 1, pendingReviews: 2, sealedCases: 1, gradedCases: 1 };
  for (const stage of ['validating', 'paused', 'unchanged'] as const) {
    const html = render(stage, { ...review, progress });
    assert.match(html, /Reserved cases awaiting review 2/);
    assert.match(html, /Answers sealed pending grading 1/);
    assert.match(html, /Cases graded 1/);
    if (stage !== 'unchanged') assert.doesNotMatch(html, /Private|Conditions passed|text-ok/);
  }
  assert.doesNotMatch(render('validating', { ...review, progress: { ...progress, sealedCases: 0, pendingReviews: 0 } }),
    /Answers sealed|Reserved cases awaiting/);
});

test('a condition out of scope is neither passed nor awaiting verification', () => {
  const skipped = { ...review.conditions[0], status: 'not_applicable' as const, kind: 'artifact' as const, artifactScope: 'new' as const };
  const html = render('unchanged', { ...review, conditions: [skipped] });
  assert.match(html, /Not applicable 1/);
  assert.match(html, /Only new or changed components/);
  assert.doesNotMatch(html, /Conditions passed|Unresolved|0\/0|text-ok/);
  assert.doesNotMatch(render('paused', { ...review, conditions: [skipped] }), /Not applicable|Only new or changed/);
});

test('compact progress hides private fields and disappears when a review is released', () => {
  const run: Run = {
    id: 'run', stage: 'validating', title: 'Fixture', goal: 'Read', createdAt: 1, updatedAt: 2, activities: [],
    mode: 'offline', harnessVersion: 'test', planner: 'fake', actor: 'fake',
    acceptance: { ...review, status: 'running',
      progress: { conditions: 4, cases: 2, reviewed: 0, proofs: 3, gradedCases: 1, lastKind: 'Private kind' } },
  };
  const html = renderToStaticMarkup(createElement(AcceptanceProgress, { run }));
  assert.match(html, /Conditions reviewed 0\/4/);
  assert.match(html, /Cases graded 1/);
  assert.doesNotMatch(html, /Private/);
  assert.equal(renderToStaticMarkup(createElement(AcceptanceProgress, { run: { ...run, stage: 'ready' } })), '');
});

test('the standalone report starts expanded, with design revisions and a lazy check link after release', () => {
  const space: AcceptanceSpace = {
    ...review,
    proofs: [{ ...review.proofs[0], kind: 'verify_python', hasCheck: true, detail: 'Raw output' }],
    cases: [{ id: 'T1', purpose: 'Private task', conditionIds: ['C1'], draft: { input: { prompt: 'Raw draft' } },
      rejections: [{ stage: 'review', reason: 'Private revision' }, { stage: 'input' }] }],
  };
  const html = render('ready', space, undefined, true);
  assert.match(html, /^<details[^>]*open=""/);
  assert.match(html, /Case design and revisions/);
  assert.match(html, /Private revision/);
  assert.match(html, /Details unavailable/);
  assert.match(html, /Check and output/);
  assert.doesNotMatch(html, /Raw|Expected stdout/);
  assert.doesNotMatch(render('paused', space, 1), /Private|Raw|Check and output|Case design and revisions/);
});

test('reviewers can link the exact saved original and passage in a completed report', () => {
  const linked = { ...review.proofs[0], sourceEvidenceIds: ['saved'] };
  const space = { ...review, proofs: [{ ...linked, id: 'P2', kind: 'inspect_citation', authorActivity: undefined }, linked] };
  const html = render('ready', space);
  assert.match(html, /https:\/\/example.org\/guide/);
  assert.match(html, /runs\/run\/sources\/doc/);
  assert.equal(html.match(/Passage read/g)?.length, 1);
  assert.match(html, /Other review records/);
  assert.doesNotMatch(html, /Private excerpt/);
  assert.doesNotMatch(render('validating', space), /Private excerpt|guide.txt/);
});

test('a read-only source access record leaves the condition verdict to the reviewer', () => {
  const html = render('ready', review);
  assert.match(html, /Source access during customization/);
  assert.match(html, /Source access by the main agent/);
  assert.match(html, /Inspected by reviewer/);
  assert.match(html, /Unverified/);
  assert.match(html, /Conditions passed 0\/1/);
  assert.doesNotMatch(html, /does not confirm|text-ok/);
});

test('a missing verdict is distinct from a check with no evidence', () => {
  const space: AcceptanceSpace = { ...review, conditions: [{ ...review.conditions[0], status: 'missing' }] };
  assert.match(render('ready', space), /No verdict/);
  assert.doesNotMatch(render('ready', space), /Not checked/);
});

test('stopping further tests does not change the condition verdict or replace its explanation', () => {
  for (const status of ['passed', 'unverified'] as const) {
    const condition = { ...review.conditions[0], kind: 'behavior' as const, status };
    const html = render('ready', { ...review, conditions: [condition], proofs: [] });
    assert.match(html, status === 'passed' ? /Conditions passed 1\/1/ : /Conditions passed 0\/1/);
    assert.match(html, /Private reason/);
    assert.match(html, /Why testing stopped<\/span>Private stopping reason/);
  }
});

test('source access depends on recorded author activity across inspection tools', () => {
  const catalog = { ...review.proofs[0], kind: 'inspect_component' };
  assert.doesNotMatch(render('unchanged', { ...review, proofs: [catalog] }), /does not confirm/);
  const proofs = ['inspect_citation', 'inspect_execution', 'inspect_research'].map((kind, i) =>
    ({ ...review.proofs[0], id: 'P' + i, kind, authorActivity: undefined }));
  for (const linked of [[], proofs]) {
    const html = render('unchanged', { ...review, proofs: linked });
    assert.match(html, /does not confirm that the main agent accessed the source/);
    assert.doesNotMatch(html, /text-ok/);
  }
});
