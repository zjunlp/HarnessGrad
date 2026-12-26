import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Run } from '../contract.ts'
import { digest, taskInput } from '../src/execution.ts'
import { assemble } from '../src/field/observations.ts'
import { beforeGrading } from '../src/field/observed-environment.ts'
import { publicTaskReport } from '../src/task-environment-context.ts'
import { reviewSignals, signalRecorder, simulationChannels } from '../src/environments/simulation-signals.ts'
import { planEnvironment } from '../src/environments/catalog.ts'
import { ComponentInputError, type ComponentContext } from '../src/environments/component.ts'
import { EnvironmentIntegrityError, EnvironmentStopped } from '../src/environments/protocol.ts'
import { readEvidence } from '../src/environments/runner.ts'
import { simulationProvider } from '../src/environments/simulation-component.ts'
import { sha256 } from '../src/environments/store.ts'
import { recoverWorkspace, runTask } from '../src/environments/workspace.ts'

const claim = { output: '已完成', durationMs: 1, skillRead: null }
const cart = { adapter: 'cart', task: 'Drive', seed: 21, limit: 4 }
const force = { force: [0.5] }
const advance = { step: 0, actions: [force] }

// Unit mass, unit time steps, semi-implicit Euler. Never send the target or
// success signal to the actor. Terminate immediately on reaching the goal.
const worker = String.raw`
import hashlib, json, os, sys, time
assert 'HG_TEST_SECRET' not in os.environ
scene = json.loads(input())
limit, task = scene['limit'], scene['task']
x = v = steps = 0
success = None
def emit(**fields):
    print(json.dumps(dict(observation=dict(
        instruction="Move right", step=steps, horizon=limit, ended=steps == limit or success != None,
        state={"position":[x], "velocity":[v]}, images={}, private="private-evaluator"),
        firstSuccessStep=1 if task == 'Revoke' and steps == 1 else success, **fields)))
emit(reset=dict(horizon=limit, physics=hashlib.sha256(b'0,0').hexdigest(),
    actionSizes=dict(force=1), revision='private-adapter'))
for line in sys.stdin:
    for action in json.loads(line):
        v += action['force'][0]
        x += v
        steps += 1
        if x >= 1.25:
            success = steps
            break
    if task == 'Stall':
        time.sleep(60)
    if task == 'Invalid':
        success = steps + 1
    if task == 'Lost':
        sys.exit(3)
    emit()
    if steps == limit or success != None:
        break
if task == 'BadCleanup':
    sys.exit(3)
`

function context(t: TestContext): ComponentContext {
  const root = mkdtempSync(join(tmpdir(), 'hg-sim-component-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return {
    root, projectId: 'unit', operationId: 'op', attemptId: 'a', version: 'v1', id: 'robot', mounts: [],
    signal: t.signal,
  }
}

function fixture(t: TestContext, task = cart.task, signals?: unknown) {
  const ctx = context(t)
  const file = join(ctx.root, 'cart.py')
  const profile = join(ctx.root, 'profile.json')
  writeFileSync(file, worker)
  writeFileSync(profile, JSON.stringify({ environments: [{
    id: 'physics', title: 'Physics', components: [{ id: ctx.id, type: 'simulation', config: { ...cart, task, signals } }],
  }] }))
  const original = process.env
  process.env = { ...original, HG_CUSTOMIZATION_SIMULATORS: ctx.root,
    HG_CUSTOMIZATION_ENVIRONMENTS: profile, HG_TEST_SECRET: 'private-sentinel' }
  delete process.env.HG_CUSTOMIZATION_SIMULATION_PYTHON
  t.after(() => { process.env = original })
  return { ctx, file }
}

async function call(socketPath: string, tool: string, body: object, status = 200) {
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    request({ socketPath, path: '/robot/' + tool, method: 'POST', agent: false }, resolve)
      .on('error', reject).end(JSON.stringify(body))
  })
  const result = await json(response)
  assert.equal(response.statusCode, status)
  return result as { state: { position: number[] }; step: number; ended: boolean }
}

test('the actor drives a custom environment through workspace RPC, with private evidence and collect-only recovery', async t => {
  const { ctx, file } = fixture(t)
  const job = { ...ctx, prompt: 'Drive', plan: planEnvironment('physics') }
  const run = await runTask(job, async ({ files }) => {
    const socket = files!.componentSocket!
    assert.doesNotMatch(JSON.stringify(files!.components), /private|cart\.py|\/tmp|firstSuccess|reset/)
    const observe = await call(socket, 'observe', {})
    assert.deepEqual(observe, {
      instruction: 'Move right', step: 0, horizon: 4, ended: false, cameras: [],
      state: { position: [0], velocity: [0] }, actionSizes: { force: 1 },
    })
    await call(socket, 'step', { ...advance, firstSuccessStep: 1 }, 400)
    const next = await call(socket, 'step', advance)
    assert.equal(next.state.position[0], 0.5)
    await call(socket, 'step', advance, 400)
    const done = await call(socket, 'step', { step: next.step, actions: [force, force, force] })
    assert.equal(done.step, 2)
    assert.equal(done.state.position[0], 1.5)
    assert.equal(done.ended, true)
    assert.doesNotMatch(JSON.stringify(done), /private|firstSuccess|reset|physics/)
    await call(socket, 'step', { ...advance, step: done.step }, 400)
    return claim
  })
  const report = run.answer.environment!.components[0]
  assert.equal(report.status, 'pass')
  assert.deepEqual(report.calls.map(c => c.ok), [true, false, true, false, true, false])
  const details = report.details!
  assert.equal(details.firstSuccessStep, 2)
  assert.equal(details.signals, undefined)
  assert.equal(details.steps, 2)
  assert.equal(details.nonzeroSteps, 2)
  assert.equal(details.batches, 2)
  assert.equal(details.actionDigest, sha256('{"force":[0.5]}\n'.repeat(2)))
  assert.match(String(details.resetDigest), /^[0-9a-f]{64}$/)
  const evidence = readEvidence(ctx.root, ctx.projectId, run.receipt)
  assert.doesNotMatch(JSON.stringify(evidence), /private|\/tmp|cart\.py|Move right|"position"|"force"|"velocity"/)
  rmSync(file)
  assert.deepEqual(recoverWorkspace(ctx.root, ctx.projectId, ctx.operationId), run)
  assert.deepEqual(await runTask(job, () => assert.fail('replayed')), run)
})

test('invalid actions do not advance physics, and early submission never dispatches extra actions', async t => {
  const { ctx } = fixture(t)
  const sim = await simulationProvider(cart).open(ctx)
  t.after(() => sim.close())
  for (const action of [{ force: [-2] }, { force: [Infinity] }, { force: [true] }, { force: [1, 0] },
    { force: [1], reward: 0 }, { acceleration: [1] }])
    await assert.rejects(sim.invoke!('step', { step: 0, actions: [action] }), ComponentInputError)
  for (const actions of [[], Array(5).fill(force)])
    await assert.rejects(sim.invoke!('step', { step: 0, actions }), ComponentInputError)
  const pending = sim.invoke!('step', advance)
  await assert.rejects(sim.invoke!('step', advance), ComponentInputError)
  await pending
  const result = await sim.finish(claim)
  assert.equal(result.status, 'fail')
  assert.equal(result.details!.steps, 1)
  assert.equal(result.details!.ended, false)
  assert.equal(result.details!.firstSuccessStep, null)
  assert.deepEqual(await sim.finish(claim), result)
  await assert.rejects(sim.invoke!('step', { ...advance, step: 1 }), EnvironmentIntegrityError)
  await sim.close()
})

test('observation and a forged completion claim alone never count as physical success', async t => {
  const { ctx } = fixture(t)
  const sim = await simulationProvider(cart).open(ctx)
  t.after(() => sim.close())
  await sim.invoke!('observe', {})
  const result = await sim.finish(claim)
  assert.equal(result.status, 'fail')
  assert.equal(result.details!.steps, 0)
  assert.equal(result.details!.firstSuccessStep, null)
})

test('adapter identity changes before launch are rejected, and profiles cannot select arbitrary code', async t => {
  const { ctx, file } = fixture(t)
  symlinkSync(file, join(ctx.root, 'link.py'))
  for (const config of [{ adapter: undefined }, { adapter: '' }, { adapter: '../cart' }, { adapter: 'link' }, { python: '/bin/sh' },
    { seed: -1 }, { cameras: ['cam', 'cam'] }, { limit: 0 }])
    assert.throws(() => simulationProvider({ ...cart, ...config }))
  const before = simulationProvider(cart)
  appendFileSync(file, '\n# version delta\n')
  assert.notEqual(before.identity, simulationProvider(cart).identity)
  await assert.rejects(before.open(ctx), EnvironmentIntegrityError)
})

test('a missing acknowledgement stops the workspace and cannot be recovered as a completed attempt or retried', async t => {
  const { ctx } = fixture(t, 'Lost')
  const job = { ...ctx, prompt: 'Drive', plan: planEnvironment('physics') }
  await assert.rejects(runTask(job, async ({ files }) => {
    await call(files!.componentSocket!, 'step', advance, 503)
    await call(files!.componentSocket!, 'step', advance, 503)
    return claim
  }), EnvironmentIntegrityError)
  assert.equal(recoverWorkspace(ctx.root, ctx.projectId, ctx.operationId), undefined)
  await assert.rejects(runTask(job, () => assert.fail('replayed')), EnvironmentStopped)
})

test('invalid success, interrupted actions and failed cleanup cannot certify the episode', async t => {
  const { ctx } = fixture(t)
  const controller = new AbortController()
  const stalled = await simulationProvider({ ...cart, task: 'Stall' }).open({ ...ctx, signal: controller.signal })
  t.after(() => stalled.close())
  const pending = stalled.invoke!('step', advance)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(stalled.finish(claim))
  const revoked = await simulationProvider({ ...cart, task: 'Revoke' }).open(ctx)
  t.after(() => revoked.close())
  await revoked.invoke!('step', advance)
  await assert.rejects(revoked.invoke!('step', { step: 1, actions: [{ force: [0] }] }), EnvironmentIntegrityError)
  await assert.rejects(revoked.finish(claim))
  const invalid = await simulationProvider({ ...cart, task: 'Invalid' }).open(ctx)
  t.after(() => invalid.close())
  await assert.rejects(invalid.invoke!('step', advance), EnvironmentIntegrityError)
  await assert.rejects(invalid.finish(claim))
  const failed = await simulationProvider({ ...cart, task: 'BadCleanup' }).open(ctx)
  t.after(() => failed.close())
  await failed.invoke!('step', { step: 0, actions: [force, force] })
  await assert.rejects(failed.finish(claim), EnvironmentIntegrityError)
})

test('synthetic RoboCasa motion changes the observed state and the camera, with native first-success grading', {
  skip: !process.env.HG_DATA_ROBOCASA365 || !process.env.HG_ROBOCASA_PYTHON || !process.env.HG_ROBOCASA_BRIDGE ? 'Requires the prepared RoboCasa simulator' : false,
  timeout: 260_000,
}, async t => {
  const camera = 'video.robot0_agentview_left'
  const sim = await simulationProvider({ adapter: 'robocasa', task: 'NavigateKitchen', seed: 120122, limit: 4, cameras: [camera] }).open(context(t))
  t.after(() => sim.close())
  const first = await sim.invoke!('observe', {}) as { state: Record<string, number[]> }
  assert.equal(Object.keys(first.state).length, 5)
  const frame = await sim.invoke!('frame', { camera }) as { png: string }
  assert.match(frame.png, /^iVBORw0KGgo/)
  await assert.rejects(sim.invoke!('frame', { camera: 'x' }), ComponentInputError)
  const move = {
    'action.end_effector_position': [0.15, 0, 0], 'action.end_effector_rotation': [0, 0, 0],
    'action.gripper_close': [0], 'action.base_motion': [0.35, 0, 0, 0], 'action.control_mode': [1],
  }
  const next = await sim.invoke!('step', { step: 0, actions: [move, move] }) as { step: number; state: unknown }
  assert.equal(next.step, 2)
  assert.notDeepEqual(next.state, first.state)
  assert.doesNotMatch(JSON.stringify(next), /iVBORw0KGgo|firstSuccessStep|reset|physics/)
  const after = await sim.invoke!('frame', { camera }) as { png: string }
  assert.notEqual(after.png, frame.png)
  const result = await sim.finish(claim)
  const details = result.details!
  assert.equal(details.steps, 2)
  assert.equal(details.nonzeroSteps, 2)
  assert.equal(details.ended, false)
  assert.equal(result.status, details.firstSuccessStep === null ? 'fail' : 'pass')
  assert.doesNotMatch(JSON.stringify(result), /iVBORw0KGgo|\/mnt\/|\/home\/|action\.base_motion|state\.base_position/)
  t.diagnostic(JSON.stringify(result))
})

test('reviewers see only registered scalar samples, bound to executed steps and surviving recovery', async t => {
  const { ctx, file } = fixture(t, 'Drive', { position: { unit: 'm', sampling: 'last' } })
  const plan = planEnvironment('physics')
  const saved = await runTask({ ...ctx, attemptId: ctx.operationId, prompt: 'Drive', plan }, async ({ files }) => {
    const result = await call(files!.componentSocket!, 'step', { step: 0, actions: [force, force, force] })
    assert.equal(result.step, 2)
    return { output: claim.output, skillRead: null }
  })
  rmSync(file)
  const report = recoverWorkspace(ctx.root, ctx.projectId, ctx.operationId)!.answer.environment!
  assert.deepEqual(report, saved.answer.environment)
  const publicResult = publicTaskReport(report)
  assert.doesNotMatch(JSON.stringify(publicResult), /position|velocity|private|signals/)
  const [review] = publicTaskReport(report, { review: true }).components
  assert.deepEqual(review.signals, [{
    name: 'position', unit: 'm', sampling: 'last', sampledSteps: 1,
    segments: [{ fromStep: 2, values: [1.5] }], missing: [{ fromStep: 1, toStep: 1 }],
  }])
  assert.doesNotMatch(JSON.stringify(review), /velocity|private|force|physics|resetDigest/)

  const candidate = { ...saved.answer, durationMs: 1 }
  const check = { label: 'cart', purpose: 'motion', prompt: 'Drive', expected: '', match: 'exact' as const,
    fileTask: { inputs: {}, outputs: {}, environment: 'physics' } }
  const run = {
    id: ctx.projectId, goal: 'Drive', selectedAttempt: 1, skills: [],
    comparisons: [{ kind: 'development', source: 'agent', candidateOnly: true, check, candidate,
      executionIds: { candidate: ctx.operationId } }],
    executionHistory: [{ id: ctx.operationId, side: 'candidate', version: ctx.version, revision: 1,
      components: digest([]), taskEnvironment: report.digest, status: 'completed', receipt: saved.receipt,
      scope: 'development', input: taskInput(check), answerDigest: digest(candidate) }],
  } as unknown as Run
  const snapshot = assemble(run, { root: ctx.root, baseline: [] })
  const { actions } = await snapshot.inspect('E1C', ['actions'])
  const blind = beforeGrading(actions.observedEnvironment)[0]
  assert.deepEqual(blind.signals, review.signals)
  assert.equal(blind.measurements?.steps, 2)
  assert.doesNotMatch(JSON.stringify(blind), /"status"|"reason"|"checks"|"firstSuccessStep"/)
  assert.equal(actions.observedEnvironment[0].status, review.status)
  assert.deepEqual(actions.observedEnvironment[0].signals, review.signals)
})

test('gaps in step-wise signals remain unknown even between two zero readings', () => {
  const spec = { load: { unit: 'N', sampling: 'perStep' } }
  const { signals, sample } = signalRecorder(simulationChannels(spec))
  sample(0, 2, { load: [0, 0.5] })
  sample(2, 3, { load: [0] })
  sample(3, 4, {})
  sample(4, 6, { load: [0] })
  sample(6, 7, { load: [0] })
  const projected = reviewSignals({ signals, steps: 7 })
  assert.deepEqual(projected, [{
    ...spec.load, name: 'load', sampledSteps: 4,
    segments: [{ fromStep: 1, values: [0, 0.5, 0] }, { fromStep: 7, values: [0] }],
    missing: [{ fromStep: 4, toStep: 6 }],
  }])
  assert.equal(reviewSignals({ signals, steps: 6 }), undefined)
  const [first] = signals[0].segments
  signals[0].segments.push(first)
  assert.equal(reviewSignals({ signals, steps: 7 }), undefined)
})

test('only finite numeric series with explicit units and an approved sampling mode may be disclosed', () => {
  assert.deepEqual(simulationChannels(undefined), [])
  const spec = { unit: 'm/s²', sampling: 'last' }
  for (const invalid of [null, [], { invalid: { unit: 'N' } }, { invalid: { sampling: 'perStep' } },
    { invalid: { ...spec, threshold: 5 } }, { invalid: { ...spec, unit: '/root/key' } },
    { invalid: { ...spec, unit: 'sk-live-secret1234567890' } }, { invalid: { ...spec, sampling: 'unknown' } }]) {
    assert.throws(() => simulationChannels(invalid), /signals/)
  }
  const { signals } = signalRecorder(simulationChannels({ speed: spec }))
  assert.deepEqual(reviewSignals({ signals, steps: 2 }), [{
    ...spec, name: 'speed', segments: [], sampledSteps: 0, missing: [{ fromStep: 1, toStep: 2 }],
  }])
  signals[0].segments.push({ fromStep: 1, values: [NaN] })
  assert.equal(reviewSignals({ signals, steps: 2 }), undefined)
})
