import assert from 'node:assert/strict';
import { test } from 'node:test';

const { describeSearch } = await import(new URL('./searchStatus.ts', import.meta.url).href) as typeof import('./searchStatus');
const zh = (_english: string, chinese: string) => chinese;
const en = (english: string) => english;

test('no search provider still allows research, unlike disabling all research', () => {
  const disabled = { provider: 'disabled', label: '' };
  assert.match(describeSearch({ ...disabled, state: 'disabled' }, zh).detail, /仍可.*Crossref.*公开网页/);
  assert.match(describeSearch({ ...disabled, state: 'off' }, zh).detail, /均已关闭/);
  assert.equal(describeSearch(undefined, en).status, 'Unknown');
});

test('a configured route names its edition without claiming a successful test', () => {
  const search = { state: 'ready', provider: 'kimi', label: 'Kimi 联网搜索 Pro', engine: 'pro' } as const;
  const info = describeSearch(search, zh);
  assert.equal(info.label, search.label);
  assert.equal(info.status, '已配置');
  assert.match(info.detail, /未实测/);
  const native = describeSearch({ state: 'ready', provider: 'native', label: 'OpenAI' }, en);
  assert.equal(native.label, 'OpenAI native search');
  assert.equal(native.status, 'Configured');
});

test('search diagnostics distinguish incompatible routes and never echo raw fields', () => {
  const route = { provider: 'native', label: 'GLM', reason: 'private-token', engine: 'private-engine' };
  for (const state of ['incomplete', 'unadapted', 'unsupported'] as const) {
    assert.doesNotMatch(JSON.stringify(describeSearch({ ...route, state }, en)), /private/);
  }
  assert.equal(describeSearch({ ...route, state: 'unadapted' }, zh).status, '尚未适配');
  assert.equal(describeSearch({ ...route, state: 'unsupported' }, zh).status, '不支持');
  assert.match(describeSearch({ ...route, state: 'incomplete', reason: '缺少定制模型密钥' }, en).detail, /key is missing/);
});
