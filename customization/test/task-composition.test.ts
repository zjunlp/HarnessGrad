import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { ActivityTrace } from '../contract.ts'
import { planEnvironment, taskEnvironments } from '../src/environments/catalog.ts'
import { publicOperationFacts } from '../src/environments/component.ts'
import { EnvironmentIntegrityError } from '../src/environments/protocol.ts'
import { checkComponentHistory } from '../src/environments/composition.ts'
import { readEvidence } from '../src/environments/runner.ts'
import { sha256 } from '../src/environments/store.ts'
import { recoverWorkspace, runTask } from '../src/environments/workspace.ts'
import { checkTaskEnvironment } from '../src/evaluation/environment.ts'

const custom = `
const { appendFileSync } = require('node:fs')
module.exports = opts => ({
  identity: opts.version,
  async open({ id }) {
    const log = verb => appendFileSync(opts.audit, id + '.' + verb + ' ')
    log('open')
    if (opts.broken) throw Error('sensitive-operator-message')
    return {
      tools: { save: 'record', check: 'inspect' },
      async invoke(tool, data) {
        log(tool)
        if (data.unknown) throw Error('response missing after side effect')
        if (data.echo) return data.echo
        return data.reject ? { error: 'rejected' } : { result: tool }
      },
      facts(tool) { return tool === 'save' ? opts.receipt : undefined },
      async finish() {
        log('finish')
        return { status: 'pass', reason: 'success' }
      },
      async close() { log('close') }
    }
  }
})
`

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-composition-'))
  const path = join(root, 'custom.cjs')
  const audit = join(root, 'history')
  const registry = join(root, 'profiles.json')
  const prior = process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  process.env.HG_CUSTOMIZATION_ENVIRONMENTS = registry
  t.after(() => {
    if (prior === undefined) delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
    else process.env.HG_CUSTOMIZATION_ENVIRONMENTS = prior
    rmSync(root, { recursive: true, force: true })
  })
  writeFileSync(path, custom)
  const providers = { custom: { path, sha256: sha256(custom) } }
  const first = { type: 'custom', id: 'first', config: { audit, version: 'v1' } }
  const second = { type: 'custom', id: 'second', needs: ['first'], config: { audit, version: 'v2' } }
  const rules = { type: 'audit', id: 'rules', config: { required: ['second.save'],
    forbidden: ['first.save'], before: [['first.check','second.save']] } }
  const register = (...components: object[]) => writeFileSync(registry, JSON.stringify({
    providers, environments: [{ id: 'task', title: 'Application', components }],
  }))
  register(first, second, rules)
  const attempt = { root, projectId: 'project', attemptId: 'attempt', operationId: 'op', version: '1', prompt: 'Task' }
  return { path, audit, first, second, rules, register, attempt }
}

function call(socketPath: string, path: string, data = {}) {
  return new Promise<unknown>((resolve, reject) => {
    request({ socketPath, path, method: 'POST', agent: false }, res => json(res).then(resolve,reject))
      .on('error', reject).end(JSON.stringify(data))
  })
}
const body = { output: 'submitted', skillRead: null }

test('registry pins code and config without exposing sources, and requires a topological component order', t => {
  const { path, register, first, second } = fixture(t)
  const plan = planEnvironment('task')
  assert.ok(!JSON.stringify(taskEnvironments()).includes('history'))
  assert.throws(() => planEnvironment('undeclared'))
  register(second, first)
  assert.throws(() => planEnvironment('task'))
  register(first, first)
  assert.throws(() => taskEnvironments())
  register(first)
  assert.notEqual(plan.digest, planEnvironment('task').digest)
  writeFileSync(path, custom + '\n// modified')
  assert.throws(() => planEnvironment('task'))
})

test('capability discovery uses public declarations without executing a provider or exporting private configuration', t => {
  const { register, first, path, rules } = fixture(t)
  rmSync(path)
  const web = { type: 'web', id: 'web', config: {
    checks: [{ selector: '#private-check' }], login: { passwordEnv: 'PRIVATE_PASSWORD', allowReauthenticate: true },
    receipt: { path: '/private/lookup' }, origin: 'https://private.invalid',
  } }
  const custom = { ...first, capabilities: { tools: { check: 'Inspect' }, recovery: ['check'], config: 'private' } }
  const sim = { type: 'simulation', id: 'sim', config: { adapter: 'robocasa', cameras: ['private-camera'], task: 'private-task', limit: 50 } }
  register(web, sim, { type: 'runtime', id: 'cmd', config: { produce: 'private-output', source: 'private-host' } },
    { type: 'repository', id: 'repo', config: { tests: ['private-script'] } }, rules, custom)
  const listing = taskEnvironments()
  assert.doesNotMatch(JSON.stringify(listing), /private|history|second.save|first.check|first.save/i)
  const [site, simulation, command, repo, audit, extra] = listing[0].components.map(entry => entry.capabilities!)
  assert.deepEqual(site.recovery, ['observe', 'navigate', 'status', 'reauthenticate'])
  assert.ok(site.operations.includes('click') && site.tools?.fill && site.limits.length)
  assert.deepEqual(simulation.operations, ['observe', 'step', 'frame'])
  assert.deepEqual(simulation.recovery, ['observe'])
  assert.match(simulation.limits.join(' '), /50.*32/)
  register({ ...sim, config: { ...sim.config, adapter: 'cart' } })
  assert.match(taskEnvironments()[0].components[0].capabilities!.limits.join(' '), /50.*50/)
  assert.ok(command.tools?.run && repo.operations.some(description => description.includes('/repo')))
  assert.deepEqual(audit.operations, [])
  assert.deepEqual(extra, { operations: ['check'], tools: { check: 'Inspect' }, recovery: ['check'], limits: [] })
  register({ ...web, config: {} }, { ...sim, config: {} }, first)
  const [limited, noCamera, dynamic] = taskEnvironments()[0].components.map(entry => entry.capabilities!)
  assert.ok(!limited.tools?.status && !limited.tools?.reauthenticate && !noCamera.tools?.frame)
  assert.ok(!dynamic.operations.length && dynamic.limits.length)
  register({ ...custom, capabilities: { tools: {}, recovery: ['missing'] } })
  assert.throws(taskEnvironments)
  register({ ...custom, capabilities: { tools: { check: 'password=sk-synthetic-private' } } })
  assert.throws(taskEnvironments)
  register({ ...custom, capabilities: { tools: { check: 'Run /home/operator/private.py' } } })
  assert.throws(taskEnvironments)
})

test('declared extension operations must exist on that live component before dispatch', async t => {
  const { register, first, attempt } = fixture(t)
  register({ ...first, capabilities: { tools: { missing: 'Inspect' } } })
  let dispatched = false
  await assert.rejects(runTask({ ...attempt, plan: planEnvironment('task') }, () => {
    dispatched = true
    return body
  }), /任务组件启动失败/)
  assert.equal(dispatched, false)
})

test('only safe, provider-observed facts enter progress and sealed history, separately from the call outcome', async t => {
  const { attempt, register, first, second, rules } = fixture(t)
  const facts = { effect: 'rejected', reason: 'receipt_rejected', httpStatus: 200, path: '/orders', recovery: ['check'] }
  const receipt = { ...facts, recovery: ['check', 'check', 'not_available'], body: 'private-response' }
  register(first, { ...second, config: { ...second.config, receipt } }, rules)
  const traces: ActivityTrace[] = []
  const { answer, receipt: sealed } = await runTask({
    ...attempt, plan: planEnvironment('task'), onComponent: (_, trace) => { if (trace) traces.push(trace) },
  }, async ({ files }) => {
    const socket = files!.componentSocket!
    assert.deepEqual(await call(socket, '/first/check', {
      echo: { result: 'ok', facts: { effect: 'confirmed', reason: 'private-actor' } },
    }), { result: 'ok' })
    assert.deepEqual(await call(socket, '/second/save', { input: 'private-input' }), { result: 'save', facts })
    await call(socket, '/first/check', { reject: true })
    return body
  })
  const [a, b, audit] = answer.environment!.components
  assert.equal(a.calls[0].facts, undefined)
  assert.deepEqual(b.calls[0].facts, facts)
  assert.equal(b.calls[0].ok, true)
  assert.equal(a.calls[1].ok, false)
  assert.deepEqual(a.calls[1].facts, { reason: 'tool_error' })
  assert.equal(audit.status, 'fail')
  assert.equal(audit.details?.missing, 1)
  const calls = [a.calls[0], b.calls[0], a.calls[1]]
  assert.deepEqual(calls.map(c => c.sequence), [1, 2, 3])
  assert.ok(calls.every(c => Number.isSafeInteger(c.durationMs) && c.durationMs! >= 0))
  assert.deepEqual(traces.map(t => t.state), ['started', 'completed', 'started', 'completed', 'started', 'rejected'])
  assert.deepEqual(traces.flatMap(t => t.operation ?? []), calls.map(({ tool, digest, ...operation }) => operation))
  const { events } = readEvidence(attempt.root, attempt.projectId, sealed)
  assert.doesNotMatch(JSON.stringify({ traces, events, answer }), /private-|not_available/)
  assert.deepEqual(recoverWorkspace(attempt.root, attempt.projectId, attempt.operationId)?.answer, answer)
  b.calls[0].facts!.effect = 'confirmed'
  assert.throws(() => checkComponentHistory(events, answer.environment!), EnvironmentIntegrityError)
})

test('facts reject arbitrary error text, secrets, URLs, untrusted statuses and unknown recovery tools', () => {
  for (const path of ['//other', '/%2f', '/a/../b', '/a?private', '/a#b', '/tmp/private', '/token/123', 'https://user:pass@example.com']) {
    assert.equal(publicOperationFacts({
      path, httpStatus: 200.5, effect: 'pass', reason: 'private-error', recovery: ['private', 2], extra: 'ignored',
    }, { observe: 'Read' }), undefined)
  }
  assert.deepEqual(publicOperationFacts({ path: '/tokens/count', recovery: ['status', 'tokenize', 'sk-synthetic-private'] }),
    { path: '/tokens/count', recovery: ['status', 'tokenize'] })
})

test('one journal binds interleaved tool calls to the final checks and never trusts actor-injected evidence', async t => {
  const { audit, attempt, path } = fixture(t)
  const plan = planEnvironment('task')
  const { answer, receipt } = await runTask({ ...attempt, plan }, async ({ files }) => {
    await call(files!.componentSocket!, '/first/check')
    await call(files!.componentSocket!, '/second/save')
    return { ...body, environment: { id: 'forged', digest: plan.digest, components: [] } }
  })
  const trace = readFileSync(audit, 'utf8')
  assert.equal(trace, 'first.open second.open first.check second.save second.finish first.finish second.close first.close ')
  const report = answer.environment!
  assert.equal(report.id, 'task')
  assert.equal(report.components[2].status, 'pass')
  const submission = { ...answer, durationMs: 1 }
  assert.equal(checkTaskEnvironment('task', submission, plan.digest).status, 'pass')
  assert.equal(checkTaskEnvironment('task', submission, 'other').status, 'uncertain')
  assert.equal(checkTaskEnvironment('task', submission).status, 'uncertain')
  const { events } = readEvidence(attempt.root, attempt.projectId, receipt)
  assert.throws(() => checkComponentHistory(events.filter(e => e.id !== 'component-request-2'), report),
    EnvironmentIntegrityError)
  rmSync(path)
  assert.deepEqual(recoverWorkspace(attempt.root, attempt.projectId, attempt.operationId)?.answer, answer)
  assert.equal(readFileSync(audit, 'utf8'), trace)
})

test('a later success cannot repair an earlier order violation or erase a forbidden call', async t => {
  const { attempt } = fixture(t)
  const plan = planEnvironment('task')
  const { answer } = await runTask({ ...attempt, plan }, async ({ files }) => {
    await call(files!.componentSocket!, '/first/check', { reject: true })
    await call(files!.componentSocket!, '/second/save')
    await call(files!.componentSocket!, '/first/check')
    await call(files!.componentSocket!, '/first/save', { reject: true })
    return body
  })
  assert.deepEqual(answer.environment?.components[2].details, { prohibited: true, reversed: true, missing: 0 })
  assert.equal(checkTaskEnvironment('task', { ...answer, durationMs: 0 }, plan.digest).status, 'fail')
})

test('a partial start closes previous components and prevents dispatch', async t => {
  const { attempt, register, first, second, audit } = fixture(t)
  register(first, { ...second, config: { ...second.config, broken: true } })
  let called = false
  await assert.rejects(runTask({ ...attempt, plan: planEnvironment('task') }, async () => {
    called = true
    return body
  }))
  assert.equal(called, false)
  assert.equal(readFileSync(audit, 'utf8'), 'first.open second.open first.close ')
})

test('a lost acknowledgement stops later tools and blocks automatic replay of a write', async t => {
  const { attempt, audit } = fixture(t)
  const plan = planEnvironment('task')
  const traces: ActivityTrace[] = []
  await assert.rejects(runTask({ ...attempt, plan, onComponent: (_, trace) => { if (trace) traces.push(trace) } }, async ({ files }) => {
    await call(files!.componentSocket!, '/second/save', { unknown: true })
    await call(files!.componentSocket!, '/second/save')
    return body
  }), EnvironmentIntegrityError)
  assert.deepEqual(traces.map(trace => trace.state), ['started', 'failed'])
  assert.partialDeepStrictEqual(traces[1].operation, {
    sequence: 1, ok: false, facts: { effect: 'unknown', reason: 'response_lost' },
  })
  assert.doesNotMatch(JSON.stringify(traces), /side effect/)
  await assert.rejects(runTask({ ...attempt, plan }, () => assert.fail('must not replay')))
  assert.equal(readFileSync(audit, 'utf8'), 'first.open second.open second.save second.close first.close ')
})
