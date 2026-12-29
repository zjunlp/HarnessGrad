import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeSearch } from './searchStatus.ts';
import { settingsMessage } from './settingsMessages.ts';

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

test('relay compatibility stays unverified until an explicit probe, without blocking a run', () => {
  const relay = { provider: 'native', state: 'unverified', label: 'OpenAI', reason: 'private-token' } as const;
  const info = describeSearch(relay, zh);
  assert.equal(info.status, '待验证');
  assert.match(info.detail, /中转.*直接运行.*测试联网搜索/);
  assert.equal(describeSearch(relay, en).status, 'Unverified');
  assert.equal(describeSearch({ ...relay, label: '腾讯混元' }, en).label, 'Tencent Hunyuan native search');
  assert.match(describeSearch(relay, en).detail, /start a run or test search/);
  for (const state of ['ready', 'unverified'] as const) {
    const passed = { ...relay, state, tested: 'passed' } as const;
    const failed = { ...relay, state, tested: 'failed' } as const;
    assert.equal(describeSearch(passed, zh).status, '测试通过');
    assert.equal(describeSearch(passed, en).status, 'Test passed');
    assert.equal(describeSearch(failed, en).status, 'Test failed');
    assert.equal(describeSearch(failed, zh).status, '测试失败');
    assert.match(describeSearch(failed, zh).detail, /仍可直接运行/);
    assert.doesNotMatch(JSON.stringify(describeSearch({ ...failed, label: 'private-key' }, en)), /private|unsupported/i);
  }
  assert.equal(describeSearch({ ...relay, state: 'unsupported', tested: 'failed' }, zh).status, '不支持');
  assert.equal(describeSearch({ ...relay, state: 'unadapted', tested: 'passed' }, zh).status, '尚未适配');
});

test('save conflicts identify the blocking activity without guessing based on HTTP status', () => {
  const run = '有定制任务正在运行或排队。请在暂停或结束后保存设置。';
  const delivery = '请先在交付页停止正在运行的工作台或模拟试用，再更改答题模型。';
  assert.match(settingsMessage(run, en, 'fallback'), /queued customization jobs/);
  assert.match(settingsMessage(delivery, en, 'fallback'), /workbenches or simulations/);
  assert.equal(settingsMessage(delivery, zh, 'fallback'), delivery);
  assert.equal(settingsMessage(run + ' private-token', zh, 'fallback'), 'fallback');
});

test('only fixed probe diagnostics are rendered in either language', () => {
  for (const protocol of ['Chat Completions', 'Responses']) {
    const message = protocol + ' 已返回完整的流式工具调用（local_test_function）。未执行工具。';
    assert.equal(settingsMessage(message, zh, 'fallback'), message);
    assert.match(settingsMessage(message, en, 'fallback'), /complete streamed tool call.*No tool ran/);
    assert.match(settingsMessage(message + '未配置 Pi，仅核验模型接口。', en, 'fallback'), /Only the model API was checked/);
    assert.match(settingsMessage(message + '未验证实际评分结果。', en, 'fallback'), /grading was not tested/);
    assert.match(settingsMessage(message + '脚本、搜索和结果回传未验证。', en, 'fallback'), /Scripts, search/);
    assert.equal(settingsMessage(message + ' private-token', en, 'fallback'), 'fallback');
  }
  assert.match(settingsMessage('模型请求构造失败，请检查 Pi 安装、协议和模型参数。', en, 'fallback'), /Pi installation/);
  assert.match(settingsMessage('模型已响应，但未返回完整的测试工具调用（local_test_function）。未执行工具。', en, 'fallback'), /model replied.*incomplete/);
  assert.match(settingsMessage('所选底座已返回答复，但未能确认读取测试文件。', en, 'fallback'), /harness replied.*test file/);
  const diagnostic = '模型已响应，但未收到可确认的检索记录。';
  assert.equal(settingsMessage(diagnostic, zh, 'fallback'), diagnostic);
  assert.match(settingsMessage(diagnostic, en, 'fallback'), /without confirming a search/);
  for (const t of [zh, en]) {
    for (const message of [diagnostic + ' private-token', 'https://private.invalid/', { raw: 'private-key' }, 'constructor']) {
      assert.equal(settingsMessage(message, t, 'fallback'), 'fallback');
    }
  }
});
