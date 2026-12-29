import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import { promisify } from 'node:util'
import type { Run, Status } from '../contract.ts'
import { checkObservationConsole } from './observe-console.ts'
import { reply } from './responses-fixture.ts'
import { chatReply } from './workbench-live.ts'

const root = process.env.HG_HARNESS_INSTALL_ROOT || process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT
const pi = process.env.HG_CUSTOMIZATION_PI_BIN
const fileProbe = {
  observeOnly: true, candidate: 0, prompt: '将当日订单 orders.txt 原样抄到 result.txt。',
  inputs: { 'orders.txt': '首日单号 A-72\n' }, deliverables: ['result.txt'],
}
const nextDay = { ...fileProbe, inputs: { 'orders.txt': '次日单号 B-17\n<img src="untrusted">\n' + 'x'.repeat(128) } }
const textProbe = { observeOnly: true, candidate: 1, prompt: '订单编号 C-25 的前缀是什么？' }
const question = '交班时需要同时保留原始单号吗？'
type PlannerRequest = {
  model: string
  tools: { name: string; parameters?: { properties?: Record<string, unknown> } }[]
  input: { type: string; output?: string }[]
}
type ActorRequest = { messages: { role: string; content: unknown }[] }

test('CLI observations execute the native Pi actor, reuse matching submissions and never grade a trial', {
  skip: root && pi ? false : 'Requires the local Pi planner SDK and a native Pi answer installation',
  timeout: 90_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'hg-observe-cli-'))
  const probes = [fileProbe, fileProbe, nextDay, textProbe]
  const actorCalls: string[] = []
  const callsAtPlannerTurn: number[] = []
  const receipts: {
    diagnosticOnly: boolean
    graded: boolean
    execution: string
    reused: boolean
    durationMs: number
    answer: { output: string; artifacts?: Record<string, string> }
  }[] = []
  let plannerCalls = 0
  let failure: unknown
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/actor/chat/completions') {
        assert.equal(req.headers.authorization, 'Bearer local-actor')
        const { messages } = await json(req) as ActorRequest
        const context = JSON.stringify(messages)
        assert.doesNotMatch(context, /FORMAL-TRIAL|FORMAL-EXPECTED/)
        const text = context.includes(textProbe.prompt)
        const returned = messages.some(m => m.role === 'tool')
        if (!text) assert.ok(context.includes(fileProbe.prompt))
        actorCalls.push(text ? 'text' : returned ? 'file' : 'copy')
        return chatReply(res, actorCalls.length, text || returned ? undefined
          : { name: 'bash', args: { command: 'cat orders.txt > result.txt' } }, text ? 'C' : '已抄录。')
      }
      assert.equal(req.url, '/planner/responses')
      assert.equal(req.headers.authorization, 'Bearer local-planner')
      const { model, tools, input } = await json(req) as PlannerRequest
      const probe = tools.find(tool => tool.name === 'add_probe')
      assert.ok(probe?.parameters?.properties?.observeOnly)
      callsAtPlannerTurn.push(actorCalls.length)
      if (++plannerCalls === 1) return reply(res, model, plannerCalls, {
        name: 'propose_candidate', args: {
          reason: '单独观察订单前缀处理方式。', test: false,
          author: [{ name: 'order-prefix', description: '按单号提取前缀。', body: '保留连字符前的字母。', summary: '提取前缀' }],
        },
      })
      const last = input.findLast(item => item.type === 'function_call_output')
      assert.ok(last?.output)
      const result = JSON.parse(last.output)
      assert.equal(result.error, undefined, 'Planner turn ' + plannerCalls + ' ' + last.output.slice(0,350))
      if (plannerCalls === 2) assert.equal(result.candidate, 1)
      else {
        assert.equal(result.diagnosticOnly, true)
        receipts.push(result)
      }
      assert.ok(receipts.length <= probes.length)
      reply(res, model, plannerCalls, receipts.length === probes.length
        ? { name: 'ask_user', args: { question } }
        : { name: 'add_probe', args: probes[receipts.length] })
    } catch (error) {
      failure ??= error
      res.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port

  // A new private service and Unix socket. Never inherit credentials or use
  // the user's CLI descriptor, model routes, saved settings, or project files.
  const env = { HOME: home, HG_CUSTOMIZATION_DIR: home, TMPDIR: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }
  const service = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts'), '--headless'], {
    cwd: home, env: {
      ...env, HG_HARNESS_INSTALL_ROOT: root, HG_CUSTOMIZATION_PI_BIN: pi, HG_BWRAP_BIN: process.env.HG_BWRAP_BIN,
      HG_CUSTOMIZATION_RESEARCH: 'off', HG_CUSTOMIZATION_TIMEOUT_SECONDS: '60',
      HG_CUSTOMIZATION_PI_WIRE_API: 'openai-responses', HG_CUSTOMIZATION_MODEL: 'gpt-6-luna',
      HG_CUSTOMIZATION_BASE_URL: base + '/planner', HG_CUSTOMIZATION_API_KEY: 'local-planner',
      HG_CUSTOMIZATION_ACTOR_MODEL: 'glm-5.3-flash', HG_CUSTOMIZATION_ACTOR_BASE_URL: base + '/actor',
      HG_CUSTOMIZATION_ACTOR_API_KEY: 'local-actor',
    },
  })
  const closed = once(service, 'close')
  const ready = Promise.withResolvers<void>()
  service.stdout.setEncoding('utf8').on('data', data => { if (data.includes('定制服务已就绪')) ready.resolve() })
  service.stderr.resume()
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    if (service.exitCode === null && service.signalCode === null) service.kill('SIGTERM')
    const timer = setTimeout(() => service.kill('SIGKILL'), 5000).unref()
    await closed
    clearTimeout(timer)
    await rm(home, { recursive: true, force: true })
  })
  await Promise.race([ready.promise, closed.then(() => assert.fail('Temporary service failed to start'))])
  const descriptor = JSON.parse(await readFile(join(home, 'service.json'), 'utf8'))
  assert.equal(descriptor.pid, service.pid)
  const cli = async (...args: string[]) => {
    const entry = join(import.meta.dirname, '../src/cli.ts')
    const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args, '--json'], {
      cwd: home, env, signal: t.signal,
    }).catch(error => {
      const last = error.stdout?.trim().split('\n').at(-1)
      if (!last) throw error
      const run: Run = JSON.parse(last)
      assert.fail(JSON.stringify({ stage: run.stage, error: run.error, steps: run.steps, actorCalls }))
    })
    assert.doesNotMatch(stdout, /local-actor|local-planner/)
    return JSON.parse(stdout.trim().split('\n').at(-1)!)
  }
  const status: Status = await cli('status')
  const version = status.harnesses.find(h => h.id === 'pi')?.versions[0]
  if (!version) return t.skip('No verified native Pi answer installation')
  assert.ok(status.available, status.problem)
  let saved: Run
  try {
    const run: Run = await cli('start', '--harness', 'pi', '--version', version, '--policy', 'specified',
      '--goal', '按交班规则核对并抄录订单。', '--trial', 'FORMAL-TRIAL', '--expected', 'FORMAL-EXPECTED', '--exact', '--follow')
    assert.equal(run.stage, 'waiting', run.error)
    saved = await cli('show', run.id)
    assert.equal(saved.question, question)
    assert.equal(saved.comparisons?.length ?? 0, 0)
    assert.equal(saved.original, undefined)
    assert.equal(saved.candidate, undefined)
    assert.equal(saved.activities.some(a => a.trace?.work === 'grading'), false)
    assert.deepEqual(saved.steps?.filter(s => s.tool === 'add_probe').map(s => s.outcome), probes.map(() => 'done'))
  } finally {
    if (failure) throw failure
  }
  assert.deepEqual(actorCalls, ['copy', 'file', 'copy', 'file', 'text'])
  assert.deepEqual(callsAtPlannerTurn, [0, 0, 2, 2, 4, 5])
  assert.equal(receipts.length, probes.length)
  for (const receipt of receipts) {
    assert.equal(receipt.diagnosticOnly, true)
    assert.equal(receipt.graded, false)
    assert.ok(typeof receipt.execution === 'string' && receipt.execution.length)
    assert.ok(Number.isFinite(receipt.durationMs) && receipt.durationMs >= 0)
  }
  assert.deepEqual(receipts.map(r => r.reused), [false, true, false, false])
  const [first, repeat, changed, text] = receipts
  assert.equal(first.execution, repeat.execution)
  assert.equal(first.durationMs, repeat.durationMs)
  assert.deepEqual(first.answer, repeat.answer)
  assert.equal(first.answer.artifacts?.['result.txt'], fileProbe.inputs['orders.txt'])
  assert.equal(changed.answer.artifacts?.['result.txt'], nextDay.inputs['orders.txt'])
  assert.equal(new Set(receipts.map(r => r.execution)).size, 3)
  assert.equal(text.answer.output, 'C')
  const ids = [first, changed, text].map(r => r.execution)
  assert.deepEqual(saved.publicObservations?.map(r => r.executionIds?.[r.candidateNo ? 'candidate' : 'original']), ids)
  assert.deepEqual(saved.publicObservations?.map(r => r.candidateNo), [0, 0, 1])
  for (const row of saved.publicObservations!) {
    assert.equal(row.observeOnly, true)
    assert.equal(row.originalVerdict, undefined)
    assert.equal(row.candidateVerdict, undefined)
    assert.equal(row.grading, undefined)
  }
  assert.deepEqual(saved.executionHistory?.map(r => r.id), ids)
  for (const [i, entry] of saved.executionHistory!.entries()) {
    assert.equal(entry.status, 'completed')
    assert.equal(entry.grading, undefined)
    assert.equal(entry.trialSubmission, 'verified')
    const file = [fileProbe, nextDay][i]
    if (file) {
      const digest = createHash('sha256').update(file.inputs['orders.txt']).digest('hex')
      assert.partialDeepStrictEqual(entry.trialEvidence?.manifest, [{ path: 'artifacts/result.txt', sha256: digest }])
    }
  }
  await t.test('Console shows ungraded observations, reuse and original artifacts in both languages', {
    skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT || !process.env.HG_CUSTOMIZATION_PYTHON
      ? 'Set HG_CUSTOMIZATION_PLAYWRIGHT and HG_CUSTOMIZATION_PYTHON for Console' : false,
  }, async () => {
    await checkObservationConsole(home, descriptor.socket, saved)
    assert.equal(actorCalls.length, 5)
  })
})
