import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runnerImport, type Plugin } from 'vite';

const plugins: Plugin[] = [{
  name: 'message-client', enforce: 'pre',
  resolveId(id) { if (id.endsWith('.css')) return '\0test-css'; },
  load(id) {
    if (id === '\0test-css') return 'export {};';
    if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
    if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
  },
}];

const { module: { postMessageToRun } } = await runnerImport<typeof import('./service')>(
  fileURLToPath(new URL('./service.ts', import.meta.url)), { plugins },
);
const { module: { readTextFile } } = await runnerImport<typeof import('./CustomizationFields')>(
  fileURLToPath(new URL('./CustomizationFields.tsx', import.meta.url)), { plugins },
);

test('UTF-8 attachments keep their line endings and binary or empty text is rejected', async () => {
  const read = (file: File) => readTextFile(file, en => en);
  const text = 'More information\r\n报告\n';
  assert.deepEqual(await read(new File([text], 'add.MD')), { text });
  for (const file of [
    new File([new Uint8Array([0xff])], 'malformed.txt'),
    new File(['\0'], 'binary.csv'), new File([' \n'], 'empty.txt'), new File([text], 'report.pdf'),
  ]) assert.ok((await read(file)).error);
});

test('message retry sends the same operation ID and keeps only a digest until the correct run confirms delivery', async t => {
  const receipts = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { sessionStorage: {
    getItem: (key: string) => receipts.get(key) ?? null,
    setItem: (key: string, value: string) => receipts.set(key, value),
    removeItem: (key: string) => receipts.delete(key),
  } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const id = 'old/a';
  const text = 'Confidential fixture\n Keep these spaces ';
  const signal = new AbortController().signal;
  const ids: string[] = [];
  const submit = () => postMessageToRun(id, text, signal);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/customization/runs/old%2Fa/messages');
    assert.equal(init.method, 'POST');
    assert.equal(init.signal, signal);
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body, { operationId: body.operationId, text });
    ids.push(body.operationId);
    if (ids.length === 1) throw new Error('Connection interrupted');
    return Response.json({
      id: ids.length === 2 ? 'another' : id, activities: [], stage: 'waiting', updatedAt: 4,
      conversation: { revision: 1, nextRunId: 'new', messages: ids.length === 3 ? [] : [
        { id: body.operationId, runId: id, state: 'applied', createdAt: 4, text },
      ] },
    }, { status: 202 });
  });
  await assert.rejects(submit, /Connection interrupted/);
  assert.equal(receipts.size, 1);
  assert.doesNotMatch(JSON.stringify([...receipts]), /Confidential|spaces/);
  await assert.rejects(submit, /Invalid message receipt/);
  await assert.rejects(submit, /Invalid message receipt/);
  assert.equal((await submit()).conversation?.nextRunId, 'new');
  assert.equal(new Set(ids).size, 1);
  assert.equal(receipts.size, 0);
  await submit();
  assert.notEqual(ids[0], ids.at(-1));
});
