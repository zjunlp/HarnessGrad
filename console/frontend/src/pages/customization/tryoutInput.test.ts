import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserMode } from './taskServiceInput.ts';
import { parseTryoutService, tryoutMutationPath, tryoutTask } from './tryoutInput.ts';

const en = (value: string) => value;
const operation = { method: 'GET' as const, path: '/read', response: 'answer' };
const api = { routes: [operation] };
const page = {
  initial: 'new',
  browser: { title: 'Local page', intro: 'Choose' },
  routes: [
    { ...operation, from: 'new', to: 'done', label: 'Read' },
    { ...operation, from: 'done', response: 'read', label: 'Confirm' },
  ],
};

test('simulation imports preserve state variants and browser buttons without grading or hidden editor fields', () => {
  assert.deepEqual(parseTryoutService(JSON.stringify(page), en), page);
  assert.deepEqual(parseTryoutService(JSON.stringify(api), en), api);
  assert.throws(() => parseTryoutService('{', en), /syntax/);
  for (const input of [
    null, {}, { routes: [] }, { routes: [null] }, { ...page, checks: [{ finalState: 'done' }] }, { ...page, apiOnly: true },
    { ...api, url: 'https://example.org' }, { ...api, apiKey: '' },
    { ...api, browser: { title: 'x', host: '127.0.0.1' } }, { routes: [operation, operation] },
    ...[{ expect: 'required' }, { label: 'No page' }, { path: 'https://example.org' },
      { path: '//host' }, { path: '/a/../b' }, { path: '/x?arg=1' }, { response: 1 },
      { method: 'TRACE' }, { headers: {} }].map(fields => ({ routes: [{ ...operation, ...fields }] })),
  ]) assert.throws(() => parseTryoutService(JSON.stringify(input), en));
});

test('simulation payloads preserve uploaded bytes and send only active settings and explicit relative output paths', async () => {
  const bytes = Uint8Array.from({ length: 3 * 8192 + 1 }, (_, i) => i % 256);
  const files = [new File([bytes], 'data.bin'), new File(['\uFEFF汉字'], 'input.txt'), new File([], 'empty')];
  const draft = browserMode(page, false);
  const payload = await tryoutTask('  Read\n', draft, files, ' reports/结果.txt \r\n \noutput.csv\n', en);
  assert.equal(payload.prompt, '  Read\n');
  assert.deepEqual({ ...payload.inputs }, {
    'data.bin': Buffer.from(bytes).toString('base64'), 'input.txt': Buffer.from('\uFEFF汉字').toString('base64'), empty: '',
  });
  assert.deepEqual(payload.outputs, ['reports/结果.txt', 'output.csv']);
  assert.deepEqual(payload.service, { initial: 'new', routes: page.routes.map(({ label, ...route }) => route) });
  assert.deepEqual((await tryoutTask('Run', browserMode(draft, true), [], '', en)).service, page);
  assert.deepEqual((await tryoutTask('Run', api, [], '\n', en)).outputs, []);
});

test('simulation setup rejects empty tasks, invalid service data, unsafe paths and collisions before sending files', async () => {
  await assert.rejects(tryoutTask(' ', api, [], '', en), /Describe/);
  await assert.rejects(tryoutTask('Do', { routes: [] }, [], '', en), /at least one/);
  await assert.rejects(tryoutTask('Do', { routes: [{ ...operation, expect: 'required' }] }, [], '', en), /grading/);
  for (const name of ['directory/file', '.hidden', 'package.json', 'AGENTS.md', 'config.toml', 'opencode.jsonc',
    '__proto__', '../file', 'C:\\folder', 'a\u202eb'])
    await assert.rejects(tryoutTask('Do', api, [new File([], name)], '', en), /individual|relative/);
  for (const path of ['/absolute', 'a//b', 'a/../b', 'a/.hidden', 'mcp.json', 'd/agents.md', 'folder/', 'https://example.org',
    'output\nOUTPUT', 'input', 'input/result', 'file/sub\nfile', 'a\u030a\nå'])
    await assert.rejects(tryoutTask('Do', api, [new File([], 'Input')], path, en), /relative|unique|different names/);
  const unreadable = new File([], 'test');
  unreadable.arrayBuffer = async () => { throw new Error('Unavailable'); };
  await assert.rejects(tryoutTask('Do', api, [unreadable], '', en), /Could not read/);
});

test('model revisions stay on start URLs and never change cancellation or legacy requests', () => {
  const path = '/api/customization/runs/run/tryout';
  assert.equal(tryoutMutationPath(path, 'start', 'rev +&?'), path + '?modelRevision=rev%20%2B%26%3F');
  assert.equal(tryoutMutationPath(path, 'cancel', 'rev +&?'), path);
  assert.equal(tryoutMutationPath(path, 'start'), path);
});

test('blank operations start standalone and retrieval paths stay private until shared', async () => {
  const empty = { routes: [{ method: 'GET' as const, path: '', response: '' }] };
  const task = await tryoutTask('Run', empty, [], 'out.txt', en);
  assert.equal(Object.hasOwn(task, 'service'), false);
  assert.equal(task.shareOutputPaths, false);
  assert.equal((await tryoutTask('Run', empty, [], 'out.txt', en, true)).shareOutputPaths, true);
  await assert.rejects(tryoutTask('Run', { ...empty, initial: 'empty' }, [], '', en));
  await assert.rejects(tryoutTask('Run', { routes: [{ ...operation, path: '' }] }, [], '', en));
  await assert.rejects(tryoutTask('Run', { routes: [{ ...empty.routes[0], method: 'POST' }] }, [], '', en));
});

test('an explicit second run adds only compare, leaving the task and default payload unchanged', async () => {
  const files = [new File(['1234'], 'order.txt')];
  const standalone = { routes: [{ method: 'GET' as const, path: '', response: '' }] };
  for (const draft of [standalone, api, browserMode(page, true)]) {
    const single = await tryoutTask('Check', draft, files, 'reply.txt', en, true);
    assert.equal(Object.hasOwn(single, 'compare'), false);
    assert.deepEqual(await tryoutTask('Check', draft, files, 'reply.txt', en, true, false), single);
    assert.deepEqual(await tryoutTask('Check', draft, files, 'reply.txt', en, true, true), { ...single, compare: true });
  }
});
