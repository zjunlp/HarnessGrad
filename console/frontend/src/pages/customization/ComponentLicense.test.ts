import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { ComponentLicense } from '../../../../../customization/src/registry-contract';

const { module: { LicenseRecord } } = await runnerImport<typeof import('./ComponentLicense')>(
  fileURLToPath(new URL('./ComponentLicense.tsx', import.meta.url)), {
    plugins: [{
      name: 'license-review-ssr',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
      },
    }],
  },
);

function render(changes: Partial<ComponentLicense> = {}) {
  const data: ComponentLicense = {
    origin: { id: 'plugin', version: 'local', upstreamVersion: 'v3', source: 'example/fixture' },
    target: 'a'.repeat(64), sha256: 'b'.repeat(64), canReview: true,
    declarations: { 'SKILL.md': 'Custom terms' }, notices: { LICENSE: '<b>Original text</b>' },
    allowedUses: ['trial'], restrictedUses: ['public'], ...changes,
  };
  return renderToStaticMarkup(createElement(LicenseRecord, { data, path: '/fixture', onSaved() {} }));
}

test('review shows the version, literal notices, known limits and effective scope separately from the record', () => {
  const html = render({ review: { at: 1, basis: 'Initial evidence', uses: ['trial', 'self'] } });
  for (const text of ['example/fixture', 'v3', 'b'.repeat(64), 'Custom terms', '&lt;b&gt;Original text&lt;/b&gt;',
    'Restricted uses · Public release', 'Initial evidence', 'Recorded uses · Isolated trial, Personal selection or download',
    'Current source permissions · Isolated trial</strong>', 'Save license review']) assert.ok(html.includes(text), text);
  assert.match(html, /<input type="checkbox" disabled=""\/>Public release/);
});

test('an adapted file shows its original, target and terms for this source', () => {
  const html = render({ adapted: true, files: [
    { path: 'upstream/map.tsv', target: 'assets/local-map.tsv', adapted: true, sha256: 'a'.repeat(64) },
  ], review: { at: 1, basis: 'Publisher grant', uses: ['trial', 'self', 'project'],
    adaptationUses: ['self'], conditions: 'Retain attribution' } });
  assert.match(html, /upstream\/map.tsv → assets\/local-map.tsv.*adapted/);
  assert.match(html, /Allowed adaptations · Personal selection or download<.*Conditions · Retain attribution/);
  assert.match(html, /Terms also cover adaptations for/);
  assert.doesNotMatch(render({ adaptationRestricted: true }), /Terms also cover adaptations for/);
});

test('pending, denied and non-reviewable versions remain distinct', () => {
  const attached = render({ attachedTerms: ['LICENSE'] });
  assert.match(attached, /The review cites LICENSE/);
  assert.doesNotMatch(attached, /<textarea[^>]*required|<button[^>]*disabled/);
  assert.match(render(), /<button[^>]*disabled/);
  assert.match(render(), /License pending review/);
  const denied = render({ review: { at: 1, basis: 'Withdrawn', uses: [] }, allowedUses: [] });
  assert.match(denied, /Current source permissions · None/);
  assert.match(denied, /prohibit all uses/);
  assert.doesNotMatch(denied, /License pending review|checked=""/);
  const fixed = render({ canReview: false, notices: {}, restrictedUses: ['self', 'project', 'public'] });
  assert.match(fixed, /No license file attached/);
  assert.doesNotMatch(fixed, /<textarea|Save license review/);
});

test('conflicting declarations preserve use-specific review, explicit restrictions and prior evidence', () => {
  const conflict = {
    origin: { id: 'plugin', version: 'v4', license: 'CONFLICT', licensePending: true as const },
    declarations: { provider1: 'MIT', provider2: 'Apache-2.0' },
  };
  const pending = render({ ...conflict, attachedTerms: ['LICENSE'], restrictedUses: [] });
  assert.match(pending, /MIT.*Apache-2.0.*License declarations conflict/);
  assert.match(pending, /The review cites LICENSE/);
  assert.doesNotMatch(pending, /<input[^>]*disabled|<button[^>]*disabled|<textarea[^>]*required/);
  const limited = render({ ...conflict, declarations: { ...conflict.declarations, upstream: 'No-Redistribution' },
    restrictedUses: ['project', 'public'], notices: {} });
  assert.match(limited, /<input type="checkbox"\/>Personal selection or download/);
  assert.match(limited, /<input type="checkbox" disabled=""\/>Project sharing/);
  assert.match(limited, /<textarea[^>]*required/);
  const reviewed = render({ ...conflict, restrictedUses: [], allowedUses: ['trial', 'self'],
    review: { at: 1, basis: 'Permission from author', uses: ['trial', 'self'] } });
  assert.match(reviewed, /Permission from author.*Current source permissions · Isolated trial, Personal selection or download/);
  assert.match(reviewed, /Leave blank to reuse the recorded basis/);
  assert.doesNotMatch(reviewed, /<textarea[^>]*required|<button[^>]*disabled|License pending review|unavailable/);
});
