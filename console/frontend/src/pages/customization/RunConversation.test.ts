import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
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

const { module: { activateRun, postMessageToRun } } = await runnerImport<typeof import('./service')>(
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

function mockStorage(t: TestContext) {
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
  return receipts;
}

test('message retry sends the same operation ID and keeps only a digest until the correct run confirms delivery', async t => {
  const receipts = mockStorage(t);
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

test('postMessageToRun forwards allowOutboundSearch and resolvesClarification options', async t => {
  mockStorage(t);
  const signal = new AbortController().signal;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/customization/runs/run-1/messages');
    const body = JSON.parse(String(init.body));
    assert.equal(body.text, 'Check upstream docs');
    assert.equal(body.allowOutboundSearch, true);
    assert.equal(body.resolvesClarification, false);
    return Response.json({
      id: 'run-1', activities: [], stage: 'waiting', updatedAt: 10,
      conversation: {
        revision: 1,
        messages: [{ id: body.operationId, runId: 'run-1', state: 'received', createdAt: 10, text: body.text,
          allowOutboundSearch: body.allowOutboundSearch, resolvesClarification: body.resolvesClarification }],
      },
    }, { status: 202 });
  });
  const res = await postMessageToRun('run-1', 'Check upstream docs', signal, {
    allowOutboundSearch: true,
    resolvesClarification: false,
  });
  assert.equal(res.id, 'run-1');
});

test('a clarification reply confirms only the exact question shown to the sender', async t => {
  mockStorage(t);
  let valid = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.questionId, 'q1');
    assert.equal(body.resolvesClarification, true);
    return Response.json({
      id: 'run', activities: [], stage: 'queued', updatedAt: 10,
      conversation: { revision: 1, messages: [{
        id: body.operationId, runId: 'run', state: 'received', createdAt: 10, text: body.text,
        resolvesClarification: true, questionId: valid ? body.questionId : 'q0',
      }] },
    }, { status: 202 });
  });
  const send = () => postMessageToRun('run', 'Yes', new AbortController().signal, {
    resolvesClarification: true, questionId: 'q1',
  });
  await assert.rejects(send, /Invalid message receipt/);
  valid = true;
  assert.equal((await send()).stage, 'queued');
});

test('activation binds the displayed review and only requests a bare selection when explicitly shown', async t => {
  const fingerprint = 'b'.repeat(64);
  const archiveSha256 = 'a'.repeat(64);
  const review = { previous: 'prev-run', targetId: 'tested', bare: false, candidate: 1, harness: 'codex' as const,
    harnessVersion: '1', advice: [], limitations: [], fingerprint, archiveSha256 };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/run-bare/activate')) {
      assert.deepEqual(body, { bare: true, expectedSelection: null, expectedReview: fingerprint });
    } else {
      assert.equal(url, '/api/customization/runs/request/activate');
      assert.deepEqual(body, { expectedSelection: review.previous, expectedReview: fingerprint, expectedArchiveSha256: archiveSha256 });
    }
    return Response.json({ id: 'bare' in body ? 'run-bare' : review.targetId });
  });
  await assert.rejects(activateRun({ id: 'request' }), /Missing selection review/);
  await assert.rejects(activateRun({ id: 'request', selectionReview: { ...review, bare: true } }), /Missing selection review/);
  assert.equal((await activateRun({ id: 'request', selectionReview: review })).id, 'tested');
  const bare = await activateRun({ id: 'run-bare', versionKind: 'bare',
    selectionReview: { ...review, targetId: 'run-bare', previous: null, bare: true, archiveSha256: undefined },
  });
  assert.equal(bare.id, 'run-bare');
});

test('a selection conflict identifies the changed sections without redisplaying stale private text', async t => {
  const prior = { previous: null, targetId: 'tested', bare: false, candidate: 1, harness: 'codex' as const,
    harnessVersion: '1', advice: [], limitations: [], fingerprint: 'b'.repeat(64) };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ conflict: true, selectionReview: {
    ...prior, fingerprint: 'a'.repeat(64), limitations: ['Missing output'], advice: [{ runId: 'tested', opinions: [
      { id: 'new', author: 'user', text: 'Private objection' },
    ] }],
  } }, { status: 409 }));
  await assert.rejects(activateRun({ id: 'request', selectionReview: prior }), {
    status: 409, payload: { conflict: true, changes: ['advice', 'limitations'] },
  });
});

test('the same reply with a different package choice requires its own matching receipt', async t => {
  mockStorage(t);
  const ids: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    ids.push(body.operationId);
    assert.equal(body.allowPackageLookup, ids.length === 1 ? true : undefined);
    return Response.json({
      id: 'run', activities: [], stage: 'queued', updatedAt: 3,
      conversation: { revision: 1, messages: [{
        id: body.operationId, runId: 'run', text: body.text, state: 'received', createdAt: 3,
        questionId: 'q', resolvesClarification: true, packageLookup: { allowed: false },
      }] },
    });
  });
  const answer = (allowPackageLookup: boolean) => postMessageToRun('run', 'OK', t.signal, {
    questionId: 'q', resolvesClarification: true, allowPackageLookup,
  });
  await assert.rejects(answer(true), /Invalid message receipt/);
  await answer(false);
  assert.notEqual(ids[0], ids[1]);
});
