import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { planEnvironment, taskEnvironments } from '../src/environments/catalog.ts'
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
        return data.reject ? { error: 'rejected' } : { result: tool }
      },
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
  await assert.rejects(runTask({ ...attempt, plan }, async ({ files }) => {
    await call(files!.componentSocket!, '/second/save', { unknown: true })
    await call(files!.componentSocket!, '/second/save')
    return body
  }), EnvironmentIntegrityError)
  await assert.rejects(runTask({ ...attempt, plan }, () => assert.fail('must not replay')))
  assert.equal(readFileSync(audit, 'utf8'), 'first.open second.open second.save second.close first.close ')
})
