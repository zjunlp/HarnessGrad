import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Harness } from '../../../../../customization/contract';
import type { CustomizationSettings } from '../../../../../customization/src/settings-contract';
import { settingsDraft, type SettingsDraft } from './settingsInput.ts';

const { module: { ModelSettingsFields, HarnessTrialFields } } = await runnerImport<typeof import('./CustomizationSettingsFields')>(
  fileURLToPath(new URL('./CustomizationSettingsFields.tsx', import.meta.url)), {
    plugins: [{
      name: 'model-settings-ssr',
      enforce: 'pre',
      resolveId(id) {
        if (id.endsWith('.css')) return '\0test-css';
      },
      load(id) {
        if (id === '\0test-css') return 'export {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
      },
    }],
  },
);

const model = { overridden: true, baseUrl: 'https://example.test/v1', hasKey: true };
const saved: CustomizationSettings = {
  revision: 'fixture',
  planner: { ...model, model: 'gpt-6.2-sol', wireApi: 'openai-responses', thinkingLevel: 'xhigh' },
  grader: { ...model, model: 'gpt-6.2-sol', shared: true, wireApi: 'openai-responses', thinkingLevel: 'xhigh' },
  actor: { ...model, model: 'mimo-v2.6-flash', thinkingLevel: 'on' },
  network: { overridden: false, enabled: false, proxy: '' },
  search: { overridden: false, provider: 'disabled', url: '', workspace: '', engine: '', hasKey: false,
    status: { provider: 'disabled', state: 'off', label: 'Off' } },
  services: [],
};

function render(section: 'planner' | 'actor' | 'grader', harness: Harness, {
  settings = saved, draft = settingsDraft(settings), busy = false,
}: { settings?: CustomizationSettings; draft?: SettingsDraft; busy?: boolean } = {}) {
  const html = renderToStaticMarkup(createElement(ModelSettingsFields, {
    section, harness, draft, saved: settings, busy, change() {}, chooseHarness() {},
  }));
  // SSR uses the native select, so we can inspect both the current value and every option.
  const id = 'customization-settings-' + section + '-thinking-level';
  assert.ok(html.includes('for="' + id + '"'));
  const field = html.match(new RegExp('<select([^>]*id="' + id + '"[^>]*)>(.*?)</select>'));
  assert.ok(field);
  const [, attributes, options] = field;
  const labels = [...options.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map(match => match[1]);
  return { attributes, options, labels, html };
}

test('shared grading shows the selected customization model, independent grading exposes its own fields', () => {
  const draft = settingsDraft(saved);
  draft.planner.model = 'current-planner';
  const shared = renderToStaticMarkup(createElement(ModelSettingsFields, {
    section: 'grader', harness: 'pi', draft, saved, busy: false, change() {}, chooseHarness() {},
  }));
  assert.match(shared, /current-planner/);
  assert.doesNotMatch(shared, /type="password"/);
  draft.grader = { ...draft.grader, shared: false, model: 'mimo-v2.6-flash', wireApi: 'openai-completions', thinkingLevel: 'on' };
  const grader = render('grader', 'pi', { draft });
  assert.deepEqual(grader.labels, ['Default', 'Off', 'On']);
  assert.match(grader.html, /Enter an API key/);
  assert.doesNotMatch(grader.html, /current-planner|leave blank to keep/);
});

test('a live trial is separate from the API test and requires an installed version chosen by the user', () => {
  const trial = (versions: string[], version = '') => renderToStaticMarkup(createElement(HarnessTrialFields, {
    harness: 'codex', versions, version, choose() {}, busy: false, run() {}, running: false,
  }));
  assert.doesNotMatch(trial([]), /<button/);
  const waiting = trial(['1.2', '1.0']);
  assert.match(waiting, /Codex/);
  assert.match(waiting, /<button[^>]* disabled=""/);
  assert.match(waiting, /multiple model requests may incur charges/i);
  const ready = trial(['1.2', '1.0'], '1.0');
  assert.match(ready, /value="1.0" selected=""/);
  assert.doesNotMatch(ready, /<button[^>]* disabled=/);
});

test('each thinking selector shows the levels and saved value for its own model', () => {
  const planner = render('planner', 'pi');
  assert.deepEqual(planner.labels, ['Default', 'Low', 'Medium', 'High', 'Extra high', 'Maximum']);
  assert.match(planner.options, /value="xhigh" selected="">Extra high</);
  const actor = render('actor', 'pi');
  assert.deepEqual(actor.labels, ['Default', 'Off', 'On']);
  assert.match(actor.options, /value="on" selected="">On</);
  for (const { attributes } of [planner, actor]) assert.doesNotMatch(attributes, / disabled=|aria-invalid/);
  assert.match(render('planner', 'codex', { busy: true }).attributes, / disabled=""/);
});

test('only flexible harnesses expose a default protocol and changing it rechecks the thinking level', () => {
  const target = 'deepseek-harness';
  const field = render('actor', target);
  assert.match(field.html, /id="customization-settings-actor-protocol"/);
  assert.match(field.html, /value="openai-completions" selected="">Chat Completions</);
  assert.doesNotMatch(field.attributes, /aria-invalid/);
  const draft = settingsDraft(saved);
  draft.actor.wireApis = { [target]: 'openai-responses' };
  const responses = render('actor', target, { draft });
  assert.match(responses.html, /value="openai-responses" selected="">Responses</);
  assert.match(responses.attributes, /aria-invalid="true"/);
  for (const id of ['codex', 'opencode', 'pi'] as const)
    assert.doesNotMatch(render('actor', id, { draft }).html, /customization-settings-actor-protocol/);
});

test('invalid protocol configuration can be corrected without guessing a protocol', () => {
  const settings: CustomizationSettings = { ...saved, actor: { ...saved.actor, invalidWireApis: ['deepseek-harness', 'pi'] } };
  assert.match(render('actor', 'deepseek-harness', { settings }).html, /value="" disabled="" selected="">Choose protocol</);
  assert.match(render('actor', 'pi', { settings }).html, /Restore protocol · Chat Completions/);
});

test('a missing planner protocol offers no model-specific level until it is selected', () => {
  const draft = settingsDraft(saved);
  draft.planner = { ...draft.planner, model: 'gpt-5', thinkingLevel: 'default', wireApi: '' };
  const pending = render('planner', 'pi', { draft });
  assert.deepEqual(pending.labels, ['Default']);
  assert.match(pending.html, /Enter the model and protocol/);
  draft.planner.wireApi = 'openai-responses';
  assert.deepEqual(render('planner', 'pi', { draft }).labels, ['Default', 'Minimal', 'Low', 'Medium', 'High']);
});

test('OpenCode and Pi probe Chat Completions independently of the Codex Responses settings', () => {
  const actor = render('actor', 'opencode');
  assert.deepEqual(actor.labels, ['Default', 'Off', 'On']);
  assert.match(actor.html, /value="opencode" selected="">OpenCode \(Chat Completions\)/);
  assert.match(actor.html, /value="pi">Pi \(Chat Completions\)/);
  assert.match(actor.html, /value="codex">Codex \(Responses\)/);
  assert.doesNotMatch(actor.attributes, /aria-invalid/);
});

test('a protocol change keeps an incompatible selection visible and allows returning to Default', () => {
  const draft = settingsDraft(saved);
  draft.planner = { ...draft.planner, model: draft.actor.model, thinkingLevel: 'on' };
  for (const field of [render('actor', 'codex'), render('planner', 'pi', { draft })]) {
    assert.match(field.attributes, /aria-invalid="true"/);
    assert.match(field.attributes, /aria-describedby="[^"]+-thinking-level-hint"/);
    assert.doesNotMatch(field.attributes, / disabled=/);
    assert.match(field.options, /value="on" disabled="" selected="">On</);
    assert.match(field.options, /value="default">Default</);
    assert.match(field.html, /do not support the selected level/);
  }
  draft.planner.wireApi = 'openai-completions';
  const updated = render('planner', 'codex', { draft });
  assert.match(updated.options, /value="on" selected="">On</);
  assert.doesNotMatch(updated.attributes, /aria-invalid| disabled=/);
  draft.actor.thinkingLevel = 'default';
  const reset = render('actor', 'codex', { draft });
  assert.deepEqual(reset.labels, ['Default']);
  assert.doesNotMatch(reset.attributes, /aria-invalid/);
  assert.match(reset.attributes, / disabled=""/);
});

test('the selector explains why an unknown model can use only Default', () => {
  const draft = settingsDraft(saved);
  draft.actor.model = 'unknown';
  draft.actor.thinkingLevel = 'default';
  const { attributes, options, labels, html } = render('actor', 'pi', { draft });
  assert.deepEqual(labels, ['Default']);
  assert.match(attributes, / disabled=""/);
  assert.doesNotMatch(attributes, /aria-invalid/);
  assert.match(options, /value="default" selected="">Default</);
  assert.match(html, /Only the default is available/);
});

test('an invalid launch setting requires an explicit choice instead of selecting Default', () => {
  const settings = { ...saved, actor: { ...saved.actor, thinkingLevel: undefined, invalidThinkingLevel: true as const } };
  const { attributes, options, html } = render('actor', 'pi', { settings });
  assert.match(html, /configured thinking level is invalid/);
  assert.match(attributes, /aria-invalid="true"/);
  assert.doesNotMatch(attributes, / disabled=/);
  assert.match(options, /value="" disabled="" selected="">Choose a level</);
  assert.match(options, /value="default">Default</);
});
