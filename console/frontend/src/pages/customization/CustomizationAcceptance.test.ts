import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run, Stage } from '../../../../../customization/contract';
import type { AcceptanceSpace } from '../../../../../customization/src/acceptance-contract';

// Render the actual panel, including collapsed content, without browser preferences.
const { module: { CustomizationAcceptance } } = await runnerImport<typeof import('./CustomizationAcceptance')>(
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
    status: 'unverified', reason: 'Private reason', proofIds: ['P1'],
  }],
  proofs: [{
    id: 'P1', at: 2, kind: 'inspect_research', status: 'uncertain', summary: 'Private observation', conditionIds: ['C1'],
  }],
};

function render(stage: Stage, space: AcceptanceSpace, round?: number) {
  const run: Run = {
    id: 'run', stage, title: 'Fixture', goal: 'Read a source', createdAt: 1, updatedAt: 2, activities: [],
    mode: 'offline', harnessVersion: 'test', planner: 'fake', actor: 'fake',
    sources: [{ id: 'doc', url: 'https://example.org/guide', filename: 'guide.txt', excerpt: 'Guidance', title: 'Guide' }],
    evidence: [{ id: 'saved', kind: 'passage', sourceId: 'doc', at: 1000, title: 'Guide', excerpt: 'Private excerpt' }],
  };
  return renderToStaticMarkup(createElement(CustomizationAcceptance, { run, space, round }));
}

test('live and archived reviews show counts only, including zero submitted opinions', () => {
  const progress = { conditions: 9, cases: 1, proofs: 12, lastKind: 'inspect_research' };
  for (const reviewed of [0, 8]) {
    const space = { ...review, progress: { ...progress, reviewed } };
    for (const html of [render('validating', { ...space, status: 'running' }), render('paused', space, 1)]) {
      assert.match(html, new RegExp('Conditions reviewed ' + reviewed + '/9'));
      assert.match(html, /Evidence records 12/);
      assert.doesNotMatch(html, /Private|Source access|Latest record|Conditions passed|inspect_research/);
    }
  }
  assert.doesNotMatch(render('validating', { ...review, progress }), /Conditions reviewed/);
});

test('reviewers can link the exact saved original and passage in a completed report', () => {
  const linked = { ...review.proofs[0], sourceEvidenceIds: ['saved'] };
  const space = { ...review, proofs: [{ ...linked, id: 'P2', kind: 'inspect_citation' }, linked] };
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
  assert.match(html, /Insufficient evidence/);
  assert.match(html, /Conditions passed 0\/1/);
  assert.doesNotMatch(html, /has no record|text-ok/);
});

test('neither citations nor answer execution stand in for source access during customization', () => {
  const proofs = ['inspect_citation', 'inspect_execution'].map((kind, i) => ({ ...review.proofs[0], id: 'P' + i, kind }));
  for (const linked of [[], proofs]) {
    const html = render('unchanged', { ...review, proofs: linked });
    assert.match(html, /has no record of the main agent reading or downloading/);
    assert.doesNotMatch(html, /text-ok/);
  }
});
