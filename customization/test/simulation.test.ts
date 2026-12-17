import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { assessSimulation, readEvidence, runEnvironment, runSimulation, simulationManifest, type SimulationRequest } from '../src/environments/index.ts'

const dataset = process.env.HG_DATA_ROBOCASA365
const python = process.env.HG_ROBOCASA_PYTHON

test('an isolated synthetic kitchen episode records native success and batch sampling', {
  skip: dataset && python ? false : 'Set HG_DATA_ROBOCASA365 and HG_ROBOCASA_PYTHON for the isolated simulator',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hg-simulation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const request: SimulationRequest = {
    root, projectId: 'kitchen', operationId: 'trial', attemptId: 'one', version: 'demo',
    python: python!, dataset: dataset!, task: 'NavigateKitchen', seed: 120122, limit: 2,
    policyVersion: 'synthetic-zero-v1', cameras: ['video.robot0_agentview_left'],
    signal: AbortSignal.timeout(240_000),
  }
  const idle = {
    'action.end_effector_position': [0, 0, 0],
    'action.end_effector_rotation': [0, 0, 0],
    'action.gripper_close': [0], 'action.base_motion': [0, 0, 0, 0], 'action.control_mode': [0],
  }
  const run = await runSimulation(request, view => {
    assert.equal(view.step, 0)
    assert.equal(Object.keys(view.state).length, 5)
    assert.deepEqual(Object.keys(view.images), request.cameras)
    assert.ok(view.images[request.cameras[0]]?.startsWith('iVBORw0KGgo'))
    assert.ok(!('firstSuccessStep' in view) && !('reset' in view))
    return [idle, idle]
  })
  assert.equal(run.receipt.complete, true)
  assert.equal(run.result.steps, 2)
  assert.equal(run.result.registryHorizon, 450)
  assert.equal(assessSimulation(run.evidence, 'stable').status, 'uncertain')
  assert.equal(assessSimulation(run.evidence, 'firstSuccess').status, run.result.firstSuccessStep ? 'pass' : 'fail')
  t.diagnostic(JSON.stringify(run.result))
  const evidence = readEvidence(root, 'kitchen', run.receipt)
  assert.deepEqual(evidence, run.evidence)
  assert.deepEqual(evidence.events.map(event => event.id), ['reset', 'batch/1'])
  assert.doesNotMatch(JSON.stringify(evidence), /iVBORw0KGgo|\/home\/|\/mnt\//)
  const repeat = await runSimulation(request, () => assert.fail('must not dispatch twice'))
  assert.deepEqual(repeat.result, run.result)
  await assert.rejects(runSimulation({ ...request, seed: 123 }, () => assert.fail()), /摘要冲突/)
})

test('a first success on step seven does not attest stability on step eight', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hg-sampling-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { evidence } = await runEnvironment({
    root, projectId: 'kitchen', operationId: 'test', attemptId: 'fixture', version: '1',
    initial: {}, manifest: simulationManifest,
  }, session => {
    session.record('reset', { step: 0, limit: 8, horizon: 450, physics: 'a'.repeat(64) })
    session.record('batch/1', { step: 4, actions: Array(4).fill({}), firstSuccessStep: null })
    session.record('batch/5', { step: 8, actions: Array(4).fill({}), firstSuccessStep: 7 })
    const result = { firstSuccessStep: 7, steps: 8, limit: 8, registryHorizon: 450 }
    session.seal('environment', result)
    return result
  })
  assert.equal(assessSimulation(evidence, 'firstSuccess').status, 'pass')
  assert.equal(assessSimulation(evidence, 'stable').status, 'uncertain')
  assert.equal(assessSimulation({ ...evidence, complete: false }, 'firstSuccess').status, 'uncertain')
  evidence.result.firstSuccessStep = 5
  assert.equal(assessSimulation(evidence, 'firstSuccess').status, 'uncertain')
  evidence.result.firstSuccessStep = 7
  evidence.events.splice(1, 1)
  assert.equal(assessSimulation(evidence, 'firstSuccess').status, 'uncertain')
})
