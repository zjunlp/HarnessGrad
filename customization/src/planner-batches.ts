import { argumentDigest, failedOperation, outcome, plannerOperations } from './tool-operations.ts'
import { hash, randomUUID } from 'node:crypto'
import type { Run } from '../contract.ts'
import type { PlannerCheckpoint } from './planner-checkpoint.ts'
import type { Records } from './records.ts'
import type { AgentTool, SessionInput } from './session-tools.ts'

type Outline = { tool: string; argumentDigest: string }
type BatchStep = Outline & {
  state: 'planned' | 'unconfirmed' | 'waiting' | 'failed' | 'completed'
  dispatched?: false
  retryable?: true
  startedAt?: number
  returnedAt?: number
  job?: { id: string; status: string }
  sequence?: number
  resultDigest?: string
}
type Batch = { batchId: string; digest: string; steps: BatchStep[] }
export type Route =
  | { action: 'access'; clear?: boolean }
  | { action: 'begin'; steps: Outline[]; resume?: string }
  | { action: 'step'; batchId: string; step: number; save?: true }
type Entry =
  | { action: 'begin'; batch: Batch }
  | { action: 'progress'; batchId: string; step: number; receipt: BatchStep }

export { argumentDigest }

// A separate, role-bound namespace in the append-only planner journal.
// Never store user arguments, scratch contents or an executable plan.
export function batchOwner(run: Run, role: PlannerCheckpoint['role'], input: SessionInput, records: Records) {
  const space = role === 'author' ? undefined : run.acceptance
  const key = () => hash('sha256', JSON.stringify([
    'experiment-v1', run.projectId ?? run.id, run.id, run.parentId, run.conversation?.revision ?? 1,
    run.modelRoute, role, space?.id, space?.candidate,
    input.model.baseUrl, input.model.model, input.model.wireApi, input.model.thinkingLevel,
  ]))
  const scope = key()
  return {
    journal: records.plannerJournal(run.id, scope),
    operations: () => plannerOperations(run, role, input, records),
    current: () => key() === scope && !run.conversation?.nextRunId &&
      (!space || (run.acceptance === space && space.status === 'running')),
  }
}

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

// A wrong answer is still a completed measurement. Only the envelope
// belonging to an actual job tool can control whether its successors run.
export function stepState(value: unknown, jobTool: boolean, rejectedJob?: (id: string) => boolean):
  Pick<BatchStep, 'state' | 'job' | 'dispatched' | 'retryable'> {
  const resolution = outcome(value)
  const rejected = resolution?.gap && !resolution.confirmed
  const retry = { state: 'failed', dispatched: false, retryable: true } as const
  // An unrelated running job in a gate refusal is not this step's job.
  if (failedOperation(value)) return rejected ? retry : { state: 'failed' }
  if (!jobTool || !obj(value) || !obj(value.job)) return rejected ? retry : { state: 'completed' }
  const { id, status } = value.job
  if (typeof id !== 'string' || !/^(?:ace-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
    typeof status !== 'string' || !['running', 'failed', 'interrupted', 'cancelled', 'error', 'done', 'completed'].includes(status))
    return { state: 'failed' }
  const job = { id, status }
  if (rejected || rejectedJob?.(id)) return { ...retry, job }
  if (failedOperation(value.result)) return { state: 'failed', job }
  if (status === 'running') return { state: 'waiting', job }
  return { state: status === 'completed' || status === 'done' ? 'completed' : 'failed', job }
}

export function plannerBatches(
  owner: ReturnType<typeof batchOwner> | undefined, allowed: Set<string>,
  readable: (sequence: number, digest: string) => boolean, readOnly: (tool: string) => boolean,
) {
  const batches = new Map<string, Batch>()
  let number = 0
  function apply(entry: Entry) {
    if (entry.action === 'begin') batches.set(entry.batch.batchId, entry.batch)
    else batches.get(entry.batchId)!.steps[entry.step - 1] = entry.receipt
  }
  if (owner) {
    for (const row of owner.journal.list(0)) {
      if (row.tool !== 'experiment' || row.sequence !== ++number) throw new Error('实验回执不连续，已停止派发。')
      apply(JSON.parse(row.body))
    }
    if (number !== owner.journal.last) throw new Error('实验回执校验失败，已停止派发。')
  }
  function commit(entry: Entry) {
    if (owner && !owner.current()) throw new Error('实验工作区已更改。')
    owner?.journal.append({ sequence: ++number, tool: 'experiment', body: JSON.stringify(entry) })
    apply(entry)
  }
  const permitted = (batch: Batch) => batch.steps.every(s => allowed.has(s.tool)) && (!owner || owner.current())
  function summary(batch: Batch) {
    const i = batch.steps.findIndex(s => s.state !== 'completed')
    return {
      batchId: batch.batchId, digest: batch.digest, count: batch.steps.length,
      ...(i === -1 ? { state: 'completed', nextStep: undefined } : { state: batch.steps[i].state, nextStep: i + 1 }),
    }
  }
  const inspect: AgentTool = {
    name: 'inspect_experiment',
    description: '查看本角色实验批次。省略 batchId 列表，指定后看步骤、参数摘要和仍获准的结果序号。unconfirmed 可能已生效，先核对执行记录，禁止自动重派。waiting 先查询作业。',
    parameters: { type: 'object', additionalProperties: false, properties: { batchId: { type: 'string', minLength: 1 } } },
    async execute({ batchId }) {
      if (batchId === undefined) return { batches: [...batches.values()].filter(permitted).map(summary) }
      const batch = typeof batchId === 'string' && batches.get(batchId)
      if (!batch || !permitted(batch)) return { error: '没有可查的实验批次。' }
      return {
        ...summary(batch),
        steps: batch.steps.map(({ sequence, resultDigest, ...item }, i) => ({
          ...item, step: i + 1,
          ...(sequence && resultDigest && readable(sequence, resultDigest) ? { sequence } : {}),
        })),
      }
    },
  }
  function validate(route: Extract<Route, { action: 'step' }>, name: string, args: unknown) {
    const { batchId, step } = route
    const batch = batches.get(batchId)
    const item = batch?.steps[step - 1]
    if (!batch || !permitted(batch) || !item || summary(batch).nextStep !== step ||
        item.state !== 'planned' || item.tool !== name || item.argumentDigest !== argumentDigest(args))
      throw new Error('实验步骤不匹配或已发出，禁止重派。')
    return item
  }
  return {
    inspect, validate,
    begin(route: Extract<Route, { action: 'begin' }>) {
      if (!route.steps.length || route.steps.some(s =>
        !allowed.has(s.tool) || !/^[0-9a-f]{64}$/.test(s.argumentDigest))) throw new Error('未获准的实验步骤。')
      const steps = route.steps.map(({ tool, argumentDigest }) => ({ tool, argumentDigest }))
      const digest = hash('sha256', JSON.stringify(steps))
      const previous = route.resume !== undefined ? batches.get(route.resume)
        : [...batches.values()].findLast(b => b.digest === digest && b.steps.some(s => !readOnly(s.tool)))
      if (route.resume !== undefined && (!previous || previous.digest !== digest || !permitted(previous)))
        return { error: '请提供同一批次的完整原计划，或用 inspect_experiment 核对步骤。' }
      if (previous) {
        const current = summary(previous)
        if (current.state === 'completed')
          return { ...current, reused: true, next: '已执行过相同计划。用 inspect_experiment 核对记录。若需重新执行请单独调用对应工具。' }
        if (current.state === 'failed' && current.nextStep && previous.steps[current.nextStep - 1].retryable) {
          const { tool, argumentDigest } = previous.steps[current.nextStep - 1]
          commit({ action: 'progress', batchId: previous.batchId, step: current.nextStep,
            receipt: { tool, argumentDigest, state: 'planned' } })
          return summary(previous)
        }
        if (!route.resume || current.state !== 'planned')
          return { ...current, error: '请用 inspect_experiment 核实进度。仅 planned 或 retryable=true 时可用 resume 继续。' }
        return current
      }
      const batch: Batch = { batchId: randomUUID(), digest, steps: steps.map(s => ({ ...s, state: 'planned' })) }
      commit({ action: 'begin', batch })
      return summary(batch)
    },
    start(route: Extract<Route, { action: 'step' }>, name: string, args: unknown, blocked = false) {
      const { batchId, step } = route
      const item = validate(route, name, args)
      commit({ action: 'progress', batchId, step, receipt: blocked
        ? { ...item, state: 'failed', dispatched: false }
        : { ...item, state: 'unconfirmed', startedAt: Date.now() } })
    },
    returned(route: Extract<Route, { action: 'step' }> | undefined, name: string, outcome: ReturnType<typeof stepState>,
      sequence: number, resultDigest: string) {
      const stamp = { ...outcome, returnedAt: Date.now(), sequence, resultDigest }
      if (route) {
        const { batchId, step } = route
        const item = batches.get(batchId)!.steps[step - 1]
        const receipt = { ...item, ...stamp }
        if (receipt.dispatched === false) delete receipt.startedAt
        commit({ action: 'progress', batchId, step, receipt })
      }
      if (outcome.job && outcome.state !== 'waiting' &&
          ['wait_trial_job', 'inspect_trial_job', 'cancel_trial_job', 'wait_research_job', 'cancel_research_job'].includes(name)) {
        for (const batch of batches.values()) {
          const index = batch.steps.findIndex(s => s.state === 'waiting' && s.job?.id === outcome.job!.id)
          if (index < 0 || !permitted(batch)) continue
          const receipt = { ...batch.steps[index], ...stamp }
          commit({ action: 'progress', batchId: batch.batchId, step: index + 1, receipt })
        }
      }
    },
  }
}
