import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run } from '../../../../../customization/contract';
import type { DeliveryEvaluation } from '../../../../../customization/src/delivery-field';

const trial: DeliveryEvaluation = {
  version: 1, passed: 1, failed: 0,
  unverified: 2, missing: 0, repeats: 0, original: 0,
};

const archiveSha256 = 'a'.repeat(64);
const other = 'b'.repeat(64);
const mixed: DeliveryEvaluation & { sha256: string } = {
  ...trial, sha256: archiveSha256, failed: 1, missing: 3, excluded: 2,
  repeats: 15, repeatFailed: 4, repeatUnverified: 5, repeatMissing: 6,
  original: 25, originalFailed: 7, originalUnverified: 8, originalMissing: 9,
};
const sidebars = [{ key: 'cadcraft@1.2.1', title: 'CAD', digest: other }];
const statuses = {
  bound: { state: 'stopped', sidebars, suggested: other },
  missing: { state: 'stopped', sidebars: [], suggested: other },
  starting: { state: 'starting', sidebars, active: { sha256: archiveSha256, disk: 'verified' }, sidebar: other, direct: true },
  trial: { state: 'stopped', evaluation: { ...trial, sha256: archiveSha256 } },
  changed: { state: 'stopped', comparison: { tested: { model: 'tested-model', thinking: 'high', wire: 'openai-responses' },
    current: { model: 'current-model', thinking: 'default', wire: 'openai-responses' }, endpoint: 'changed', status: 'changed' },
    evaluation: { ...trial, sha256: archiveSha256, historical: 'changed' } },
  unknown: { state: 'stopped', comparison: { tested: { model: 'old-model' }, current: { model: 'old-model' },
    endpoint: 'unknown', status: 'unknown' } },
  previous: { state: 'running', active: { sha256: other }, evaluation: { ...trial, sha256: archiveSha256 } },
  unrelated: { state: 'stopped', evaluation: { ...trial, sha256: other } },
  legacy: { state: 'stopped' },
  mixed: { state: 'stopped', evaluation: mixed },
  blocked: { state: 'unavailable', code: 'blocked' },
  outboundBlocked: { state: 'unavailable', code: 'outbound_blocked' },
};

const importView = (language: 'en' | 'zh') => runnerImport<typeof import('./DeliveryWorkbench')>(
  fileURLToPath(new URL('./DeliveryWorkbench.tsx', import.meta.url)), {
    plugins: [{
      name: 'delivery-ssr',
      load(id) {
        if (id.endsWith('/core/preferences.tsx')) return language === 'zh'
          ? 'export const useI18n = () => ({ language: "zh", t: (_, zh) => zh });'
          : 'export const useI18n = () => ({ language: "en", t: en => en });';
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/resources.ts')) return `
          const statuses = ${JSON.stringify(statuses)};
          export const usePollingResource = path => ({ data: statuses[path.split('/').at(-2)] });
        `;
        if (id.endsWith('/DeliveryTryout.tsx')) return 'export const DeliveryTryout = () => null;';
      },
    }],
  },
);

const { module: { DeliveryWorkbench } } = await importView('en');

function render(id: keyof typeof statuses, View = DeliveryWorkbench, overrides: Partial<Run> = {}) {
  const pass = { status: 'pass' as const, detail: 'Verified' };
  const run: Run = {
    id, stage: 'ready', harness: 'codex', downloadUrl: '/api/customization/delivery',
    title: 'Example', goal: 'Example', mode: 'offline', createdAt: 1, updatedAt: 2, activities: [],
    harnessVersion: 'test', planner: 'fixture', actor: 'fixture',
    delivery: { archiveSha256, status: 'ready', report: {
      archiveSha256, format: 'lightweight', target: { harness: 'codex', version: 'test', platform: 'linux', arch: 'x64' },
      entries: [], formats: [], build: pass, install: pass, remove: pass, permissions: pass, tools: pass, task: pass, terminal: pass,
    } },
    ...overrides,
  };
  return renderToStaticMarkup(createElement(View, { run }));
}

test('the workbench shows actual outcomes and distinguishes sides not tested', () => {
  const html = render('trial');
  assert.match(html, /aria-describedby="workbench-version"/);
  assert.match(html, /Tested candidate 1/);
  assert.match(html, /First scored answers · Total 3, 1 passed, 0 failed, 2 unverified, 0 missing/);
  assert.match(html, /Starting version .all attempts. · Not tested/);
  assert.doesNotMatch(html, /recommended|Switch to/);
});

test('current answer settings and unverified history are distinguished before opening a workbench', () => {
  const html = render('changed');
  assert.match(html, /Answer settings changed.*Previous results/);
  assert.match(html, /tested-model · Thinking high[^]*current-model · Thinking default[^]*Different endpoint/);
  assert.match(html, /First scored answers/);
  assert.match(render('unknown'), /could not be fully verified[^]*Endpoint unverified/);
});

test('legacy archives and mismatched receipts never inherit another package’s measurement counts', () => {
  for (const key of ['legacy', 'previous', 'unrelated'] as const) {
    assert.doesNotMatch(render(key), /workbench-version/);
  }
  assert.match(render('previous'), /Stop previous workbench/);
});

test('the installed package reports failures, missing and inapplicable results across all tested versions', async () => {
  const html = render('mixed');
  assert.match(html, /First scored answers · Total 7, 1 passed, 1 failed, 2 unverified, 3 missing/);
  assert.match(html, /Candidate repeats · Total 15, 0 passed, 4 failed, 5 unverified, 6 missing/);
  assert.match(html, /Starting version .all attempts. · Total 25, 1 passed, 7 failed, 8 unverified, 9 missing/);
  assert.match(html, /Not applicable 2/);
  const zh = render('mixed', (await importView('zh')).module.DeliveryWorkbench);
  assert.match(zh, /候选版复测 · 共 15 项，通过 0 项，未通过 4 项，未核实 5 项，缺测 6 项/);
  assert.match(zh, /起始版合计 · 共 25 项，通过 1 项，未通过 7 项，未核实 8 项，缺测 9 项/);
});

test('only installed sidebars may be opened and an active deployment locks the selection', () => {
  assert.match(render('bound'), /<option value="b{64}" selected="">CAD/)
  assert.match(render('starting'), /<select[^>]*disabled/)
  assert.match(render('starting'), /<input[^>]*checked/)
  assert.match(render('missing'), /Package unavailable/)
  assert.match(render('missing'), /btn--primary[^>]*disabled/)
  assert.doesNotMatch(render('legacy'), /Domain sidebar/)
})

test('the workbench distinguishes material restrictions from network restrictions', () => {
  assert.match(render('blocked'), /Launch is blocked by an active material revocation/);
  assert.match(render('outboundBlocked'), /Current outbound policy prohibits sending requests to the remote answer model/);
});

test('verified downloads require matching bytes and preserve scope and format', async () => {
  const { module: { fetchVerifiedDownload } } = await runnerImport<typeof import('./DeliveryReport')>(
    fileURLToPath(new URL('./DeliveryReport.tsx', import.meta.url)), {
      plugins: [{
        name: 'delivery-report-test',
        resolveId(id) { if (id.endsWith('.css')) return '\0test-css'; },
        load(id) {
          if (id === '\0test-css') return 'export {};';
          if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
          if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        },
      }],
    },
  );
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const payload = new TextEncoder().encode('PK-fake-standalone-zip');
  const digest = Array.from(sha256(payload)).map(b => b.toString(16).padStart(2, '0')).join('');
  const scope = {
    verification: 'integrity-only', lightweightSha256: '1'.repeat(64),
    restricted: true,
    operationPermissions: { isolatedUse: true, selfDownload: true, reportDownload: true },
    opinions: [{ id: 'F-1', author: 'reviewer', purpose: 'reuse', notices: ['Limited references'], action: 'use', condition: 'Short CSV files' }],
    limitations: ['No remote access'],
  };
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(payload, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'X-HarnessGrad-SHA256': digest,
        'X-HarnessGrad-Scope': encodeURIComponent(JSON.stringify(scope)),
        'X-HarnessGrad-Delivery-Format': 'standalone',
        'Content-Disposition': 'attachment; filename="bundle-standalone.zip"',
      },
    })) as typeof fetch;
    const verified = await fetchVerifiedDownload(
      '/api/customization/runs/r1/download?format=standalone',
      'standalone',
      'fallback.zip',
    );
    assert.equal(verified.sha256, digest);
    assert.deepEqual(verified.scope, scope);
    assert.equal(verified.format, 'standalone');
    assert.equal(verified.filename, 'bundle-standalone.zip');
    await assert.rejects(fetchVerifiedDownload('/download', 'environment', 'test.zip'), /交付格式/);
    await assert.rejects(fetchVerifiedDownload('/download', 'standalone', 'test.zip', '2'.repeat(64)), /原包摘要/);

    // Mismatched SHA-256 must be rejected before download completes.
    globalThis.fetch = (async () => new Response(payload, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'X-HarnessGrad-SHA256': 'f'.repeat(64),
        'X-HarnessGrad-Delivery-Format': 'environment',
      },
    })) as typeof fetch;
    await assert.rejects(
      fetchVerifiedDownload('/api/customization/runs/r1/download?format=environment', 'environment', 'fallback.zip'),
      /SHA-256/,
    );

    // Missing X-HarnessGrad-SHA256 on ZIP format must be rejected.
    globalThis.fetch = (async () => new Response(payload, {
      status: 200,
      headers: { 'Content-Type': 'application/zip' },
    })) as typeof fetch;
    await assert.rejects(
      fetchVerifiedDownload('/api/customization/runs/r1/download?format=lightweight', 'lightweight', 'fallback.zip'),
      /X-HarnessGrad-SHA256/,
    );
    await assert.rejects(fetchVerifiedDownload('/download', 'report', 'test.json'), /X-HarnessGrad-SHA256/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the workbench shows the measured results when publication is blocked', () => {
  const blockedPub = render('mixed', DeliveryWorkbench, {
    downloadUrl: undefined,
    publicationBlocked: { at: 10, reason: 'Blocked by user', by: 'user' },
    operationPermissions: {
      isolatedUse: { allowed: true },
      selfDownload: { allowed: false, reason: 'Blocked by user', code: 'blocked' },
      reportDownload: { allowed: true },
      selectForProject: { allowed: true },
      shareProject: { allowed: false, reason: 'Blocked by user', code: 'blocked' },
      releasePublic: { allowed: false, reason: 'Blocked by user', code: 'blocked' },
      useAsBaselineAuto: { allowed: true },
      useAsBaselineExplicit: { allowed: true },
    },
  });
  assert.match(blockedPub, /Open workbench/);
  assert.match(blockedPub, /Tested candidate 1[^]*?First scored answers/);
});

test('revocation disables isolated use even if a download URL remains', () => {
  const revoked = render('trial', DeliveryWorkbench, {
    downloadUrl: '/api/customization/delivery',
    operationPermissions: {
      isolatedUse: { allowed: false, reason: 'Material revoked', code: 'blocked' },
      selfDownload: { allowed: false, reason: 'Material revoked', code: 'blocked' },
      reportDownload: { allowed: true },
      selectForProject: { allowed: false, reason: 'Material revoked', code: 'blocked' },
      shareProject: { allowed: false, reason: 'Material revoked', code: 'blocked' },
      releasePublic: { allowed: false, reason: 'Material revoked', code: 'blocked' },
      useAsBaselineAuto: { allowed: false, reason: 'Material revoked', code: 'blocked' },
      useAsBaselineExplicit: { allowed: false, reason: 'Material revoked', code: 'blocked' },
    },
  });
  assert.equal(revoked, '');
});
