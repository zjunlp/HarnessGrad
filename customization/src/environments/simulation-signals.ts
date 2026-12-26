import { privateContent } from '../planner-data.ts'
import { publicText } from './runtime-files.ts'

type Channel = { name: string; unit: string; sampling: 'perStep' | 'last' }
type Segment = { fromStep: number; values: number[] }
type Recording = Channel & { segments: Segment[] }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function channel(name: unknown, unit: unknown, sampling: unknown): Channel | undefined {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(name) ||
      typeof unit !== 'string' || !/^[\p{L}\p{N}°%µΩ][\p{L}\p{N}°%µΩ/·.^*-]*$/u.test(unit) ||
      privateContent({ [name]: unit }) || (sampling !== 'perStep' && sampling !== 'last')) return
  return { name, unit, sampling }
}

// Only the registered environment can opt in. Each channel selects a numeric
// vector that the controller already receives on a successful step, never
// hidden simulator state, images, reset data, or requested control values.
export function simulationChannels(value: unknown): Channel[] {
  if (value === undefined) return []
  const invalid = new Error('仿真 signals 需要公开的状态字段、单位 unit 和采样方式 perStep 或 last。')
  if (!record(value)) throw invalid
  return Object.entries(value).map(([name, config]) => {
    if (!record(config) || Object.keys(config).some(k => k !== 'unit' && k !== 'sampling')) throw invalid
    const item = channel(name, config.unit, config.sampling)
    if (!item || !publicText(name) || !publicText(item.unit)) throw invalid
    return item
  })
}

export function signalRecorder(channels: Channel[]) {
  const signals: Recording[] = channels.map(item => ({ ...item, segments: [] }))
  function sample(before: number, step: number, state: Record<string, number[]>) {
    for (const { name, sampling, segments } of signals) {
      if (!Object.hasOwn(state, name)) continue
      const values = state[name]
      // A short or long vector does not tell us which steps it belongs to.
      if (values.length !== (sampling === 'last' ? 1 : step - before)) continue
      const fromStep = step - values.length + 1
      const prior = segments.at(-1)
      if (prior && prior.fromStep + prior.values.length === fromStep) {
        for (const value of values) prior.values.push(value)
      } else segments.push({ fromStep, values: [...values] })
    }
  }
  return { sample, signals }
}

// Read only the sealed projection. Do not look up the current registration
// when inspecting a prior submission. Missing intervals cover executed steps
// only. A short episode makes no claim about unexecuted steps.
export function reviewSignals(details?: Record<string, unknown>) {
  const steps = details?.steps
  if (typeof steps !== 'number' || !Number.isSafeInteger(steps) || steps < 0 ||
      !Array.isArray(details?.signals) || !details.signals.length) return
  const samples = []
  const names = new Set<string>()
  for (const row of details.signals) {
    if (!record(row) || !Array.isArray(row.segments)) return
    const item = channel(row.name, row.unit, row.sampling)
    if (!item || names.has(item.name)) return
    names.add(item.name)
    const segments: Segment[] = []
    const missing: { fromStep: number; toStep: number }[] = []
    let sampledSteps = 0
    let next = 1
    for (const segment of row.segments) {
      if (!record(segment)) return
      const { fromStep, values } = segment
      if (typeof fromStep !== 'number' || !Number.isSafeInteger(fromStep) || fromStep < next ||
          !Array.isArray(values) || !values.length || !values.every(Number.isFinite) ||
          values.length > steps - fromStep + 1) return
      if (fromStep > next) missing.push({ fromStep: next, toStep: fromStep - 1 })
      segments.push({ fromStep, values: [...values] })
      next = fromStep + values.length
      sampledSteps += values.length
    }
    if (next <= steps) missing.push({ fromStep: next, toStep: steps })
    samples.push({ ...item, sampledSteps, segments, missing })
  }
  return samples
}
