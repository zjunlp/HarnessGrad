import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  assessSimulation, readEvidence, runEnvironment, runSimulation, runSuite, simulationManifest,
  type EvidenceManifest, type SimulationRequest, type SimulationResult,
} from '../src/environments/index.ts'

const dataset = process.env.HG_DATA_ROBOCASA365
const python = process.env.HG_ROBOCASA_PYTHON
const bridge = process.env.HG_ROBOCASA_BRIDGE
const idle = {
  'action.end_effector_position': [0, 0, 0],
  'action.end_effector_rotation': [0, 0, 0],
  'action.gripper_close': [0], 'action.base_motion': [0, 0, 0, 0], 'action.control_mode': [0],
}

test('the adapter binds policy retries separately and pairs only matching observed resets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hg-simulation-pair-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // Stand in for the isolated worker at its line protocol. No Gym installation or real data.
  for (const dir of ['venv/bin', 'prepared-v1', 'native']) mkdirSync(join(root, dir), { recursive: true })
  for (const file of ['venv/bin/python', 'prepared-v1/prepared.json', 'native/libOSMesa.so.8'])
    writeFileSync(join(root, file), 'fixture')
  writeFileSync(join(root, 'venv/pyvenv.cfg'), 'home = fixture')
  const scripts = join(root, 'bridge')
  mkdirSync(scripts)
  for (const name of ['simulator.py', 'protocol.py', 'bundle.py', 'archives.json', 'tasks.json'])
    writeFileSync(join(scripts, name), name)
  const launcher = join(root, 'worker.cjs')
  writeFileSync(launcher, `#!${process.execPath}
    const physics = require('node:fs').readFileSync(__dirname + '/physics', 'utf8')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line)
      const ended = Array.isArray(message)
      console.log(JSON.stringify({
        observation: { instruction: 'test', step: Number(ended), horizon: 1, ended, images: {}, state: { x: [0] } },
        reset: ended ? undefined : { physics, horizon: 10, bundle: 'fixture', revision: 'r1' },
        firstSuccessStep: ended && message[0]['action.gripper_close'][0] ? 1 : null,
      }))
    })
  `, { mode: 0o700 })
  let first: SimulationRequest | undefined
  const result = await runSuite({
    root, projectId: 'kitchen', suiteId: 'compare', original: 'old', candidate: 'new',
    cases: ['same', 'changed-physics'].map(id => ({ id, condition: id, evaluatorVersion: '1' })),
  }, {
    execute({ attempt, side, task }) {
      const changed = task.id === 'changed-physics' && side === 'candidate'
      writeFileSync(join(root, 'physics'), (changed ? 'b' : 'a').repeat(64))
      const request: SimulationRequest = {
        ...attempt, python: join(root, 'venv/bin/python'), dataset: root, bridge: scripts, launcher,
        task: 'fixture', seed: 7, limit: 1, cameras: [], policyVersion: 'policy-' + side,
      }
      first ??= request
      return runSimulation(request, () => [{ ...idle, 'action.gripper_close': [Number(side === 'candidate')] }])
    },
    assess: ({ evidence }) => assessSimulation(evidence as EvidenceManifest<SimulationResult>, 'firstSuccess'),
  })
  assert.deepEqual(result.pairs, { wins: 1, losses: 0, ties: 0, excluded: 1 })
  const records = result.jobs.map(job => readEvidence(root, 'kitchen', job.receipt!))
  assert.equal(new Set(records.map(record => record.initialDigest)).size, 1)
  assert.equal((records[0].events[0].data as { policyVersion: string }).policyVersion, 'policy-original')
  await assert.rejects(runSimulation({ ...first!, policyVersion: 'other' }, () => assert.fail('dispatched')), /摘要冲突/)
  writeFileSync(join(scripts, 'protocol.py'), 'changed')
  await assert.rejects(runSimulation(first!, () => assert.fail('changed bridge dispatched')), /摘要冲突/)
})

test('an isolated synthetic kitchen episode records native success and batch sampling', {
  skip: dataset && python && bridge ? false : 'Set HG_DATA_ROBOCASA365, HG_ROBOCASA_BRIDGE and HG_ROBOCASA_PYTHON for the isolated simulator',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hg-simulation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const request: SimulationRequest = {
    root, projectId: 'kitchen', operationId: 'trial', attemptId: 'one', version: 'demo',
    python: python!, dataset: dataset!, bridge: bridge!, task: 'NavigateKitchen', seed: 120122, limit: 2,
    policyVersion: 'synthetic-zero-v1', cameras: ['video.robot0_agentview_left'],
    signal: AbortSignal.timeout(240_000),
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
