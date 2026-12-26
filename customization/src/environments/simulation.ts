import { roboCasa, roboCasaRuntime, type RoboCasaResources } from './robocasa.ts'
import { simulationWorker } from './simulation-worker.ts'
import { EnvironmentIntegrityError, type EvidenceManifest, type Manifest } from './protocol.ts'
import { runEnvironment, type Attempt } from './runner.ts'
import { requireId, sha256 } from './store.ts'

export const simulationManifest = {
  id: 'robocasa-simulation',
  version: '1',
  capabilities: ['policy-state', 'camera-png', 'step-many'],
  evidence: {
    source: 'RoboCasa Gym, synthetic rollout',
    fields: ['physics', 'bundle', 'horizon', 'actions', 'state', 'frameDigests', 'firstSuccessStep'],
    granularity: 'native success checked every step, state and frame digests at reset and batch ends',
    coverage: 'first success only, no continuous stability or post-termination observations',
  },
  termination: 'Gym termination or declared synthetic step limit',
  recovery: 'collect',
} as const satisfies Manifest

export const simulationCameras = roboCasa.cameras
type Camera = typeof simulationCameras[number]

export interface SimulationRequest extends Attempt, RoboCasaResources {
  task: string
  seed: number
  limit: number
  cameras: Camera[]
  policyVersion: string
}

export interface SimulationObservation {
  instruction: string
  step: number
  horizon: number
  ended: boolean
  state: Record<string, number[]>
  images: Partial<Record<Camera, string>>
}
export interface SimulationAction {
  'action.end_effector_position': number[]
  'action.end_effector_rotation': number[]
  'action.gripper_close': number[]
  'action.base_motion': number[]
  'action.control_mode': number[]
}
type Reply = {
  observation: SimulationObservation
  firstSuccessStep: number | null
  reset?: { bundle: string; revision: string; horizon: number; physics: string }
}
export interface SimulationResult {
  firstSuccessStep: number | null
  steps: number
  limit: number
  registryHorizon: number
}

function sample(observation: SimulationObservation) {
  const { state, images, step } = observation
  const frameDigests = Object.fromEntries(Object.entries(images).map(([name, png]) =>
    [name, sha256(Buffer.from(png, 'base64'))]))
  return { step, state, frameDigests }
}

// A trusted host callback dispatches only policy observations. Keep the
// simulator, native success flag and journal outside the policy interface.
export function runSimulation(
  request: SimulationRequest,
  policy: (view: SimulationObservation) => SimulationAction[] | Promise<SimulationAction[]>,
) {
  const { task, seed, limit, policyVersion, signal } = request
  requireId(task)
  requireId(policyVersion)
  if (!Number.isSafeInteger(seed) || seed < 0 || !Number.isSafeInteger(limit) || limit < 1 ||
      !Array.isArray(request.cameras) || request.cameras.some(c => !simulationCameras.includes(c)) ||
      new Set(request.cameras).size !== request.cameras.length)
    throw new Error('请核对仿真种子、步数与摄像头选择。')
  const scene = { task, seed, limit, cameras: [...request.cameras] }
  const { launcher, args, identity } = roboCasaRuntime(request)
  const initial = { ...scene, runtime: identity }
  const executionIdentity = { policyVersion }
  return runEnvironment<SimulationResult>({ ...request, initial, executionIdentity, manifest: simulationManifest }, async session => {
    const worker = simulationWorker({ launcher, args }, signal)
    try {
      let reply = await worker.exchange(scene) as Reply
      const reset = reply.reset
      if (!reset || reply.observation.step !== 0 || reply.observation.horizon !== limit)
        throw new EnvironmentIntegrityError()
      session.record('reset', {
        ...initial, ...reset, policyVersion, instruction: reply.observation.instruction, ...sample(reply.observation),
      })
      while (!reply.observation.ended) {
        const step = reply.observation.step
        const actions = structuredClone(await policy(structuredClone(reply.observation)))
        if (!Array.isArray(actions) || !actions.length || actions.length > roboCasa.maxBatch || actions.length > limit - step)
          throw new Error('动作批次须包含 1 至 ' + roboCasa.maxBatch + ' 步且不能超过剩余步数。')
        reply = await worker.exchange(actions) as Reply
        const executed = reply.observation.step - step
        if (executed <= 0 || executed > actions.length) throw new EnvironmentIntegrityError()
        session.record('batch/' + (step + 1), {
          actions: actions.slice(0, executed), firstSuccessStep: reply.firstSuccessStep, ...sample(reply.observation),
        })
      }
      await worker.finish()
      const result = {
        firstSuccessStep: reply.firstSuccessStep, steps: reply.observation.step,
        limit, registryHorizon: reset.horizon,
      }
      session.seal('environment', result)
      return result
    } finally {
      await worker.close()
    }
  })
}

// The candidate's policy is recorded at reset for traceability. Everything
// else in the reset event describes the scene before any policy action.
export function simulationConditions(evidence: EvidenceManifest) {
  const event = evidence.events[0]
  if (event?.id !== 'reset' || event.seq !== 1 || !event.data) return
  const { policyVersion, ...reset } = event.data as Record<string, unknown>
  if (typeof policyVersion !== 'string' || !policyVersion.trim() || reset.step !== 0 ||
      typeof reset.physics !== 'string' || !/^[\da-f]{64}$/.test(reset.physics) ||
      !reset.bundle || !reset.revision || !reset.horizon || !reset.state || !reset.frameDigests ||
      typeof reset.instruction !== 'string') return
  return reset
}

// This checks the declared window only. A trace of first success cannot
// answer whether the object remained in place during subsequent steps.
export function assessSimulation(evidence: EvidenceManifest<SimulationResult>, criterion: 'firstSuccess' | 'stable') {
  const incomplete = { status: 'uncertain', reason: '缺少完整、连续且相符的模拟器记录。' } as const
  const { manifest, reason, events, result, coverage } = evidence
  if (manifest.id !== simulationManifest.id || manifest.version !== simulationManifest.version ||
      !evidence.complete || reason !== 'environment' || coverage.from !== 1 || coverage.through !== events.length ||
      coverage.gaps.length || coverage.unresolved.length || !result || events.length < 2 ||
      events.some((e, i) => e.seq !== i + 1)) return incomplete
  const reset = events[0].data as { step: number; limit: number; horizon: number; physics: string }
  if (events[0].id !== 'reset' || reset?.step !== 0 || !/^[\da-f]{64}$/.test(reset.physics) ||
      reset.limit !== result.limit || reset.horizon !== result.registryHorizon ||
      !Number.isSafeInteger(reset.limit) || reset.limit < 1 || reset.limit > reset.horizon) return incomplete
  let previous = 0
  let first: number | null = null
  for (const event of events.slice(1)) {
    const batch = event.data as { step: number; actions: SimulationAction[]; firstSuccessStep: number | null }
    if (!Array.isArray(batch?.actions) || !batch.actions.length || batch.actions.length > roboCasa.maxBatch ||
        event.id !== 'batch/' + (previous + 1) || batch.step !== previous + batch.actions.length ||
        batch.step > reset.limit) return incomplete
    if (first === null && batch.firstSuccessStep !== null) {
      if (!Number.isSafeInteger(batch.firstSuccessStep) || batch.firstSuccessStep <= previous ||
          batch.firstSuccessStep > batch.step) return incomplete
      first = batch.firstSuccessStep
    }
    if (first !== batch.firstSuccessStep) return incomplete
    previous = batch.step
  }
  if (first !== result.firstSuccessStep || previous !== result.steps) return incomplete
  if (criterion !== 'firstSuccess')
    return { status: 'uncertain', reason: '记录只保留首次成功和批末观测，无法确认连续稳定。' } as const
  return first === null
    ? { status: 'fail', reason: '本次合成回合的观察范围内未触发原生成功条件。' } as const
    : { status: 'pass', reason: '本次合成回合在第 ' + first + ' 步首次触发原生成功条件。' } as const
}
