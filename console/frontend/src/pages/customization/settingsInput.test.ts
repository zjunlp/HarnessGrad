import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CustomizationSettings } from '../../../../../customization/src/settings-contract';
import { draftSearchStatus, editSearch, editSettings, keepKey, prepareSettings, recordNativeTest, searchDraft,
  sections, settingsDraft, validProxy, type SettingsDraft } from './settingsInput.ts';

const en = (value: string) => value;
function provider(id: string, ...engines: string[]) {
  return { id, label: id, engines: engines.map(value => ({ id: value, label: value })) };
}
const saved: CustomizationSettings = {
  revision: 'r1',
  planner: { overridden: true, model: 'planner', baseUrl: 'https://planner.example/v1', hasKey: true, wireApi: 'openai-responses' },
  actor: { overridden: false, model: '', baseUrl: '', hasKey: false },
  network: { overridden: false, enabled: false, proxy: '' },
  search: { overridden: true, provider: 'kimi', url: '', workspace: '', engine: 'basic', hasKey: true,
    status: { provider: 'disabled', state: 'off', label: 'Off' } },
  services: [provider('kimi', 'basic', 'pro'), provider('minimax', 'cn', 'global'), provider('aliyun'), provider('searxng')],
};

test('an unknown protocol is never silently tested as Chat Completions', () => {
  const invalid: CustomizationSettings = { ...saved, planner: { ...saved.planner, wireApi: '' } };
  const draft = settingsDraft(invalid);
  assert.equal(prepareSettings(invalid, draft, en, 'planner').issue?.section, 'planner');
  draft.planner.wireApi = 'openai-responses';
  assert.equal(prepareSettings(invalid, draft, en).issue, undefined);
});

test('partial changes and section restores do not rewrite other settings, even with an incomplete model', () => {
  const draft = settingsDraft(saved);
  assert.deepEqual(prepareSettings(saved, draft, en).patch, { revision: 'r1' });
  draft.network.enabled = true;
  draft.reset.search = true;
  const { patch, issue } = prepareSettings(saved, draft, en);
  assert.equal(issue, undefined);
  assert.deepEqual(patch, { revision: 'r1', network: { enabled: true, proxy: '' }, search: null });
});

test('model keys are write-only and the saved key stays bound to the endpoint', () => {
  const draft = settingsDraft(saved);
  draft.planner.model = 'new-model';
  const update = prepareSettings(saved, draft, en);
  assert.equal(update.issue, undefined);
  assert.deepEqual(update.patch.planner, { model: 'new-model', baseUrl: saved.planner.baseUrl, wireApi: saved.planner.wireApi });
  draft.planner.baseUrl = 'https://other.example/v1';
  assert.equal(prepareSettings(saved, draft, en).issue?.section, 'planner');
  draft.planner.apiKey = 'synthetic-key';
  assert.equal(prepareSettings(saved, draft, en).issue, undefined);
  draft.planner.baseUrl += '?secret=invalid';
  assert.equal(prepareSettings(saved, draft, en).issue?.section, 'planner');
});

test('tests include only their dependencies, and native search follows the unsaved planner settings', () => {
  const draft = settingsDraft(saved);
  draft.network.enabled = true;
  draft.planner.apiKey = 'synthetic-planner';
  draft.actor = { baseUrl: 'https://actor.example/v1', model: 'actor', apiKey: 'synthetic-actor' };
  draft.search = editSearch(draft.search, { apiKey: 'synthetic-search' });
  const keys = (target: 'planner' | 'pi' | 'codex' | 'search') => {
    const { issue, patch } = prepareSettings(saved, draft, en, target);
    assert.equal(issue, undefined);
    return Object.keys(patch).sort();
  };
  assert.deepEqual(keys('planner'), ['planner', 'revision']);
  assert.deepEqual(keys('pi'), ['actor', 'revision']);
  assert.deepEqual(keys('codex'), ['actor', 'revision']);
  assert.deepEqual(keys('search'), ['network', 'revision', 'search']);
  draft.search = searchDraft(saved, 'native');
  assert.deepEqual(keys('search'), ['network', 'planner', 'revision', 'search']);
  assert.deepEqual(prepareSettings(saved, draft, en).patch.search, { provider: 'native' });
  draft.search = searchDraft(saved, 'disabled');
  assert.deepEqual(prepareSettings(saved, draft, en).patch.search, { provider: 'disabled' });
});

const relay: CustomizationSettings = {
  ...saved,
  planner: { ...saved.planner, model: 'gpt-6.2-sol' },
  network: { ...saved.network, enabled: true },
  search: { ...saved.search, provider: 'native', engine: '', hasKey: false,
    status: { provider: 'native', state: 'unverified', label: 'OpenAI', tested: 'passed' } },
};

function changed(config: CustomizationSettings, draft: SettingsDraft) {
  const { patch } = prepareSettings(config, draft, en);
  return sections.filter(name => patch[name] !== undefined);
}

function status(config: CustomizationSettings, draft: SettingsDraft) {
  return draftSearchStatus(config, draft, changed(config, draft));
}

test('native status follows unsaved service, endpoint, protocol, model and key', () => {
  const draft = settingsDraft(relay);
  assert.equal(status(relay, draft)?.tested, 'passed');
  for (const [update, expected] of [
    [{ apiKey: 'synthetic-key' }, 'unverified'],
    [{ model: 'gpt-5.4' }, 'unverified'],
    [{ baseUrl: 'https://other.example/v1' }, 'incomplete'],
    [{ baseUrl: 'https://api.openai.com/v1', apiKey: 'synthetic-key' }, 'ready'],
    [{ wireApi: 'openai-completions' }, 'unsupported'],
    [{ model: 'unknown' }, 'unadapted'],
  ] as const) {
    const next = editSettings(draft, { planner: { ...draft.planner, ...update } });
    assert.equal(status(relay, next)?.state, expected);
    assert.equal(status(relay, next)?.tested, undefined);
  }
  const switched = settingsDraft(saved);
  switched.planner.model = relay.planner.model;
  switched.search = searchDraft(saved, 'native');
  switched.network.enabled = true;
  assert.equal(status(saved, switched)?.state, 'unverified');
  switched.reset.planner = true;
  assert.equal(status(saved, switched), undefined);
});

test('a native test belongs to the planner draft and never becomes a settings change', () => {
  const initial = settingsDraft(relay);
  const retry = recordNativeTest(relay, initial, [], 'failed');
  assert.equal(status(retry.saved, retry.draft)?.tested, 'failed');
  assert.deepEqual(prepareSettings(retry.saved, retry.draft, en).patch, { revision: 'r1' });
  const draft = editSettings(retry.draft, { planner: { ...initial.planner, apiKey: 'synthetic-key' } });
  const next = recordNativeTest(retry.saved, draft, changed(retry.saved, draft), 'passed');
  assert.equal(status(next.saved, next.draft)?.tested, 'passed');
  assert.equal(status(next.saved, editSettings(next.draft, { actor: { ...draft.actor, model: 'actor' } }))?.tested, 'passed');
  for (const planner of [initial.planner, { ...draft.planner, apiKey: 'another-key' }, { ...draft.planner, model: 'gpt-5.4' }]) {
    assert.equal(status(next.saved, editSettings(next.draft, { planner }))?.tested, undefined);
  }
  const { patch } = prepareSettings(next.saved, next.draft, en, 'search');
  assert.deepEqual(patch, { revision: 'r1', search: { provider: 'native' },
    planner: { ...draft.planner } });
});

test('editions share a key while a different provider, region, URL or workspace clears it', () => {
  const draft = settingsDraft(saved);
  draft.search = editSearch(draft.search, { engine: 'pro' });
  assert.equal(keepKey(saved, draft, 'search'), true);
  assert.deepEqual(prepareSettings(saved, draft, en).patch.search, { provider: 'kimi', engine: 'pro' });
  draft.search = searchDraft(saved, 'minimax');
  assert.equal(draft.search.engine, 'cn');
  assert.equal(prepareSettings(saved, draft, en).issue?.section, 'search');
  draft.search.apiKey = 'synthetic';
  assert.equal(editSearch(draft.search, { engine: 'global' }).apiKey, '');
  draft.search = searchDraft(saved, 'aliyun');
  draft.search.apiKey = 'synthetic';
  assert.equal(editSearch(draft.search, { url: 'https://example.opensearch.aliyuncs.com' }).apiKey, '');
  assert.equal(editSearch(draft.search, { workspace: 'other' }).apiKey, '');
});

test('SearXNG key removal is explicit and URLs never carry credentials or queries', () => {
  const draft = settingsDraft(saved);
  const url = 'https://search.example/search';
  draft.search = editSearch(searchDraft(saved, 'searxng'), { url });
  assert.deepEqual(prepareSettings(saved, draft, en).patch.search, { provider: 'searxng', url });
  draft.search = editSearch(draft.search, { clearKey: true });
  assert.deepEqual(prepareSettings(saved, draft, en).patch.search, { provider: 'searxng', url, apiKey: '' });
  for (const bad of [url + '?secret=value', 'https://name@search.example/search']) {
    draft.search = editSearch(draft.search, { url: bad });
    assert.equal(prepareSettings(saved, draft, en).issue?.section, 'search');
  }
});

test('proxy checks permit direct access or an HTTP(S) authority only', () => {
  for (const address of ['', 'http://example.test', 'https://[::1]:8080/', 'http://127.0.0.1:8080']) assert.ok(validProxy(address));
  for (const invalid of ['ftp://host', 'http://@host', 'https://name:pw@host', 'http://host:0', 'http://host:', 'http://host:99999',
    'http://host/query', 'http://host/..', 'https://host?x=1', 'https://host#', 'https://%68ost']) assert.equal(validProxy(invalid), false);
});
