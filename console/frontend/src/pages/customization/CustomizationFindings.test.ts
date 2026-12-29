import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run } from '../../../../../customization/contract';

const { module: { ResearchLinks } } = await runnerImport<typeof import('./CustomizationFindings')>(
  fileURLToPath(new URL('./CustomizationFindings.tsx', import.meta.url)), {
    plugins: [{
      name: 'test-language',
      load(id) {
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
      },
    }],
  },
);

const run: Run = {
  id: 'run A', stage: 'unchanged', title: 'Fixture', goal: 'Check units', createdAt: 1, updatedAt: 2, activities: [],
  mode: 'offline', harnessVersion: 'test', planner: 'fake', actor: 'fake',
  evidence: [
    { id: 'guide', kind: 'document', at: 1, title: 'Manual', excerpt: 'Old guidance', sourceId: 'doc' },
    { id: 'result', kind: 'analysis', at: 2, title: 'New measurement', excerpt: '42', code: 'print(42)',
      receipt: { runId: 'run A', phase: 'review', actor: 'researcher', delegatedBy: 'reviewer',
        tool: 'analyze_python', status: 'succeeded' },
      outputs: [{ id: 'out', name: 'empty.txt', bytes: 0, sha256: 'digest' }] },
  ],
  sources: [{ id: 'doc', url: 'https://example.org/doc', title: 'Manual', excerpt: 'Old guidance', filename: 'doc.txt' }],
  findings: [
    { id: 'A', at: 1, claim: 'Read in inches', evidenceId: 'guide', relation: 'supports', rationale: 'Old spec' },
    { id: 'B', at: 2, claim: 'Read in cm', evidenceId: 'result', relation: 'supports', supersedes: 'A', rationale: 'Units changed' },
    { id: 'C', at: 3, claim: 'Read in cm', evidenceId: 'result', relation: 'contradicts', rationale: 'Calibration required' },
    { id: 'D', at: 4, claim: 'Read in cm?', relation: 'gap', rationale: 'Unrelated question' },
  ],
};

test('a case links criteria and conditions to saved originals, corrections, opposing findings and exact calculations', () => {
  const html = renderToStaticMarkup(createElement(ResearchLinks, { run, check: {
    conditions: ['Hardware version 2'], doubts: ['Check firmware'],
    trialMaterials: { evidenceIds: ['guide'], criterionEvidence: [{ criterion: 'Q1', evidenceIds: ['guide'] }] },
  } }));
  for (const part of ['Hardware version 2', 'Check firmware', 'Criterion · Q1', 'Old spec', 'Replaced by #2',
    'Units changed', 'Calibration required', 'Counterevidence', 'Researcher for reviewer', 'print(42)', 'empty.txt · 0 B',
    '/api/customization/runs/run%20A/sources/doc', '/api/customization/runs/run%20A/research-outputs/result/out']) {
    assert.ok(html.includes(part), part);
  }
  assert.doesNotMatch(html, /Unrelated question/);
});

test('an opinion can cite a finding or a document in this run, never a same-named original in a different run', () => {
  for (const id of ['A', 'doc']) {
    const local = renderToStaticMarkup(createElement(ResearchLinks, { run, originalRefs: [{ kind: 'source', id }] }));
    assert.match(local, /Units changed/);
    const external = renderToStaticMarkup(createElement(ResearchLinks, {
      run, originalRefs: [{ kind: 'source', id, sourceRunId: 'other' }],
    }));
    assert.equal(external, '');
  }
});
