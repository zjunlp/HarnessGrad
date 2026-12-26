import { createHash } from 'node:crypto'
import { ComponentInputError, type ComponentResult, type TaskProvider, type TaskTools } from './component.ts'
import { EnvironmentIntegrityError } from './protocol.ts'
import { simulationAdapter, simulationBatchLimit } from './simulation-adapters.ts'
import { simulationWorker } from './simulation-worker.ts'
import { simulationChannels, signalRecorder } from './simulation-signals.ts'
import { encode, sha256 } from './store.ts'

type Action = Record<string, number[]>
type Scene = { task: string; seed: number; limit: number; cameras: string[] }
type Observation = {
  instruction: string; step: number; horizon: number; ended: boolean
  state: Record<string, number[]>; images: Record<string, string>
}
type Reply = { observation: Observation; firstSuccessStep: number | null }
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const name = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
const keys = (obj: Record<string, unknown>, names: string[]) =>
  Object.keys(obj).length === names.length && names.every(k => Object.hasOwn(obj, k))

function resetSpec(value: unknown, limit: number) {
  if (!record(value) || !record(value.reset)) throw new EnvironmentIntegrityError()
  const { physics, horizon, actionSizes } = value.reset
  if (typeof physics !== 'string' || !/^[a-f0-9]{64}$/.test(physics) || !integer(horizon) || horizon < limit ||
      !record(actionSizes) || !Object.keys(actionSizes).length ||
      !Object.entries(actionSizes).every(([k, n]) => name(k) && integer(n) && n > 0 && n <= 4096))
    throw new EnvironmentIntegrityError()
  return actionSizes as Record<string, number>
}

// Project only the public observation. Require the success watermark to be
// consistent with the exact prefix the worker says it actually executed.
function readReply(value: unknown, scene: Scene, previous?: Reply, count = 0): Reply {
  if (!record(value) || !record(value.observation)) throw new EnvironmentIntegrityError()
  const { instruction, step, horizon, ended, state, images } = value.observation
  const success = value.firstSuccessStep
  const start = previous?.observation.step ?? 0
  if (typeof instruction !== 'string' || !integer(step) || horizon !== scene.limit || typeof ended !== 'boolean' ||
      (previous ? step <= start || step > start + count || (!ended && step !== start + count) : step !== 0 || ended) ||
      (step === horizon && !ended) ||
      (success !== null && (!integer(success) || success <= 0 || success > step)) ||
      (previous?.firstSuccessStep != null ? success !== previous.firstSuccessStep : success !== null && success <= start) ||
      !record(state) || !Object.entries(state).every(([k, v]) => name(k) && Array.isArray(v) && v.every(Number.isFinite)) ||
      !record(images) || !keys(images, scene.cameras) ||
      !Object.values(images).every(png => typeof png === 'string' && png.startsWith('iVBORw0KGgo') &&
        Buffer.from(png, 'base64').toString('base64') === png))
    throw new EnvironmentIntegrityError()
  return {
    observation: { instruction, step, horizon, ended, state: state as Observation['state'], images: images as Observation['images'] },
    firstSuccessStep: success,
  }
}

function batch(input: Record<string, unknown>, view: Observation, sizes: Record<string, number>, maxBatch: number) {
  if (view.ended) throw new ComponentInputError('仿真已结束。')
  if (!keys(input, ['step', 'actions']) || input.step !== view.step)
    throw new ComponentInputError('请先 observe，再按当前 step 提交动作。')
  const actions = input.actions
  if (!Array.isArray(actions) || !actions.length || actions.length > maxBatch || actions.length > view.horizon - view.step)
    throw new ComponentInputError('请提交 1 到 ' + maxBatch + ' 步动作，步数不得超过剩余步数。')
  for (const action of actions) {
    if (!record(action) || !keys(action, Object.keys(sizes)) || !Object.entries(action).every(([k, v]) =>
      Array.isArray(v) && v.length === sizes[k] && v.every(x => Number.isFinite(x) && Math.abs(x) <= 1)))
      throw new ComponentInputError('动作的字段、向量长度必须与 actionSizes 一致，数值范围为 [-1,1]。')
  }
  return structuredClone(actions) as Action[]
}

export const simulationProvider: TaskProvider = config => {
  const { adapter, task, seed, limit, cameras = [] } = config
  const provider = simulationAdapter(adapter)
  const channels = simulationChannels(config.signals)
  if (Object.keys(config).some(k => !['adapter', 'task', 'seed', 'limit', 'cameras', 'signals'].includes(k)) ||
      !name(task) || !integer(seed) || seed < 0 || !integer(limit) || limit < 1 ||
      !Array.isArray(cameras) || new Set(cameras).size !== cameras.length ||
      !cameras.every(c => name(c) && (!provider.cameras || provider.cameras.includes(c))))
    throw new Error('请核对仿真组件的适配器、场景、种子、步数和摄像头配置。')
  const scene: Scene = { task, seed, limit, cameras: [...cameras] }
  const maxBatch = simulationBatchLimit(adapter, limit)
  function runtime() {
    try {
      return provider.runtime()
    } catch {
      throw new Error('请核对指定的仿真适配器、资源和隔离运行环境。')
    }
  }
  const fingerprint = (runtimeIdentity: unknown) =>
    sha256(encode({ protocol: 1, adapter, maxBatch, scene, runtime: runtimeIdentity, ...(channels.length && { channels }) }))
  const identity = fingerprint(runtime().identity)
  return {
    verifies: 'state',
    identity,
    async open({ signal }) {
      const sandbox = runtime()
      if (fingerprint(sandbox.identity) !== identity) throw new EnvironmentIntegrityError()
      const worker = simulationWorker(sandbox, signal)
      try {
        const reset = await worker.exchange(scene)
        const actionSizes = resetSpec(reset, limit)
        let current = readReply(reset, scene)
        const resetDigest = sha256(encode({ identity, reset }))
        const actions = createHash('sha256')
        const observations = createHash('sha256').update(encode(current.observation) + '\n')
        const { sample, signals } = signalRecorder(channels)
        let batches = 0
        let nonzeroSteps = 0
        let busy = false
        let closed = false
        let result: Promise<ComponentResult> | undefined
        const tools: TaskTools = {
          observe: '{} 获取当前 instruction、step、horizon、ended、state、cameras 和动作各字段维度 actionSizes。',
          step: '{"step":0,"actions":[…]} 按当前 step 执行 1 到 ' + maxBatch + ' 步。每步含 actionSizes 全部字段，值为对应长度的 [-1,1] 数组。返回最新观测。',
        }
        if (scene.cameras.length) tools.frame = '{"camera":"名称"} 获取当前 step 的指定相机 PNG（base64）。'
        function observe() {
          const { images, ...state } = current.observation
          return structuredClone({ ...state, cameras: scene.cameras, actionSizes })
        }
        async function finish(): Promise<ComponentResult> {
          await worker.finish()
          const { firstSuccessStep, observation: { step, ended } } = current
          return {
            status: firstSuccessStep === null ? 'fail' : 'pass',
            reason: firstSuccessStep === null ? '本次仿真未达到成功条件。' : '仿真器已记录首次成功。',
            details: {
              resetDigest, steps: step, limit, ended, batches, nonzeroSteps, firstSuccessStep,
              ...(signals.length && { signals }),
              actionDigest: actions.digest('hex'), observationDigest: observations.digest('hex'),
            },
          }
        }
        return {
          instructions: 'observe 可读取仿真指令和观测。提交答卷即停止仿真。',
          tools,
          async invoke(tool, input) {
            signal?.throwIfAborted()
            if (closed || result) throw new EnvironmentIntegrityError()
            if (busy) throw new ComponentInputError('已有动作正在执行，请稍后重新观测。')
            if (!record(input)) throw new ComponentInputError('仿真工具参数必须是 JSON 对象。')
            if (tool === 'observe' && keys(input, [])) return observe()
            if (tool === 'frame' && keys(input, ['camera']) && name(input.camera) && scene.cameras.includes(input.camera)) {
              const { step, images } = current.observation
              return { step, camera: input.camera, png: images[input.camera] }
            }
            if (tool !== 'step') throw new ComponentInputError('请核对仿真工具、参数或摄像头名称。')
            const sent = batch(input, current.observation, actionSizes, maxBatch)
            busy = true
            try {
              const next = readReply(await worker.exchange(sent), scene, current, sent.length)
              for (const action of sent.slice(0, next.observation.step - current.observation.step)) {
                if (Object.values(action).some(v => v.some(x => x !== 0))) nonzeroSteps++
                actions.update(encode(action) + '\n')
              }
              sample(current.observation.step, next.observation.step, next.observation.state)
              batches++
              current = next
              observations.update(encode(current.observation) + '\n')
              return observe()
            } catch (error) {
              closed = true
              await worker.close()
              throw error
            } finally {
              busy = false
            }
          },
          async finish() {
            if (closed || busy) throw new EnvironmentIntegrityError()
            return result ??= finish()
          },
          async close() {
            closed = true
            await worker.close()
          },
        }
      } catch (error) {
        await worker.close()
        throw error
      }
    },
  }
}
