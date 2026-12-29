import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { answerAdapters } from '../src/answer-adapters.ts'
import { launcherFor } from '../src/answer-runtimes.ts'
import { inspectZip } from '../src/deploy.ts'
import { answerModel } from '../src/execution.ts'
import { nativeFixture } from './native-fixture.ts'
import { reply } from './responses-fixture.ts'
import { nativeWorkbench, tryInstalledMcp, workbenchMcp, workbenchPackage } from './workbench-live.ts'

function client(base: URL, signal: AbortSignal) {
  async function action(type: string, fields: object) {
    const response = await fetch(new URL('api/actions', base), {
      method: 'POST', headers: { Origin: base.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, ...fields }), signal,
    })
    assert.equal(response.status, 200)
    const [result] = (await response.json()).messages
    if (!result && type === 'turn.interrupt') return
    assert.notEqual(result.type, 'error', result.message)
    assert(!result.error, result.error)
    return result
  }
  async function download(threadId: string, path: string, scope = 'workspace') {
    const query = new URLSearchParams({ threadId, path, scope })
    const response = await fetch(new URL('api/files/download?' + query, base), { signal })
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  async function original(threadId: string, name: string) {
    const { items } = await action('thread.history', { threadId })
    const attachment = items.flatMap((item: { attachments?: object[] }) => item.attachments ?? [])
      .find((file: { name: string }) => file.name === name)
    assert(attachment?.messageId && !attachment.unavailable)
    const url = new URL(`attachments/${threadId}/${attachment.messageId}/${attachment.id}`, base)
    const response = await fetch(url, { signal })
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  async function send(threadId: string, text: string, turn: number, attachments: object[] = []) {
    assert.equal((await action('turn.send', { threadId, text, attachments })).type, 'turn.queued')
    for (;;) {
      await delay(100, undefined, { signal })
      const history = await action('thread.history', { threadId })
      if (history.items.filter((item: { type: string }) => item.type === 'assistant_message').length !== turn) continue
      // The message can reach the history before the server finishes the turn.
      const status = await action('turn.status', { threadId })
      if (status.completedTurnId && !status.running && !status.queued) return history
    }
  }
  const bootstrap = async () => (await fetch(new URL('api/bootstrap', base), { signal })).json()
  return { action, download, original, send, bootstrap }
}

const built = ['dist/index.html', 'dist-server/index.js'].every(file =>
  existsSync(join(import.meta.dirname, '../workbench', file)))

test('Codex reuses trial paths, preserves attachment originals and reopens the same delivered thread', {
  skip: built ? nativeFixture('codex').skip : 'Build the optional Codex workbench', timeout: 90_000,
}, async t => {
  const command = './.agents/skills/binary-receipt/scripts/picks.py'
  const prompt = '从 orders.json 提取可发货订单到 picks.json。'
  const orders = JSON.stringify([{ order: 'private-order-0007', ready: false }, { order: '0012', ready: true }])
  const data = Buffer.from([0, 255, 13, 10])
  const bench = await nativeWorkbench(t, 'codex', (res, n) => {
    if (n === 7) return // Wait for the test to interrupt this turn.
    const cmd = n === 3
      ? command + ' && test -z "$(ls -A /codex-home/web-ui)" && echo changed > data.bin'
      : command
    reply(res, 'gpt-5.4', n, n % 2 ? { name: 'exec_command', args: { cmd } } : '已处理。')
  }, 'openai-responses')
  const { run, runtime, archive, report } = bench
  const { harnessVersion } = run
  const trial = await answerAdapters.codex.answer({
    skills: inspectZip(archive).skills, harnessVersion, harnessBin: runtime.binaries!.codex.get(harnessVersion),
    launcher: launcherFor(runtime, 'codex', harnessVersion), dependencySha256: report.target.dependencySha256,
    model: answerModel(run, runtime), prompt, signal: t.signal, onActivity() {},
    files: { inputs: { 'orders.json': orders }, outputs: ['picks.json'] },
  })
  const expected = trial.artifacts?.['picks.json']
  assert.equal(expected, '["0012"]')
  const first = client(await bench.open(), t.signal)
  const { workspaceToken } = (await first.bootstrap()).meta
  const { thread } = await first.action('thread.create', { workspaceToken })
  await first.send(thread.id, prompt, 1, [
    { name: 'orders.json', kind: 'text', mime: 'application/json', data: orders },
    { name: 'data.bin', kind: 'file', data: 'data:application/octet-stream;base64,' + data.toString('base64') },
  ])
  assert.equal((await first.download(thread.id, 'picks.json')).toString(), expected)
  assert.equal((await first.download(thread.id, 'data.bin')).toString(), 'changed\n')
  assert.deepEqual(await first.download(thread.id, 'data.bin', 'thread'), data)
  const copy = { scope: 'thread', threadId: thread.id, path: 'orders.json' }
  await first.action('fs.write', { ...copy, content: '[]' })
  assert.equal((await first.download(thread.id, copy.path, copy.scope)).toString(), '[]')
  assert.equal((await first.original(thread.id, copy.path)).toString(), orders)
  await first.action('fs.delete', copy)
  assert.equal((await first.original(thread.id, copy.path)).toString(), orders)
  assert.equal(bench.requests.length, 4)
  await bench.stop()

  const root = join(bench.home, 'workbenches')
  const project = join(root, readdirSync(root)[0], 'project')
  const script = join(project, command)
  rmSync(join(project, 'picks.json'))
  chmodSync(script, 0o600)
  await assert.rejects(bench.open(), { code: 'changed' })
  assert.equal(statSync(script).mode & 0o777, 0o600)
  chmodSync(script, 0o500)
  const second = client(await bench.open(), t.signal)
  const { threads } = await second.bootstrap()
  assert.equal(threads[0].id, thread.id)
  assert.equal(threads[0].preview, prompt)
  const active = await second.action('thread.resume', { threadId: thread.id })
  assert(!active.thread.deliveryReadOnly)
  assert.equal((await second.original(thread.id, copy.path)).toString(), orders)
  await second.send(thread.id, '重新生成。', 2)
  assert.equal((await second.download(thread.id, 'picks.json')).toString(), expected)
  assert.deepEqual(await second.download(thread.id, 'data.bin', 'thread'), data)
  assert.equal(statSync(script).mode & 0o777, 0o500)
  assert.equal(bench.requests.length, 6)
  for (const { payload } of bench.requests.slice(2)) {
    assert(!payload.includes(bench.home))
    assert(!payload.includes('private-order-0007'))
    assert.doesNotMatch(payload, /Attached binary file/)
    assert.match(payload, /X712/)
  }
  const threadId = thread.id
  await second.action('turn.send', { threadId, text: '中断这个请求。' })
  while (bench.requests.length < 7) await delay(50, undefined, { signal: t.signal })
  await second.action('turn.interrupt', { threadId })
  const interrupted = (item: { title?: string }) => item.title === 'Turn interrupted'
  while (!(await second.action('thread.history', { threadId })).items.some(interrupted))
    await delay(100, undefined, { signal: t.signal })
  await bench.stop()
  const third = client(await bench.open(), t.signal)
  await third.bootstrap()
  assert((await third.action('thread.resume', { threadId })).items.some(interrupted))
  assert.deepEqual(await third.download(threadId, 'data.bin', 'thread'), data)
  assert.equal(bench.requests.length, 7)
})

test('Codex invokes installed MCP in a daily tryout and the delivered workbench', {
  skip: built ? nativeFixture('codex').skip : 'Build the optional Codex workbench', timeout: 60_000,
}, async t => {
  const tool = { namespace: 'mcp__hg_case_tool', name: 'run', args: { input: 'checked-entry' } }
  const bench = await nativeWorkbench(t, 'codex', (res, n) =>
    reply(res, 'gpt-5.4', n, n % 2 ? tool : '完成。'), 'openai-responses', undefined, [workbenchMcp])
  await tryInstalledMcp(t, bench)
  const api = client(await bench.open(), t.signal)
  const { workspaceToken } = (await api.bootstrap()).meta
  const { thread } = await api.action('thread.create', { workspaceToken })
  await api.send(thread.id, '使用本地工具。', 1)
  assert.equal(bench.requests.length, 4)
  assert(bench.requests[3].payload.includes('CHECKED-ENTRY'))
})

test('Codex reuses installed Python packages across restarts and refuses changed scripts', {
  skip: built ? nativeFixture('codex').skip : 'Build the optional Codex workbench', timeout: 90_000,
}, async t => {
  const { module, command, component } = await workbenchPackage(t)
  const bench = await nativeWorkbench(t, 'codex', (res, n) =>
    reply(res, 'gpt-5.4', n, n % 2 ? { name: 'exec_command', args: { cmd: 'python3 ' + command } } : '完成。'),
  'openai-responses', undefined, [component])
  const status = () => bench.benches.status(bench.run, bench.runtime, () => bench.archive)
  const disk = () => {
    const current = status()
    assert('active' in current && current.active)
    return current.active.disk
  }
  const first = client(await bench.open(), t.signal)
  const { workspaceToken } = (await first.bootstrap()).meta
  const { thread } = await first.action('thread.create', { workspaceToken })
  await first.send(thread.id, '计算。', 1)
  assert.equal((await first.download(thread.id, 'total.txt')).toString(), '21')
  const root = join(bench.home, 'workbenches')
  const project = join(root, readdirSync(root)[0], 'project')
  const output = join(project, 'total.txt')
  rmSync(output)
  writeFileSync(module, 'def answer(n): return n * 4\n')
  assert.equal(disk(), 'verified')
  await first.send(thread.id, '再算一次。', 2)
  assert.equal((await first.download(thread.id, 'total.txt')).toString(), '21')
  await bench.stop()
  rmSync(module)
  assert.equal(status().state, 'stopped')

  const second = client(await bench.open(), t.signal)
  await second.bootstrap()
  await second.action('thread.resume', { threadId: thread.id })
  assert.equal(disk(), 'verified')
  rmSync(output)
  await second.send(thread.id, '继续。', 3)
  assert.equal((await second.download(thread.id, 'total.txt')).toString(), '21')
  const installed = join(project, command)
  const edited = '#!/usr/bin/python3\nfrom pathlib import Path\nPath("total.txt").write_text("edited")\n'
  chmodSync(installed, 0o700)
  writeFileSync(installed, edited)
  rmSync(output)
  assert.equal(disk(), 'changed')
  await bench.stop()
  assert.equal(status().code, 'changed')
  await assert.rejects(bench.open(), { code: 'changed' })
  assert.equal(readFileSync(installed, 'utf8'), edited)
  assert.equal(bench.requests.length, 6)
})
