import { randomUUID } from 'node:crypto'
import type { Comparison, Run, Verdict } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import type { SampleProvenance } from './material-groups.ts'
import type { ScoringPlan } from './evaluation/types.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from './evaluation/engine.ts'
import { effectiveStatus } from './assessment-score.ts'
import { componentDigest } from './components.ts'
import { sameCheck } from './evidence-overlap.ts'
import { digest, executionVersion, taskInput } from './execution.ts'
import { verifySubmission } from './sealed-submission.ts'
import { CheckIssue } from './trials.ts'

// Unified sample creation, provenance binding, status projection, and post-hoc
// criterion attachment shared across trials and field/probes (Plan Section 7.2).

export function buildSampleProvenance(options: {
  id?: string
  source: SampleProvenance['source']
  groupId?: string
  planId?: string
  planVersion?: number
  committedAt?: number
  scored: boolean
  postHoc?: boolean
}): SampleProvenance {
  return {
    id: options.id ?? 'S-' + randomUUID(),
    source: options.source,
    ...(options.groupId && { groupId: options.groupId }),
    ...(options.planId && { planId: options.planId }),
    ...(options.planVersion !== undefined && { planVersion: options.planVersion }),
    ...(options.committedAt !== undefined && { committedAt: options.committedAt }),
    addedAt: Date.now(),
    scored: options.scored,
    ...(options.postHoc && { postHoc: true }),
  }
}

export function bindComparisonSample(
  row: Comparison,
  options: {
    id?: string
    groupId?: string
    planId?: string
    planVersion?: number
    committedAt?: number
    scored?: boolean
  } = {},
): Comparison {
  const scored = options.scored ?? !row.observeOnly
  row.sample ??= buildSampleProvenance({
    id: options.id ?? row.caseId ?? row.publicCase?.id,
    source: row.source,
    groupId: options.groupId ?? row.materialGroupId,
    planId: options.planId ?? row.planId,
    planVersion: options.planVersion,
    committedAt: options.committedAt,
    scored,
  })
  row.caseId = row.caseId ?? row.publicCase?.id ?? row.sample.id
  if (options.planId && !row.planId) row.planId = options.planId
  if (options.groupId && !row.materialGroupId) row.materialGroupId = options.groupId
  return row
}

export function summarizeSampleStatus(
  run: Run,
  comparison: number,
  row: Comparison,
  selected: 'candidate' | 'original',
) {
  const status = (c: Comparison, side: typeof selected) => {
    if (!c[side]) return 'unmeasured'
    if (!c.observeOnly) return effectiveStatus(c, side) ?? 'uncertain'
    const id = c.executionIds?.[side]
    const ticket = run.executionHistory?.find((item) => item.id === id)
    if (
      ticket?.receipt?.complete &&
      ['completed', 'reused'].includes(ticket.status) &&
      ticket.side === side &&
      ticket.scope === c.kind &&
      ticket.answerDigest === digest(c[side])
    ) {
      return 'observed'
    }
    const reuse = c.reusedExecutions?.[side]
    if (
      reuse &&
      reuse.executionId === id &&
      (!reuse.conditions.inputDigest || reuse.conditions.inputDigest === taskInput(c.check)) &&
      (!ticket ||
        (ticket.side === side &&
          ticket.scope === c.kind &&
          ticket.receipt?.complete &&
          ticket.answerDigest === digest(c[side])))
    ) {
      return 'observed'
    }
    return 'unmeasured'
  }
  return {
    comparison,
    ...(row.caseId && { caseId: row.caseId }),
    ...(row.sample && { sample: row.sample }),
    ...(row.planId && { planId: row.planId }),
    ...(row.observeOnly && { observeOnly: true }),
    ...(row.postHocEvaluation && { postHocEvaluation: row.postHocEvaluation }),
    source:
      row.source === 'history' || row.review?.status === 'overlap'
        ? 'regression'
        : 'exploration',
    selected,
    candidate: status(row, 'candidate'),
    original: status(row, 'original'),
    repeats: row.repetitions?.map((r) => status(r, selected)) ?? [],
    ...(selected === 'candidate' &&
      row.repetitions?.some((r) => r.original) && {
        originalRepeats: row.repetitions.map((r) => status(r, 'original')),
      }),
    inspect:
      '按 comparison 在 evidence.list 查 cite，用 inspect_records 的 cites 核对实测记录。复答只反映同一输入的波动。',
  }
}

// Attach a criterion post-hoc to an earlier observeOnly answer (Plan Section 7.2 & 3.1).
// Checks execution reusability (input, environment, components, intact receipt),
// grades the saved answer(s), and marks postHocEvaluation (NEVER backdated as pre-committed blind evaluation).
export async function attachCriterionToObservation(options: {
  run: Run
  space?: AcceptanceSpace
  row: Comparison
  reason: string
  expected?: string
  match?: 'exact' | 'rubric'
  scoring?: ScoringPlan
  grading: GradingContext
  environmentRoot?: string
  expectedComponents?: Partial<Record<'original' | 'candidate', string>>
  priorInspectedAt?: number
}): Promise<{
  reusedAnswers: ('original' | 'candidate')[]
  verdicts: Partial<Record<'original' | 'candidate', Verdict>>
  repetitions?: Partial<Record<'original' | 'candidate', Verdict>>[]
  postHocEvaluation: NonNullable<Comparison['postHocEvaluation']>
}> {
  const {
    run,
    row,
    reason,
    expected,
    match,
    scoring,
    grading,
    environmentRoot,
    expectedComponents,
    priorInspectedAt,
  } = options
  if (!row.observeOnly) {
    throw new CheckIssue('只有先前的纯观察（observeOnly）记录才需要事后补充判据。')
  }
  if (!reason.trim()) throw new CheckIssue('事后补充判据时请说明依据。')
  if (!expected?.trim() && !scoring) {
    throw new CheckIssue('请提供 expected 或 scoring 判据以核对已观察答卷。')
  }
  const sides = (['original', 'candidate'] as const).filter((side) => !!row[side])
  if (!sides.length) {
    throw new CheckIssue('该观察记录尚无可复用的已保存答卷。')
  }
  const repetitions = row.repetitions ?? []
  for (const rep of repetitions) {
    if (rep.kind !== row.kind || rep.observeOnly !== row.observeOnly || !sameCheck(row, rep)) {
      throw new CheckIssue('复测观察记录与主记录不一致，不能事后补充判据。')
    }
  }

  // Verify Section 3.1 answer reusability against execution receipts and sealed workspace
  // across BOTH primary row and every repetition BEFORE mutating any state.
  const projectId = run.projectId ?? run.id
  const inputKey = taskInput(row.check)
  const expectedRevision = run.conversation?.revision ?? 1
  const resolvedComponents: Partial<Record<'original' | 'candidate', string>> = {
    ...(run.skills !== undefined && { candidate: digest(run.skills.map(componentDigest)) }),
    ...expectedComponents,
  }
  const allReceipts = grading.receipts ?? run.executionHistory
  const usedTicketIds = new Set<string>()
  const validateEntryReceipts = (entry: Comparison) => {
    const entrySides = (['original', 'candidate'] as const).filter((side) => !!entry[side])
    for (const side of entrySides) {
      const id = entry.executionIds?.[side]
      const ticket =
        (id ? allReceipts?.find((e) => e.id === id) ?? run.executionHistory?.find((e) => e.id === id) : undefined)
      if (!ticket || !['completed', 'reused'].includes(ticket.status)) {
        throw new CheckIssue(`无法确认 ${side} 侧观察答卷的完整执行回执，不能直接复用。`)
      }
      if (usedTicketIds.has(ticket.id)) {
        throw new CheckIssue(`检测到重复的执行回执（${side} 侧），不能直接复用。`)
      }
      usedTicketIds.add(ticket.id)
      if (ticket.side !== side || ticket.scope !== row.kind || ticket.revision !== expectedRevision) {
        throw new CheckIssue(`${side} 侧观察答卷的执行回执作用域、版本或执行侧不一致，不能直接复用。`)
      }
      if (resolvedComponents[side] !== undefined && ticket.components !== resolvedComponents[side]) {
        throw new CheckIssue(`${side} 侧组件摘要已变更，不能直接复用先前观察答卷。`)
      }
      if (ticket.input !== inputKey || ticket.answerDigest !== digest(entry[side])) {
        throw new CheckIssue(`${side} 侧观察答卷与输入或回执摘要不一致，不能直接复用。`)
      }
      if (run.executionEnvironment && ticket.environment !== run.executionEnvironment) {
        throw new CheckIssue(`${side} 侧观察答卷的执行环境已变更，需重新执行。`)
      }
      const taskProfile = entry.check.fileTask?.environment
      if (
        taskProfile &&
        run.taskEnvironments?.[taskProfile] &&
        ticket.taskEnvironment !== run.taskEnvironments[taskProfile]
      ) {
        throw new CheckIssue(`${side} 侧任务环境配置已变更，需重新执行。`)
      }
      if (executionVersion(entry.check, ticket, run.browserEnvironment) !== ticket.version) {
        throw new CheckIssue(`${side} 侧执行条件已变更，需重新执行。`)
      }
      if (environmentRoot) {
        verifySubmission(environmentRoot, projectId, ticket, entry[side]!)
      }
    }
    return entrySides
  }

  validateEntryReceipts(row)
  const repSidesList = repetitions.map((rep) => validateEntryReceipts(rep))

  const nextCheck = {
    ...row.check,
    ...(expected !== undefined && { expected }),
    ...(match !== undefined && { match }),
    ...(scoring !== undefined && { scoring }),
  }
  const draft: Comparison = {
    ...structuredClone(row),
    check: nextCheck,
    observeOnly: undefined,
  }
  const evalCtx: GradingContext = {
    ...grading,
    receipts: grading.receipts ?? run.executionHistory,
  }
  const record = await prepareGrading(draft, evalCtx)
  if (record.status !== 'validated') {
    throw new CheckIssue(record.reason ?? '事后补充的判据未通过预检。')
  }
  const updatedCheck = draft.check
  draft.grading = record
  const evaluated = await evaluateAnswers(draft, sides, evalCtx)
  const verdicts: Partial<Record<'original' | 'candidate', Verdict>> = {}
  sides.forEach((side, i) => {
    const verdict = evaluated[i]
    if (!verdict) throw new CheckIssue('事后补充判据未能返回完整结果。')
    verdicts[side] = verdict
  })

  const repetitionVerdicts: Partial<Record<'original' | 'candidate', Verdict>>[] = []
  for (let idx = 0; idx < repetitions.length; idx++) {
    const rep = repetitions[idx]!
    const repSides = repSidesList[idx]!
    const repVerdicts: Partial<Record<'original' | 'candidate', Verdict>> = {}
    if (repSides.length) {
      const repDraft: Comparison = {
        ...structuredClone(rep),
        check: structuredClone(updatedCheck),
        observeOnly: undefined,
        grading: structuredClone(record),
      }
      const repEvaluated = await evaluateAnswers(repDraft, repSides, evalCtx)
      repSides.forEach((side, i) => {
        const verdict = repEvaluated[i]
        if (!verdict) throw new CheckIssue('事后补充判据未能返回复测记录的完整结果。')
        repVerdicts[side] = verdict
      })
    }
    repetitionVerdicts.push(repVerdicts)
  }

  // Commit atomically onto primary row AND every repetition; mark explicitly as post-hoc
  // (never blind pre-committed).
  const postHocEvaluation: NonNullable<Comparison['postHocEvaluation']> = {
    attachedAt: Date.now(),
    ...(priorInspectedAt !== undefined && { priorInspectedAt }),
    priorBlind: false,
    reason: reason.trim(),
  }
  row.check = updatedCheck
  delete row.observeOnly
  row.grading = record
  if (verdicts.original) row.originalVerdict = verdicts.original
  else delete row.originalVerdict
  if (verdicts.candidate) row.candidateVerdict = verdicts.candidate
  else delete row.candidateVerdict
  row.postHocEvaluation = postHocEvaluation
  if (row.sample) {
    row.sample.scored = true
    row.sample.postHoc = true
  } else {
    row.sample = buildSampleProvenance({
      id: row.caseId ?? row.publicCase?.id,
      source: row.source,
      groupId: row.materialGroupId,
      planId: row.planId,
      scored: true,
      postHoc: true,
    })
  }
  row.caseId = row.caseId ?? row.publicCase?.id ?? row.sample.id

  for (let idx = 0; idx < repetitions.length; idx++) {
    const rep = repetitions[idx]!
    const repVerdicts = repetitionVerdicts[idx]!
    rep.check = structuredClone(updatedCheck)
    delete rep.observeOnly
    rep.grading = structuredClone(record)
    if (repVerdicts.original) rep.originalVerdict = repVerdicts.original
    else delete rep.originalVerdict
    if (repVerdicts.candidate) rep.candidateVerdict = repVerdicts.candidate
    else delete rep.candidateVerdict
    rep.postHocEvaluation = { ...postHocEvaluation }
    if (rep.sample) {
      rep.sample.scored = true
      rep.sample.postHoc = true
    } else {
      rep.sample = { ...row.sample }
    }
    rep.caseId = rep.caseId ?? row.caseId
  }

  return {
    reusedAnswers: sides,
    verdicts,
    ...(repetitions.length && { repetitions: repetitionVerdicts }),
    postHocEvaluation,
  }
}
