import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { nativeBubblewrap } from '../sandbox-launcher.ts'
import { EnvironmentIntegrityError, type EvidenceManifest, type Manifest } from './protocol.ts'
import { runEnvironment, type Attempt } from './runner.ts'
import { encode, requireId, sha256 } from './store.ts'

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

const cameras = ['video.robot0_agentview_left', 'video.robot0_agentview_right', 'video.robot0_eye_in_hand'] as const
type Camera = typeof cameras[number]

export interface SimulationRequest extends Attempt {
  python: string
  dataset: string
  launcher?: string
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

function runtime(request: SimulationRequest) {
  const { python, dataset, launcher = nativeBubblewrap() } = request
  if (![python, dataset, launcher].every(isAbsolute) || basename(dirname(python)) !== 'bin')
    throw new Error('请提供仿真虚拟环境解释器、数据目录和隔离工具的绝对路径。')
  const base = dirname(dirname(realpathSync(python)))
  const venv = dirname(dirname(python))
  if (base === '/' || venv === '/' || !readFileSync(join(venv, 'pyvenv.cfg'), 'utf8').includes('home ='))
    throw new Error('请使用独立的仿真 Python 虚拟环境。')
  const prepared = join(dataset, 'prepared-v1')
  const mesa = join(dataset, 'native/libOSMesa.so.8')
  const worker = fileURLToPath(new URL('./simulation.py', import.meta.url))
  const bridge = fileURLToPath(new URL('../../../data/datasets/robocasa365/', import.meta.url))
  const files = ['simulator.py', 'protocol.py', 'bundle.py', 'archives.json', 'tasks.json']
  const hash = (path: string) => sha256(readFileSync(path))
  return {
    launcher,
    identity: {
      python: hash(python), renderer: hash(mesa), preparation: hash(join(prepared, 'prepared.json')),
      worker: hash(worker), bridge: files.map(file => hash(join(bridge, file))),
    },
    args: [
      '--die-with-parent', '--unshare-all', '--clearenv', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--symlink', 'usr/bin', '/bin', ...(base === '/usr' ? [] : ['--ro-bind', base, base]),
      '--ro-bind', venv, '/venv', '--ro-bind', prepared, '/prepared', '--ro-bind', mesa, '/libOSMesa.so.8',
      ...files.flatMap(name => ['--ro-bind', join(bridge, name), '/bridge/' + name]),
      '--ro-bind', worker, '/worker.py', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
      '--setenv', 'HOME', '/tmp', '--setenv', 'XDG_CACHE_HOME', '/tmp/cache',
      '--setenv', 'PATH', '/usr/bin', '--setenv', 'LANG', 'C.UTF-8', '--chdir', '/tmp',
      '--', '/venv/bin/' + basename(python), '-I', '-B', '-u', '/worker.py',
    ],
  }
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
      !Array.isArray(request.cameras) || request.cameras.some(c => !cameras.includes(c)) ||
      new Set(request.cameras).size !== request.cameras.length)
    throw new Error('请核对仿真种子、步数与摄像头选择。')
  const scene = { task, seed, limit, cameras: [...request.cameras] }
  const { launcher, args, identity } = runtime(request)
  const initial = { ...scene, policyVersion, runtime: identity }
  return runEnvironment<SimulationResult>({ ...request, initial, manifest: simulationManifest }, async session => {
    const child = spawn(launcher, args, { signal, env: {}, stdio: ['pipe', 'pipe', 'ignore'], killSignal: 'SIGKILL' })
    const closed = new Promise<number | null>(resolve => {
      child.once('error', () => child.kill('SIGKILL'))
      child.once('close', resolve)
    })
    child.stdin.on('error', () => child.kill('SIGKILL'))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    async function exchange(message: unknown) {
      signal?.throwIfAborted()
      child.stdin.write(encode(message) + '\n')
      const line = await lines.next()
      signal?.throwIfAborted()
      if (line.done) throw new Error('未收到完整仿真记录，请核对运行环境、场景和动作。')
      try {
        return JSON.parse(line.value) as Reply
      } catch {
        throw new EnvironmentIntegrityError()
      }
    }
    try {
      let reply = await exchange(scene)
      const reset = reply.reset
      if (!reset || reply.observation.step !== 0 || reply.observation.horizon !== limit)
        throw new EnvironmentIntegrityError()
      session.record('reset', { ...initial, ...reset, ...sample(reply.observation) })
      while (!reply.observation.ended) {
        const step = reply.observation.step
        const actions = structuredClone(await policy(structuredClone(reply.observation)))
        if (!Array.isArray(actions) || !actions.length || actions.length > 32 || actions.length > limit - step)
          throw new Error('动作批次须包含 1 至 32 步且不能超过剩余步数。')
        reply = await exchange(actions)
        const executed = reply.observation.step - step
        if (executed <= 0 || executed > actions.length) throw new EnvironmentIntegrityError()
        session.record('batch/' + (step + 1), {
          actions: actions.slice(0, executed), firstSuccessStep: reply.firstSuccessStep, ...sample(reply.observation),
        })
      }
      child.stdin.end()
      if (await closed !== 0) throw new EnvironmentIntegrityError()
      const result = {
        firstSuccessStep: reply.firstSuccessStep, steps: reply.observation.step,
        limit, registryHorizon: reset.horizon,
      }
      session.seal('environment', result)
      return result
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
  })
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
    if (!Array.isArray(batch?.actions) || !batch.actions.length || batch.actions.length > 32 ||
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
