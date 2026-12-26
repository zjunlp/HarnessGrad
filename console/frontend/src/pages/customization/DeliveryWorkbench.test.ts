import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run } from '../../../../../customization/contract';
import type { DeliveryEvaluation } from '../../../../../customization/src/delivery-field';

const trial: DeliveryEvaluation = {
  version: 1, reuse: 'trial', replacement: 'undecided', passed: 1, failed: 0,
  unverified: 2, missing: 0, ready: 1, reviewed: 2, hold: 0, open: 0, repeats: 0, original: 0,
};

const archiveSha256 = 'a'.repeat(64);
const other = 'b'.repeat(64);
const mixed: DeliveryEvaluation & { sha256: string } = {
  ...trial, sha256: archiveSha256, replacement: 'split', reuse: 'undecided', failed: 1, missing: 3, hold: 1, open: 3,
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
  original: { state: 'stopped', evaluation: { ...mixed, originalReuse: 'use', replacement: 'undecided' } },
  avoid: { state: 'stopped', evaluation: { ...mixed, originalReuse: 'avoid', replacement: 'undecided' } },
  clean: { state: 'stopped', evaluation: { ...trial, sha256: archiveSha256, unverified: 0, reviewed: 0, repeats: 2 } },
  paired: { state: 'stopped', evaluation: {
    ...trial, sha256: archiveSha256, original: 2, replacement: 'replace', reviewedPairs: 1, reuse: 'undecided',
  } },
  blocked: { state: 'unavailable', code: 'blocked' },
  outboundBlocked: { state: 'unavailable', code: 'outbound_blocked' },
  multiScoped: { state: 'stopped', evaluation: {
    ...trial,
    sha256: archiveSha256,
    reuse: 'multiple' as const,
    originalReuse: 'multiple' as const,
    replacement: 'multiple' as const,
    reuseChoices: [
      { findingId: 'F-1', side: 'candidate' as const, action: 'use' as const, condition: 'Short CSV files', validity: 'valid' as const },
      { findingId: 'F-2', side: 'candidate' as const, action: 'avoid' as const, condition: 'Encrypted PDFs', validity: 'valid' as const },
      { findingId: 'F-3', side: 'original' as const, action: 'use' as const, condition: 'Legacy sheets', validity: 'valid' as const },
      { findingId: 'F-4', side: 'original' as const, action: 'trial' as const, condition: 'Mixed batches', validity: 'invalidated' as const },
    ],
    replacementChoices: [
      { findingId: 'F-5', action: 'replace' as const, condition: 'Short CSV files', validity: 'valid' as const },
      { findingId: 'F-6', action: 'retain' as const, condition: 'Encrypted PDFs', validity: 'valid' as const },
    ],
  } },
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

test('opening an installed trial distinguishes review from first-attempt passes and the replacement decision', () => {
  const html = render('trial');
  assert.match(html, /aria-describedby="workbench-version"/);
  assert.match(html, /Candidate version 1 · Limited trial only · Replacement undecided/);
  assert.match(html, /Across 3 first attempts, 1 passed, 0 failed, 2 unverified/);
  assert.match(html, /recommended 3 for use/);
  assert.match(html, /2 unverified submissions cleared by the reviewer/);
  assert.match(html, /original was not tested/);
  assert.match(html, /acceptance report for conditions/);
});

test('current answer settings and unverified history are distinguished before opening a workbench', () => {
  const html = render('changed');
  assert.match(html, /Answer settings changed.*Previous advice/);
  assert.match(html, /tested-model · Thinking high[^]*current-model · Thinking default[^]*Different endpoint/);
  assert.match(html, /Limited trial only/);
  assert.match(render('unknown'), /could not be fully verified[^]*Endpoint unverified/);
});

test('review-assisted comparisons remain distinct from a recommendation for future tasks', () => {
  const html = render('paired');
  assert.match(html, /Future use undecided · Switch to candidate/);
  assert.match(html, /1 comparison that required reviewer checks/);
  assert.doesNotMatch(html, /not tested|Limited trial/);
});

test('legacy archives and mismatched receipts never inherit another package’s use advice', () => {
  for (const key of ['legacy', 'previous', 'unrelated'] as const) {
    assert.doesNotMatch(render(key), /workbench-version|Limited trial|Replacement undecided|data-advice-risks/);
  }
  assert.match(render('previous'), /Stop previous workbench/);
});

test('the installed package flags only risks for versions recommended for future tasks', async () => {
  const html = render('mixed');
  assert.match(html, /Use by circumstance[^]*data-advice-risks[^]*Candidate first answers · 1 failed, 2 unverified, 3 missing/);
  assert.match(html, /Candidate repeats · 4 failed, 5 unverified, 6 missing/);
  assert.match(html, /Starting version \(all attempts\) · 7 failed, 8 unverified, 9 missing/);
  const original = render('original');
  assert.match(original, /Starting version · Conditional use[^]*data-advice-risks[^]*7 failed/);
  assert.doesNotMatch(original, /Candidate repeats ·|Candidate first answers ·/);
  for (const id of ['avoid', 'clean'] as const) assert.doesNotMatch(render(id), /data-advice-risks/);
  assert.match(render('trial'), /Candidate first answers · 2 unverified<\/span>/);
  const zh = render('mixed', (await importView('zh')).module.DeliveryWorkbench);
  assert.match(zh, /候选版复测 · 未通过 4 项，未核实 5 项，缺测 6 项/);
  assert.match(zh, /起始版合计 · 未通过 7 项，未核实 8 项，缺测 9 项/);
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
  assert.match(render('blocked'), /Launch is blocked by an active material revocation or failed required supplemental check/);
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
    decision: 'adopt',
    restricted: true,
    operationPermissions: { isolatedUse: true, selfDownload: true, reportDownload: true },
    opinions: [{ id: 'F-1', author: 'reviewer', purpose: 'reuse', action: 'use', condition: 'Short CSV files' }],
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

    // Mismatched SHA-256 must be rejected before download completes.
    globalThis.fetch = (async () => new Response(payload, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'X-HarnessGrad-SHA256': 'f'.repeat(64),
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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the workbench shows conditional advice when publication is blocked', () => {
  const blockedPub = render('multiScoped', DeliveryWorkbench, {
    downloadUrl: undefined,
    publicationBlocked: { at: 10, reason: 'Blocked by user', by: 'user' },
    operationPermissions: {
      isolatedUse: { allowed: true },
      selfDownload: { allowed: false, reason: 'Blocked by user', code: 'blocked' },
      reportDownload: { allowed: true },
      selectForProject: { allowed: true },
      shareProject: { allowed: false, reason: 'Blocked by user', code: 'blocked' },
      releasePublic: { allowed: false, reason: 'Blocked by user', code: 'blocked' },
      regrade: { allowed: true },
      useAsBaselineAuto: { allowed: true },
      useAsBaselineExplicit: { allowed: true },
    },
  });
  assert.match(blockedPub, /Open workbench/);
  assert.match(blockedPub, /Multiple conditional recommendations · Multiple conditional replacement views/);
  assert.match(blockedPub, /Candidate \(Short CSV files\) · Conditional use/);
  assert.match(blockedPub, /Candidate \(Encrypted PDFs\) · Hold off on use/);
  assert.match(blockedPub, /Starting version \(Legacy sheets\) · Conditional use/);
  assert.match(blockedPub, /Replacement \(Short CSV files\) · Switch to candidate/);
  assert.match(blockedPub, /Replacement \(Encrypted PDFs\) · Keep original/);
  assert.doesNotMatch(blockedPub, /Mixed batches/);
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
      regrade: { allowed: false, reason: 'Material revoked', code: 'revoked' },
      useAsBaselineAuto: { allowed: false, reason: 'Material revoked', code: 'blocked' },
      useAsBaselineExplicit: { allowed: false, reason: 'Material revoked', code: 'blocked' },
    },
  });
  assert.equal(revoked, '');
});
