import type { Comparison, Run, Skill, Verdict } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { deployedComponentDigest } from './components.ts'
import { resolveComparisonSource } from './controls.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from './evaluation/engine.ts'
import { readScoring, specifiedCheck, validateScoringIntent } from './evaluation/plan.ts'
import { collectedFiles, gradingTargets, selectSavedFiles } from './evaluation/saved-files.ts'
import { sameCheck } from './evidence-overlap.ts'
import { digest, executionVersion, taskInput } from './execution.ts'
import { deliveryPaths, openCollection } from './file-contract.ts'
import { presenceOnlySchema, probePaths } from './probe-request.ts'
import { trialScope } from './sample-operations.ts'
import { resolveComparisonReceipt, verifySubmission, type ReceiptLookup } from './sealed-submission.ts'
import {
  hasServiceChecks, serviceChecks, serviceChecksSchema, serviceInput, ServiceValidationError, withServiceChecks,
} from './service-contract.ts'
import { startEffect } from './tool-operations.ts'
import { verifyCitations } from './trial-citations.ts'
import { gradingMaterialSelection, type gradingMaterials } from './trial-materials.ts'
import { CheckIssue } from './trials.ts'

type Side = 'original' | 'candidate'
type Assessment = NonNullable<Run['observationAssessments']>[number]
type Materials = Partial<Awaited<ReturnType<typeof gradingMaterials>>>
type Options = Materials & {
  run: Run
  row: Comparison
  space?: AcceptanceSpace
  reason: string
  execution?: string
  candidate?: number
  ordinal?: number
  exact?: unknown
  match?: unknown
  scoring?: unknown
  presenceOnly?: unknown
  serviceChecks?: unknown
  grading: GradingContext
  environmentRoot?: string
  records?: ReceiptLookup
  baseline?: Skill[]
  priorInspectedAt?: number
  verify?: () => void
}

const text = { type: 'string', minLength: 1 }
export const evaluationFields = {
  execution: text, reason: text, expected: text, ...gradingMaterialSelection,
  exact: { type: 'boolean' }, match: { type: 'string', enum: ['exact', 'rubric'] },
  scoring: { type: 'object' }, presenceOnly: presenceOnlySchema, serviceChecks: serviceChecksSchema,
}
export const evaluationInstructions = '向已判分或仅观察的原卷追加评价，保留原判，不重答、不计事前成绩。' +
  '用 reason 说明依据。expected 核对正文，逐字用 exact=true，scoring 提供判项，outputFileIds 选参考文件，' +
  'presenceOnly 只查交付路径。serviceChecks 只检查原服务流水，可指定 method、path 和 expect，不能改动初态或响应。'

function criterion(options: Options, selected: Comparison) {
  const { row, expected, exact, match } = options
  if (exact !== undefined && typeof exact !== 'boolean') throw new CheckIssue('exact 请填写布尔值。')
  if (match !== undefined && match !== 'exact' && match !== 'rubric') throw new CheckIssue('match 仅支持 exact 或 rubric。')
  if (match !== undefined && exact !== undefined && (match === 'exact') !== exact)
    throw new CheckIssue('exact 与 match 的取值矛盾，请明确匹配方式。')
  const presenceOnly = probePaths(options.presenceOnly, 'presenceOnly')
  const scoring = options.scoring === undefined ? undefined : readScoring(options.scoring, !!options.space)
  let task = structuredClone(row.check.fileTask)
  // Retain the actual task and collection contract. The old answer key, scripts
  // and controls belong exclusively to the original grading version.
  if (task) {
    task.deliverables = deliveryPaths(task)
    task.outputs = {}
    delete task.evaluators
    delete task.presenceOnly
    if (task.service) task.service = serviceInput(task.service)
  }
  if (options.serviceChecks !== undefined) {
    if (!task?.service) throw new CheckIssue('原任务未提供服务，无法核对服务操作。')
    try {
      task.service = withServiceChecks(task.service, options.serviceChecks)
    } catch (error) {
      if (error instanceof ServiceValidationError) throw new CheckIssue(error.message)
      throw error
    }
  }
  if (task && openCollection(task)) {
    const targets = new Set([...Object.keys(options.outputs ?? {}), ...(presenceOnly ?? []), ...gradingTargets(scoring)])
    const declared = new Set(deliveryPaths(task))
    const collected = collectedFiles(selected)
    if ([...targets].some(path => !declared.has(path) && !collected.has(path)))
      throw new CheckIssue('请按原任务的清单或实际收取的路径核对。')
    task = selectSavedFiles(task, targets, collected, options.outputs)
  }
  if (options.outputs) {
    if (!task || Object.keys(options.outputs).some(name => !deliveryPaths(task).includes(name)))
      throw new CheckIssue('补判参考文件必须对应原任务的交付路径。')
    task.outputs = options.outputs
    if (options.encodings) task.encodings = { ...task.encodings, ...options.encodings }
  }
  if (presenceOnly?.length) {
    if (!task) throw new CheckIssue('presenceOnly 只能引用原任务的交付清单。')
    task.presenceOnly = presenceOnly
  }
  validateScoringIntent({ expected, exact, match, scoring, fileTask: task }, { postHoc: true })
  if (!expected?.trim() && !scoring && !presenceOnly?.length && !hasServiceChecks(task?.service) && !options.outputs)
    throw new CheckIssue('请提供 expected、scoring、outputFileIds、serviceChecks 或 presenceOnly。')
  const check = specifiedCheck(row.check.prompt, expected ?? '', exact ?? match === 'exact', row.check.label, task, scoring)
  const files = [...(row.check.trialMaterials?.files ?? []).filter(f => f.use === 'input'), ...(options.trialMaterials?.files ?? [])]
  if (options.trialMaterials || files.length) {
    check.trialMaterials = { ...options.trialMaterials, ...(files.length && { files }) }
    verifyCitations(check)
  }
  if (taskInput(check) !== taskInput(row.check)) throw new CheckIssue('事后补判不能改变作答时的输入、可见信息或交付义务。')
  return check
}

// Select the actual execution, not a prompt, candidate label or display index.
// The detached grading plan never mutates a comparison, its score or its repeats.
export async function appendEvaluation(options: Options) {
  const { run, row, space, reason, grading, execution, environmentRoot, records, priorInspectedAt } = options
  if (!reason.trim()) throw new CheckIssue('追加评价时请说明依据。')
  const candidate = options.candidate ?? space?.candidate ?? run.selectedAttempt ?? 0
  const selected = options.candidate ? run.attempts?.[options.candidate - 1]?.skills : run.skills
  const components = (skills?: Skill[]) => skills && digest(skills.map(deployedComponentDigest))
  const expected = { original: components(options.baseline), candidate: components(selected) }
  const attempts = [row, ...row.repetitions ?? []]
  const samples = attempts.flatMap((entry, repeat) => {
    const sides = (['original', 'candidate'] as const).filter(side =>
      entry[side] && (execution === undefined || entry.executionIds?.[side] === execution))
    if (!sides.length) return []
    if (entry.kind !== row.kind || !sameCheck(row, entry)) throw new CheckIssue('复答与原任务条件不一致。')
    return [{ entry, repeat, sides }]
  })
  if (!samples.length || (execution !== undefined && (samples.length !== 1 || samples[0].sides.length !== 1)))
    throw new CheckIssue('请指定可核实的已保存答卷或复答执行编号。')
  const input = taskInput(row.check)
  function verify() {
    grading.signal.throwIfAborted()
    options.verify?.()
    const seen = new Set<string>()
    const localById = new Map((run.executionHistory ?? grading.receipts)?.map(t => [t.id, t]))
    return samples.flatMap(({ entry, sides }) => sides.map(side => {
      if (!resolveComparisonSource(run, entry, records).usable) throw new CheckIssue('原答卷或材料已不可用。')
      const resolved = resolveComparisonReceipt(run, entry, side, { records, environmentRoot, localById })
      const ticket = resolved?.ticket
      if (!ticket || !['completed', 'reused'].includes(ticket.status) ||
          (ticket.receipt && (!ticket.receipt.complete || ticket.receipt.version !== ticket.version)))
        throw new CheckIssue('无法确认完整执行回执，不能直接复用。')
      if (seen.has(ticket.id)) throw new CheckIssue('检测到重复的执行回执，不能直接复用。')
      seen.add(ticket.id)
      if (ticket.side !== side || ticket.scope !== entry.kind ||
          (!resolved.crossRun && ticket.revision !== (run.conversation?.revision ?? 1)))
        throw new CheckIssue('执行回执作用域、版本或执行侧不一致。')
      if (expected[side] !== undefined && ticket.components !== expected[side])
        throw new CheckIssue('组件摘要已变更，不能直接复用先前答卷。')
      if (ticket.input !== input || ticket.answerDigest !== digest(entry[side]))
        throw new CheckIssue('答卷与输入或回执摘要不一致，不能直接复用。')
      const profile = entry.check.fileTask?.environment
      if ((run.executionEnvironment && ticket.environment !== run.executionEnvironment) ||
          (profile && run.taskEnvironments?.[profile] && ticket.taskEnvironment !== run.taskEnvironments[profile]))
        throw new CheckIssue('执行环境已变更，需重新执行。')
      if (executionVersion(entry.check, ticket, run.browserEnvironment) !== ticket.version)
        throw new CheckIssue('执行条件已变更，需重新执行。')
      if (environmentRoot) verifySubmission(environmentRoot, run.projectId ?? run.id, ticket, entry[side]!)
      return ticket
    }))
  }
  const receipts = verify()
  // A recovered receipt can receive a fresh synthetic end time on each lookup.
  const snapshot = (items: typeof receipts) => digest([row, items.map(({ endedAt, ...ticket }) => ticket), run.conversation?.revision])
  const original = snapshot(receipts)
  const selectedRow = execution ? { ...samples[0].entry, repetitions: undefined,
    [samples[0].sides[0] === 'candidate' ? 'original' : 'candidate']: undefined } : row
  const check = criterion(options, selectedRow)
  const prior = space?.field?.publicAssessments ?? (space ? [] : run.observationAssessments ?? [])
  const key = (entry: Comparison, side: Side) => digest([
    entry.reusedExecutions?.[side]?.sourceRunId ?? run.id, entry.executionIds?.[side], entry.grading?.version, check,
  ])
  const cached = new Map(prior.map(a => [a.request, a]))
  const drafts: Assessment[] = []
  const ctx: GradingContext = { ...grading, receipts, beforeModelCall() {
    grading.beforeModelCall?.()
    startEffect()
  } }
  const plan: Comparison = { kind: row.kind, source: row.source, check }
  // Derivation may normalize the grading plan. Compute keys before that happens.
  const pending = samples.map(({ entry, sides, repeat }) => ({ entry, sides, repeat, keys: sides.map(s => key(entry, s)) }))
  const postHocEvaluation = { attachedAt: Date.now(), priorBlind: false as const, reason: reason.trim(),
    ...(priorInspectedAt !== undefined && { priorInspectedAt }) }
  const assessments: Assessment[] = []
  for (const { entry, repeat, sides, keys } of pending) {
    const missing = sides.filter((_, i) => !cached.has(keys[i]))
    if (missing.length) {
      const record = plan.grading ?? await prepareGrading(plan, ctx)
      if (record.status !== 'validated') throw new CheckIssue(record.reason ?? '事后补充的判据未通过预检。')
      plan.grading = record
      const verdicts = await evaluateAnswers({ ...plan, executionIds: entry.executionIds,
        original: entry.original, candidate: entry.candidate }, missing, ctx)
      for (const [i, side] of missing.entries()) {
        const verdict = verdicts[i]
        if (!verdict) throw new CheckIssue('事后补充判据未能返回完整结果。')
        const assessment: Assessment = {
          request: keys[sides.indexOf(side)], execution: entry.executionIds![side]!,
          sourceRunId: entry.reusedExecutions?.[side]?.sourceRunId ?? run.id,
          side, candidate: side === 'original' ? 0 : candidate,
          caseId: entry.caseId ?? row.caseId ?? row.publicCase?.id ?? row.sample?.id,
          ...((options.ordinal ?? repeat) && { repeat: options.ordinal ?? repeat }), ...(entry.grading && { priorVersion: entry.grading.version }),
          postHocEvaluation, grading: record, verdict,
          criteria: { expected: check.expected, match: check.match, scoring: check.scoring, trialMaterials: check.trialMaterials,
            presenceOnly: check.fileTask?.presenceOnly,
            ...(check.fileTask?.service && { serviceChecks: serviceChecks(check.fileTask.service) }) },
        }
        drafts.push(assessment)
        cached.set(assessment.request, assessment)
      }
    }
    for (const request of keys) assessments.push(cached.get(request)!)
  }
  if (original !== snapshot(receipts) || original !== snapshot(verify()))
    throw new CheckIssue('补判期间原答卷或执行依据发生变化，已保留原记录。')
  if (drafts.length) {
    startEffect()
    const store = space ? ((space.field ??= {}).publicAssessments ??= []) : (run.observationAssessments ??= [])
    store.push(...drafts)
  }
  const results = (repeat: number): Partial<Record<Side, Verdict>> => Object.fromEntries(
    assessments.filter(a => (a.repeat ?? 0) === repeat).map(a => [a.side, a.verdict]))
  return { diagnosticOnly: true, ...(!drafts.length && { cached: true }), assessments,
    scope: trialScope({ ...plan, grading: assessments[0].grading, postHocEvaluation }),
    reusedAnswers: [...new Set(assessments.map(a => a.side))], verdicts: results(0),
    ...(row.repetitions?.length && { repetitions: row.repetitions.map((_, i) => results(i + 1)) }),
    postHocEvaluation: assessments[0].postHocEvaluation }
}
