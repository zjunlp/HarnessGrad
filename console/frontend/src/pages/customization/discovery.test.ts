import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { DiscoveryCandidate, DiscoverySettings, Listing } from '../../../../../customization/src/discovery-contract';
import type { RegistryInspection } from '../../../../../customization/src/registry-contract';
import { fromProvider, listingUrl, prepareSources, searchRequest } from './discovery.ts';
import { selectedPaths } from './registryInspection.ts';

test('automatic searches omit providers, leaving slash routing and privacy checks to the server', () => {
  for (const query of ['CSV JSON', 'CSV/JSON', 'owner/repo', 'https://github.com/team/project/tree/main/docs']) {
    assert.deepEqual(searchRequest('  ' + query + ' ', ''), { query });
    for (const provider of ['github', 'skillnet', 'skills-sh']) {
      assert.deepEqual(searchRequest(query, provider), { query, providers: [provider] });
    }
  }
});

test('plugin sources can be turned off without losing either marketplace format or its revision', () => {
  const draft: DiscoverySettings = {
    enabled: [],
    marketplaces: [
      { format: 'codex', repo: ' https://github.com/author/plugins.git/ ', ref: '  ' },
      { format: 'claude', repo: 'team/skills', ref: ' heads/review ' },
    ],
  };
  assert.deepEqual(prepareSources(draft), { enabled: [], marketplaces: [
    { format: 'codex', repo: 'author/plugins' },
    { format: 'claude', repo: 'team/skills', ref: 'heads/review' },
  ] });
  for (const repo of ['', 'author', 'author/..', 'team/repo/path', 'https://token@github.com/org/repo']) {
    assert.equal(prepareSources({ enabled: ['marketplace'], marketplaces: [{ format: 'codex', repo }] }), undefined);
  }
});

test('only paths explicitly checked in the current inspection can be sent to draft import', () => {
  const inspection: RegistryInspection = { source: 'repo', plugins: [], components: [
    { name: 'root', subdir: '', description: 'Root' },
    { name: 'invalid', subdir: 'invalid', description: 'Invalid', problem: 'Missing manifest' },
  ] };
  assert.deepEqual(selectedPaths(inspection, new Set([''])), ['']);
  for (const choices of [[], ['invalid'], ['', 'stale']]) {
    assert.equal(selectedPaths(inspection, new Set(choices)), undefined);
  }
});

const { module: { DiscoveryResults } } = await runnerImport<typeof import('./DiscoveryPanel')>(
  fileURLToPath(new URL('./DiscoveryPanel.tsx', import.meta.url)), {
    plugins: [{
      name: 'discovery-ssr',
      enforce: 'pre',
      resolveId(id) {
        if (id.endsWith('.css')) return '\0test-css';
      },
      load(id) {
        if (id === '\0test-css') return 'export {};';
        if (id.endsWith('/core/navigation.ts')) return 'export const useNavigationGuard = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
      },
    }],
  },
);

test('merged results retain source links and partial errors, metadata cannot be inspected', () => {
  const listing: Listing = { provider: 'github', id: 'demo', url: 'https://github.com/team/demo' };
  const item: DiscoveryCandidate = {
    id: 'first', name: 'Demo', description: 'demo', listing,
    source: { kind: 'github', repo: 'team/demo', subdir: 'example', ref: 'v1' },
    listings: [{ ...listing, license: 'MIT' },
      { provider: 'skills-sh', id: 'sample', url: 'https://skills.sh/team/demo/example', license: 'No-Trial' }],
    signals: { installs: 123, tags: ['data', 'math'], license: 'CONFLICT' },
  };
  const unsafe: Listing = { provider: 'mcp', id: 'server', url: 'javascript:alert(1)' };
  const other = { ...item, id: 'other', listings: [listing] };
  assert.deepEqual(fromProvider([item, other], 'skills-sh'), [item]);
  assert.deepEqual(fromProvider([item, other], 'github'), [item, other]);
  assert.deepEqual(fromProvider([item, other], 'mcp'), []);
  const html = renderToStaticMarkup(createElement(DiscoveryResults, { onInspect() {}, result: {
    providers: [{ provider: 'skillsmp', count: 0, error: 'Provider unavailable' }, { provider: 'github', count: 1 }],
    candidates: [item, { ...item, id: 'second', source: { kind: 'metadata' }, listing: unsafe, listings: [unsafe],
      unavailable: 'No installable component' }],
  } }));
  assert.equal(html.match(/data-discovery-inspect/g)?.length, 1);
  assert.equal(html.match(/href="https:\/\/github\.com\/team\/demo"/g)?.length, 1);
  assert.match(html, /href="https:\/\/skills\.sh\/team\/demo\/example"/);
  assert.match(html, /demo · MIT/);
  assert.match(html, /sample · No-Trial/);
  for (const text of ['Provider unavailable', 'No installable component', 'data, math']) {
    assert.ok(html.includes(text));
  }
  assert.doesNotMatch(html, /javascript:/);
  for (const value of ['http://example.org', 'https://user:pass@example.org', 'invalid']) {
    assert.equal(listingUrl(value), undefined);
  }
});
