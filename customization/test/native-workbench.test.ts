import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { answerAdapters } from '../src/answer-adapters.ts'
import { launcherFor } from '../src/answer-runtimes.ts'
import type { Message } from '../src/chat-actor.ts'
import { inspectZip } from '../src/deploy.ts'
import { runtimeLock } from '../src/environments/runtime-component.ts'
import { runtimeTree } from '../src/environments/runtime-files.ts'
import { answerModel } from '../src/execution.ts'
import { privateWorkbenchFile, resumeWorkbench } from '../src/workbench-turn.ts'
import { nativeFixture } from './native-fixture.ts'
import { chatReply, nativeWorkbench, tryInstalledMcp, workbenchMcp, workbenchPackage } from './workbench-live.ts'

test('conversation replay leaves current commands and tool pairs intact on both model protocols', () => {
  const history = [{ prompt: 'first', output: 'visible answer' }]
  const current = [
    { role: 'user', content: '/skill:special run the task' },
    { role: 'assistant', content: null, tool_calls: [{ id: '1', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '1', content: 'result' },
  ]
  const model = { model: 'deepseek-flash', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1' }
  for (const wireApi of ['openai-completions', 'openai-responses'] as const) {
    const system = wireApi === 'openai-responses' ? [{ type: 'input_text', text: 'instructions' }] : 'instructions'
    const items: Message[] = [{ role: 'system', content: system }, ...structuredClone(current)]
    resumeWorkbench(items, history, { ...model, wireApi })
    assert.match(JSON.stringify(items[0].content), /instructions.*\/work /)
    assert.deepEqual(items[1], { role: 'user', content: 'first' })
    assert.deepEqual(items[2], { role: 'assistant', content: 'visible answer',
      ...(wireApi === 'openai-completions' && { reasoning_content: '' }) })
    assert.deepEqual(items.slice(3), current)
  }
})

function client(base: URL, signal: AbortSignal) {
  const get = (path: string) => fetch(new URL('api/' + path, base), { signal })
  const post = (path: string, data: object) => fetch(new URL('api/' + path, base), {
    signal, method: 'POST', headers: { Origin: base.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })
  const upload = (name: string, data: Buffer) => fetch(new URL('api/upload?name=' + encodeURIComponent(name), base), {
    signal, method: 'POST', headers: { Origin: base.origin, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(data),
  })
  async function submit(prompt: string, threadId?: string) {
    const { revision } = await state()
    return post('send', { prompt, threadId, revision, operationId: crypto.randomUUID() })
  }
  async function send(prompt: string, threadId?: string) {
    const res = await submit(prompt, threadId)
    assert.equal(res.status, 200)
    return res.json()
  }
  async function state() {
    const res = await get('state')
    assert.equal(res.status, 200)
    return res.json()
  }
  async function done() {
    for (;;) {
      const result = await state()
      if (!result.active) return result
      await delay(80, undefined, { signal })
    }
  }
  return { get, post, upload, submit, send, state, done }
}

function trialEnvironment(kind: 'tools' | 'external' | 'both') {
  const root = mkdtempSync(join(tmpdir(), 'hg-workbench-tool-'))
  try {
    const source = join(root, 'prices.txt')
    writeFileSync(source, 'trial-only-price')
    const lock = runtimeLock('prices', { source, sha256: runtimeTree(source).sha256, version: '1', runtime: 'data' })
    return {
      id: 'example', digest: '1'.repeat(64),
      components: [
        ...(kind === 'external' ? [] : [{ id: lock.id, type: 'runtime' }]),
        ...(kind === 'tools' ? [] : [{ id: 'portal', type: 'web' }]),
      ],
      runtimes: kind === 'external' ? [] : [lock],
    }
  } finally {
    rmSync(root, { recursive: true })
  }
}

for (const harness of ['pi', 'opencode', 'deepseek-harness'] as const) {
  test(harness + ' invokes installed MCP in a daily tryout and the delivered workbench',
    { ...nativeFixture(harness), timeout: 90_000 }, async t => {
      const tool = { name: harness === 'opencode' ? 'hg_case-tool_run' : 'mcp__hg_case_tool__run',
        args: { input: 'checked-entry' } }
      const bench = await nativeWorkbench(t, harness, (res, index) =>
        chatReply(res, index, index % 2 ? tool : undefined), 'openai-completions', undefined, [workbenchMcp])
      await tryInstalledMcp(t, bench)
      const api = client(await bench.open(), t.signal)
      await api.send('使用本地工具。')
      const turn = (await api.done()).thread.turns[0]
      assert.equal(turn.state, 'completed', turn.error)
      assert.equal(bench.requests.length, 4)
      assert(bench.requests[3].payload.includes('CHECKED-ENTRY'))
    })

  test(harness + ' invokes the installed Python package after its original source is gone',
    { ...nativeFixture(harness), timeout: 90_000 }, async t => {
      const { packages, command, component } = await workbenchPackage(t)
      const tool = { name: harness === 'opencode' ? 'shell' : 'bash',
        args: { description: '计算总额', command: 'python3 ' + command } }
      const bench = await nativeWorkbench(t, harness, (res, index) =>
        chatReply(res, index, index === 1 ? tool : undefined), 'openai-completions', undefined, [component])
      await bench.open()
      await bench.stop()
      rmSync(packages, { recursive: true })
      const api = client(await bench.open(), t.signal)
      await api.send('计算总额。')
      const result = await api.done()
      const turn = result.thread.turns[0]
      assert.equal(turn.state, 'completed', turn.error)
      assert.equal(await (await api.get('download?path=total.txt')).text(), '21')
    })

  test(harness + ' uses the same relative input and output paths in a trial and its delivered workbench',
    { ...nativeFixture(harness), timeout: 90_000 }, async t => {
      const orders = JSON.stringify([{ order: '0007', ready: false }, { order: '0012', ready: true }])
      const prompt = '从 orders.json 提取可发货订单到 picks.json。'
      const command = './.agents/skills/binary-receipt/scripts/picks.py'
      const name = harness === 'opencode' ? 'shell' : 'bash'
      const tool = { name, args: { description: '提取订单', command } }
      const bench = await nativeWorkbench(t, harness, (res, index) =>
        chatReply(res, index, index % 2 ? tool : undefined))
      const { run, runtime, report, archive } = bench
      const { harnessVersion } = run
      const trial = await answerAdapters[harness].answer({
        skills: inspectZip(archive).skills, harnessVersion, harnessBin: runtime.binaries![harness].get(harnessVersion),
        launcher: launcherFor(runtime, harness, harnessVersion), dependencySha256: report.target.dependencySha256,
        model: answerModel(run, runtime), prompt, signal: t.signal, onActivity() {},
        files: { inputs: { 'orders.json': orders }, outputs: ['picks.json'] },
      })
      const expected = trial.artifacts?.['picks.json']
      assert.equal(expected, '["0012"]')
      const api = client(await bench.open(), t.signal)
      assert.equal((await api.upload('orders.json', Buffer.from(orders))).status, 200)
      await api.send(prompt)
      const result = await api.done()
      assert.equal(result.thread.turns[0].state, 'completed', result.thread.turns[0].error)
      assert.deepEqual(result.files, [
        { path: 'orders.json', size: orders.length }, { path: 'picks.json', size: expected.length },
      ])
      assert.equal(await (await api.get('download?path=picks.json')).text(), expected)
      assert.equal(bench.requests.length, 4)

      // Remove the old output so reopening must actually rerun the script.
      assert.equal((await api.post('delete', { path: 'picks.json', revision: result.revision })).status, 200)
      await bench.stop()
      const root = join(bench.home, 'workbenches')
      const script = join(root, readdirSync(root)[0], 'project', command)
      chmodSync(script, 0o600)
      await assert.rejects(bench.open(), { code: 'changed' })
      assert.equal(statSync(script).mode & 0o777, 0o600)
      chmodSync(script, 0o500)
      const restored = client(await bench.open(), t.signal)
      await restored.send(prompt, result.thread.id)
      const next = await restored.done()
      assert.equal(next.thread.turns[1].state, 'completed', next.thread.turns[1].error)
      assert.equal(await (await restored.get('download?path=picks.json')).text(), expected)
      assert.equal(statSync(script).mode & 0o777, 0o500)
      assert.equal(bench.requests.length, 6)
    })

  test(harness + ' runs the installed script and resumes only this conversation with the same files',
    { ...nativeFixture(harness), timeout: 90_000 }, async t => {
      const command = 'python3 .agents/skills/binary-receipt/scripts/report.py'
      const kind = harness === 'pi' ? 'tools' : harness === 'opencode' ? 'external' : 'both'
      const bench = await nativeWorkbench(t, harness, (res, index) => {
        const name = harness === 'opencode' ? 'shell' : 'bash'
        const tool = { name, args: { description: '生成报告', command } }
        chatReply(res, index, index === 1 ? tool : undefined, index === 2 ? '已生成 X814。' : '继续完成。')
      }, 'openai-completions', [trialEnvironment(kind)])
      const status = () => bench.benches.status(bench.run, bench.runtime, () => bench.archive)
      const scope = { taskEnvironment: kind, model: bench.runtime.actor.model }
      assert.deepEqual(status(), { state: 'stopped', ...scope })
      const base = await bench.open()
      assert.deepEqual(status(), { state: 'running', ...scope,
        active: { sha256: bench.digest, harnessVersion: bench.run.harnessVersion, disk: 'verified' } })
      const api = client(base, t.signal)
      const initial = await api.state()
      assert.equal(bench.requests.length, 0)
      assert.equal(initial.harness, harness)
      assert.equal(initial.harnessVersion, bench.run.harnessVersion)
      assert.equal(initial.sha256, bench.digest)
      assert.deepEqual(initial.components, ['report-policy', 'binary-receipt'])
      assert.deepEqual(initial.threads, [])
      const bytes = Buffer.alloc(300_000)
      bytes.set([0xff, 0x00, 0x01])
      assert.equal((await api.upload('data.bin', bytes)).status, 200)
      const { threadId } = await api.send('生成 R029 号报告。')
      const first = await api.done()
      assert.equal(first.thread.id, threadId)
      assert.equal(first.thread.turns[0].state, 'completed', first.thread.turns[0].error)
      assert.equal(first.thread.turns[0].output, '已生成 X814。')
      const { progress } = first.thread.turns[0]
      assert.equal(progress?.requests, 2)
      assert.equal(progress.capture, 'complete')
      assert.ok(progress.durationMs >= 0)
      assert.deepEqual(progress.tools, [{ kind: 'python', succeeded: 1, failed: 0, unknown: 0 }])
      assert.doesNotMatch(JSON.stringify(progress), /X814|report|\.bin|private-|binary-receipt|\.py/)
      assert.deepEqual(first.files.map((f: { path: string }) => f.path), ['data.bin', 'reports/报告.bin'])
      for (const path of ['AGENTS.md', '.agents/skills/binary-receipt/scripts/report.py', 'history.sqlite'])
        assert.equal((await api.get('download?path=' + encodeURIComponent(path))).status, 404)
      assert.doesNotMatch(JSON.stringify(first), /private-|private terminal output|\/tmp\/|model.sock/)
      assert.match(bench.requests[0].payload, /X712/)
      assert.match(bench.requests[1].payload, /private terminal output/)
      for (const request of bench.requests) {
        assert.equal(request.auth, 'Bearer ' + bench.runtime.actor.apiKey)
        assert.equal(request.path, '/v1/chat/completions')
        assert.equal(JSON.parse(request.payload).model, bench.runtime.actor.model)
        assert.ok(!request.payload.includes(bench.runtime.actor.apiKey))
        assert.doesNotMatch(request.payload, /trial-only-price/)
      }
      await bench.stop()
      const reopened = await bench.open()
      assert.notEqual(reopened.pathname, base.pathname)
      const again = client(reopened, t.signal)
      assert.deepEqual((await again.state()).thread.turns[0].progress, progress)
      const download = await again.get('download?path=' + encodeURIComponent('reports/报告.bin'))
      assert.equal(download.status, 200)
      assert.equal(download.headers.get('content-type'), 'application/octet-stream')
      assert.match(download.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''%/)
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes.reverse())
      await again.send('接下来呢？', threadId)
      const second = await again.done()
      assert.equal(second.thread.turns[1].output, '继续完成。', second.thread.turns[1].error)
      assert.equal(second.thread.turns[1].progress.requests, 1)
      assert.deepEqual(second.thread.turns[1].progress.tools, [])
      assert.deepEqual(second.thread.turns[0].progress, progress)
      assert.deepEqual(second.files, first.files)
      const continued = JSON.parse(bench.requests[2].payload).messages
      const index = continued.findIndex((message: { content: string }) => message.content === '生成 R029 号报告。')
      assert.equal(continued[index].role, 'user')
      assert.deepEqual(continued[index + 1], { role: 'assistant', content: '已生成 X814。' })
      assert.match(JSON.stringify(continued[index + 2]), /接下来呢/)
      assert.doesNotMatch(bench.requests[2].payload, /private-thinking|private terminal output|durationMs|执行记录/)
    })
}

test('a successful Pi response can include a failed tool without retaining its command or output',
  { ...nativeFixture('pi'), timeout: 60_000 }, async t => {
    const bench = await nativeWorkbench(t, 'pi', (res, index) => {
      const command = 'echo synthetic-private-error >&2; exit 2'
      chatReply(res, index, index === 1 ? { name: 'bash', args: { command } } : undefined)
    })
    const api = client(await bench.open(), t.signal)
    await api.send('核对工具执行情况。')
    const state = await api.done()
    const [turn] = state.thread.turns
    assert.equal(turn.state, 'completed', turn.error)
    assert.deepEqual(turn.progress.tools, [{ kind: 'shell', succeeded: 0, failed: 1, unknown: 0 }])
    assert.match(bench.requests[1].payload, /synthetic-private-error/)
    assert.doesNotMatch(JSON.stringify(state), /synthetic-private-error|exit 2|private-thinking/)
    await bench.stop()
    const root = join(bench.home, 'workbenches')
    const db = new DatabaseSync(join(root, readdirSync(root)[0], 'history.sqlite'))
    try {
      const record = db.prepare('SELECT progress FROM turns').get()
      assert.deepEqual(JSON.parse(String(record!.progress)), turn.progress)
    } finally { db.close() }
  })

test('artifact privacy checks preserve binary bytes and ordinary JSON and reject credentials', () => {
  const key = 'synthetic-test-credential'
  const data = Buffer.of(0, 127, 1, 0, 255, 13)
  assert.equal(privateWorkbenchFile('chart.bin', data, key), false)
  assert.deepEqual(data, Buffer.of(0, 127, 1, 0, 255, 13))
  assert.equal(privateWorkbenchFile('schema.json', Buffer.from('{"api_key":"<string>"}'), key), false)
  assert.equal(privateWorkbenchFile(key + '.json', data, key), true)
  assert.equal(privateWorkbenchFile('chart.bin', Buffer.from(key, 'utf16le'), key), true)
  assert.equal(privateWorkbenchFile('notes.txt', Buffer.from('Bearer sk-live-secret1234567890'), key), true)
})

test('generated sensitive data rolls back the entire turn and never enters the next file snapshot',
  { ...nativeFixture('pi'), timeout: 60_000 }, async t => {
    const bench = await nativeWorkbench(t, 'pi', (res, index) => {
      const command = `echo changed > order.txt && printf '{"api_key":"sk-%s"}' synthetic-secret-12345 > report.txt`
      chatReply(res, index, index === 1 ? { name: 'bash', args: { command } } : undefined)
    })
    const api = client(await bench.open(), t.signal)
    assert.equal((await api.upload('notes.txt', Buffer.from(bench.runtime.actor.apiKey))).status, 400)
    assert.equal((await api.upload('order.txt', Buffer.from('original'))).status, 200)
    const { threadId } = await api.send('生成报告。')
    const rejected = await api.done()
    assert.equal(rejected.thread.turns[0].state, 'failed')
    assert.doesNotMatch(JSON.stringify(rejected), /synthetic-secret|api_key/)
    assert.equal((await api.get('download?path=report.txt')).status, 404)
    assert.equal(await (await api.get('download?path=order.txt')).text(), 'original')
    await api.send('继续。', threadId)
    const next = await api.done()
    assert.equal(next.thread.turns[1].state, 'completed')
    assert.deepEqual(next.files, [{ path: 'order.txt', size: 8 }])
    assert.doesNotMatch(bench.requests[2].payload, /synthetic-secret|生成报告。/)
  })

test('a stale or cross-origin request cannot mutate a workspace or interrupt another turn',
  { ...nativeFixture('pi'), timeout: 60_000 }, async t => {
    const started = Promise.withResolvers<void>()
    const stopping = Promise.withResolvers<void>()
    const bench = await nativeWorkbench(t, 'pi', (res, index) => {
      if (index === 1) chatReply(res, index, { name: 'bash', args: { command: 'echo changed > input.txt' } })
      if (index === 2) started.resolve()
      if (index === 3) chatReply(res, index, { name: 'bash', args: { command: 'echo changed > .pi' } })
      if (index === 4) chatReply(res, index)
      if (index === 5) res.writeHead(403).end('private provider error')
      if (index === 6) stopping.resolve()
    })
    const base = await bench.open()
    const api = client(base, t.signal)
    const page = await fetch(base)
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
    assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
    assert.equal((await fetch(new URL('/api/state', base))).status, 404)
    for (const origin of ['https://other.invalid', undefined]) {
      const response = await fetch(new URL('api/send', base), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin && { Origin: origin }) },
        body: JSON.stringify({ prompt: 'cross-origin' }),
      })
      assert.equal(response.status, 403)
    }
    assert.equal((await api.submit('\u0000')).status, 400)
    assert.equal((await api.submit('hi', 'unknown')).status, 404)
    assert.equal((await api.upload('../AGENTS.md', Buffer.of(1))).status, 400)
    assert.equal((await api.upload('input.txt', Buffer.from('unchanged'))).status, 200)
    assert.equal((await api.upload('input.txt', Buffer.from('changed'))).status, 409)
    assert.equal(bench.requests.length, 0)
    const { threadId, turnId } = await api.send('中断演示。')
    await started.promise
    for (let i = 0; i < 3; i++) {
      const current = (await api.state()).thread.turns[0]
      assert.deepEqual(current.progress, { requests: 2 })
      assert.match(current.activity, /答题模型请求 2，等待响应/)
      assert.ok(current.elapsedMs >= 0)
    }
    assert.equal(bench.requests.length, 2)
    assert.equal((await api.submit('busy')).status, 409)
    assert.equal((await api.upload('data.txt', Buffer.of(1))).status, 409)
    assert.equal((await api.get('download?path=input.txt')).status, 409)
    assert.equal((await api.post('interrupt', { turnId: 'stale' })).status, 409)
    assert.equal((await api.post('interrupt', { turnId })).status, 200)
    const interrupted = (await api.state()).thread.turns[0]
    assert.equal(interrupted.state, 'interrupted')
    assert.equal(interrupted.progress.requests, 2)
    assert.equal(interrupted.progress.capture, 'partial')
    assert.deepEqual(interrupted.progress.tools, [{ kind: 'shell', succeeded: 1, failed: 0, unknown: 0 }])
    assert.doesNotMatch(JSON.stringify(interrupted.progress), /input\.txt|echo/)
    assert.equal(await (await api.get('download?path=input.txt')).text(), 'unchanged')
    await api.send('无效文件。', threadId)
    const unsafe = await api.done()
    assert.equal(unsafe.thread.turns[1].state, 'failed')
    assert.equal(unsafe.thread.turns[1].progress.requests, 2)
    assert.match(unsafe.thread.turns[1].error, /文件/)
    assert.deepEqual(unsafe.files, [{ path: 'input.txt', size: 9 }])
    await api.send('接口异常。', threadId)
    const failed = await api.done()
    assert.equal(failed.thread.turns[2].state, 'failed')
    assert.equal(failed.thread.turns[2].progress.requests, 1)
    assert.doesNotMatch(JSON.stringify(failed), /private provider error/)
    assert.doesNotMatch(bench.requests[4].payload, /中断演示|无效文件/)
    await api.send('停止工作台。', threadId)
    await stopping.promise
    await bench.stop()
    await assert.rejects(api.get('state'))
    const restored = client(await bench.open(), t.signal)
    const reopened = (await restored.state()).thread.turns
    assert.equal(reopened[3].state, 'interrupted')
    assert.equal(reopened[3].progress.requests, 1)
    assert.deepEqual(reopened[0].progress, interrupted.progress)
    assert.equal(await (await restored.get('download?path=input.txt')).text(), 'unchanged')
    const root = join(bench.home, 'workbenches')
    const directory = join(root, readdirSync(root)[0])
    const installed = join(directory, 'project/.agents/skills/binary-receipt/SKILL.md')
    writeFileSync(installed, 'modified')
    assert.equal((await restored.submit('modified')).status, 409)
    await bench.stop()
    await assert.rejects(bench.open(), { code: 'changed' })
    assert.equal(bench.requests.length, 6)
  })

function reply(res: ServerResponse, index: number) {
  const model = 'gpt-5.4', id = 'resp_' + index, text = '已完成 ' + index
  const item = { id: 'msg_' + index, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function event(type: string, data: object) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  }
  event('response.created', { response: { id, model } })
  event('response.output_item.added', { output_index: 0, item: { ...item, content: [] } })
  event('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
  event('response.output_text.delta', { output_index: 0, content_index: 0, delta: text })
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', { response: { id, model, status: 'completed', object: 'response', output: [item] } })
  res.end()
}

test('DeepSeek Harness keeps the selected Responses wire and recovers interrupted records without replaying them',
  { ...nativeFixture('deepseek-harness'), timeout: 60_000 }, async t => {
    const bench = await nativeWorkbench(t, 'deepseek-harness', reply, 'openai-responses')
    const { benches, runtime, run, digest, home } = bench
    const mismatch = { ...runtime, actor: { ...runtime.actor, wireApi: 'openai-completions' as const } }
    await assert.rejects(benches.open(run, mismatch, digest, () => bench.archive), { code: 'wrong_model' })
    const first = client(await bench.open(), t.signal)
    const { threadId } = await first.send('首轮。')
    const result = await first.done()
    assert.equal(result.thread.turns[0].output, '已完成 1', result.thread.turns[0].error)
    assert.equal(result.thread.turns[0].progress.requests, 1)
    await bench.stop()
    // Simulate a hard stop after recording an input, before committing the response.
    const root = join(home, 'workbenches')
    const db = new DatabaseSync(join(root, readdirSync(root)[0], 'history.sqlite'))
    // Simulate a pre-journal completed turn and a newer turn whose relay
    // checkpoint reached disk but whose final trace was lost.
    db.exec('UPDATE turns SET progress=NULL')
    db.prepare("INSERT INTO turns(id,thread,startedAt,model,prompt,state,progress) VALUES('lost',?,1,'fixture','不可回放','running',?)")
      .run(threadId, JSON.stringify({ requests: 3 }))
    db.close()
    const next = client(await bench.open(), t.signal)
    const reopened = (await next.state()).thread.turns
    assert.equal(reopened[0].progress, undefined)
    assert.equal(reopened[1].state, 'interrupted')
    assert.deepEqual(reopened[1].progress, { requests: 3 })
    await next.send('继续。', threadId)
    assert.equal((await next.done()).thread.turns[2].output, '已完成 2')
    assert.equal(bench.requests[1].path, '/v1/responses')
    const body = JSON.parse(bench.requests[1].payload)
    assert.equal(body.store, false)
    assert.match(JSON.stringify(body.input), /已完成 1/)
    assert.doesNotMatch(bench.requests[1].payload, /不可回放/)
  })
