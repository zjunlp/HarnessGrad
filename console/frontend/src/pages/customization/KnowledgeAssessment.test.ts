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

test('method evidence separates first answers from repeats on each side', () => {
  const item: KnowledgeItem = {
    id: 'method', version: 1, kind: 'method', title: 'Count', body: 'Count rows', basis: 'Example',
    projectId: 'project', runId: 'run', scopeRunId: 'run', author: 'user', shared: false,
    createdAt: 1, updatedAt: 2, applications: 1, state: 'active',
    effectiveness: {
      reasons: [], findings: ['repeat_issue'], related: [], feedback: { effective: 0, notApplicable: 0 },
      tests: { pass: 0, mismatch: 0, error: 0 }, uses: { referenced: 1, completed: 0, error: 0 },
      tasks: { runs: 1, total: 1, original: 0, candidate: 1, improved: 1, regressed: 0,
        repeats: { original: { pass: 3, fail: 0, uncertain: 0, invalid: 0 },
          candidate: { pass: 0, fail: 2, uncertain: 1, invalid: 1 } } },
    },
  };
  const html = renderToStaticMarkup(createElement(KnowledgeAssessment, { item }));
  assert.match(html, /Check repeat results.*Candidate first answers passed 1\/1.*Improved 1/);
  assert.match(html, /Baseline repeats.*Passed 3.*Candidate repeats.*Failed 2.*Unverified 1.*Invalid 1/);
});
