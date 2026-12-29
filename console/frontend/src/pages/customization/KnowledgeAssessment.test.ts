import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { KnowledgeItem } from '../../../../../customization/src/knowledge-contract';

const { module: { KnowledgeAssessment } } = await runnerImport<typeof import('./KnowledgeAssessment')>(
  fileURLToPath(new URL('./KnowledgeAssessment.tsx', import.meta.url)), {
    plugins: [{
      name: 'knowledge-ssr',
      load(id) {
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
      },
    }],
  },
);

test('method evidence links to project runs, distinguishes actual receipts and retains feedback revisions', () => {
  const item: KnowledgeItem = {
    id: 'method', version: 1, kind: 'method', title: 'Count', body: 'Count rows', basis: 'Example',
    projectId: 'project', runId: 'run', scopeRunId: 'run', author: 'user', shared: false,
    createdAt: 1, updatedAt: 2, applications: 1, state: 'active', script: 'print(len(trial))', authorized: true,
    lastTest: { runId: 'test-b', result: 'mismatch', at: 10, receipt: { observationId: 'result-1' } },
    effectiveness: {
      reasons: [], findings: ['failure'], related: [], feedback: { effective: 0, notApplicable: 0 },
      tests: { pass: 0, mismatch: 1, error: 0 }, uses: { referenced: 0, completed: 1, error: 0 },
      references: ['source-a'],
      observations: [{ operation: 'test', runId: 'test-b', result: 'mismatch', at: 10, receipt: { observationId: 'result-1' } }],
      feedbackHistory: [{ runId: 'test-b', result: 'clear', at: 20, reason: 'New evidence' },
        { runId: 'test-b', result: 'effective', at: 10 }],
    },
  };
  const html = renderToStaticMarkup(createElement(KnowledgeAssessment, { item }));
  assert.match(html, /Runs using this version.*source-a.*Script observations.*test-b.*Mismatch.*result-1/);
  assert.match(html, /Feedback and corrections.*Withdrawn.*New evidence.*Effective/);
  assert.doesNotMatch(html, /Baseline|Candidate|Improved|Regressed|Testing is optional/);
  const untested = { ...item, lastTest: undefined, effectiveness: {
    ...item.effectiveness!, tests: { pass: 0, mismatch: 0, error: 0 }, observations: [],
  } };
  const before = renderToStaticMarkup(createElement(KnowledgeAssessment, { item: untested }));
  assert.match(before, /No tests in this project. Testing is optional/);
});
