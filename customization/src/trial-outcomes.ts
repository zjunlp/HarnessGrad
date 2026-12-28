import type { Comparison, Run } from '../contract.ts'
import { isUngradedTrial } from './assessment-score.ts'
import { deployedComponentDigest } from './components.ts'
import { digest, publicTrialBinding, taskInput } from './execution.ts'
import { matchesPublicTrial, publicResult, publicTrialExecutions } from './trial-files.ts'
import { currentPublicCase, publicSlots } from './public-cases.ts'
import { isPublicRowAuthorized } from './public-execution-evidence.ts'
import { scopeFeedback } from './probe-feedback.ts'
import type { EvidenceReport } from './evidence-report-contract.ts'
import { comparisonCaseId } from './opinions.ts'
import type { Records } from './records.ts'

// Reporting can use the saved reference. Where source records are available,
// verify the originating receipt too, including the submitted answer.
export function verifiedTrialReuse(run: Run, row: Comparison, candidate: number, records?: Partial<Pick<Records, 'get'>>) {
  const side = candidate ? 'candidate' : 'original'
  const id = row.executionIds?.[side]
  const answer = row[side]
  const verdict = candidate ? row.candidateVerdict : row.originalVerdict
  const reuse = row.reusedExecutions?.[side]
  // Approved execution reuse citing an original execution (same-run or cross-run)
  // without minting a synthetic execution ticket in run.executionHistory.
  if (
    !reuse ||
    reuse.executionId !== id ||
    !reuse.sourceRunId ||
    !answer ||
    row.error ||
    row.kind !== 'development' ||
    !currentPublicCase(run, row)
  ) {
    return
  }
  const input = taskInput(row.check)
  if (reuse.conditions.inputDigest && reuse.conditions.inputDigest !== input) return
  if (
    reuse.conditions.environmentDigest &&
    run.executionEnvironment !== undefined &&
    reuse.conditions.environmentDigest !== run.executionEnvironment
  ) {
    return
  }
  if (candidate && reuse.conditions.componentsDigest) {
    const skills = run.attempts?.[candidate - 1]?.skills
    if (!skills || digest(skills.map(deployedComponentDigest)) !== reuse.conditions.componentsDigest) return
  }
  const sourceRun = reuse.sourceRunId === run.id ? run : records?.get?.(reuse.sourceRunId)
  if (records && !sourceRun) return
  const sourceTicket = sourceRun?.executionHistory?.find((entry) => entry.id === reuse.executionId)
  if (sourceRun) {
    if (
      !sourceTicket ||
      sourceTicket.side !== side ||
      sourceTicket.input !== input ||
      (sourceTicket.answerDigest && sourceTicket.answerDigest !== digest(answer)) ||
      (reuse.sourceRunId !== run.id && sourceTicket.status !== 'completed' && sourceTicket.status !== 'reused')
    ) {
      return
    }
  }
  if (
    verdict?.binding &&
    (verdict.binding.executionId !== id ||
      verdict.binding.side !== side ||
      verdict.binding.answerSha256 !== digest(answer))
  ) {
    return
  }
  return reuse
}

// One row per measured side of a public case. Keep the process exit, the
// grading decision and the actual calls distinct. A successful script alone
// says nothing about the correctness of its output.
export function trialOutcomes(
  run: Run,
  filter: {
    example?: number
    candidate?: number
    executions?: string[]
    includeRepeats?: boolean
    records?: Partial<Pick<Records, 'get'>>
  } = {},
) {
  const ids = filter.executions && new Set(filter.executions)
  const allowed = new Map(publicTrialExecutions(run).filter(x => !ids || ids.has(x.id)).map(x => [x.id, x]))
  const rows = publicSlots(run, [...(run.comparisons ?? []), ...(run.unmeasuredProbes ?? [])]
    .filter(row => row.kind === 'development'))
  const live = filter.records?.get?.(run.id) ?? run
  const visible = (row: Comparison) => !filter.records || isPublicRowAuthorized(run, row, filter.records, live)
  function outcome(row: Comparison, base: Comparison, example: number, candidate: number, repeat?: number) {
    const side = candidate ? 'candidate' : 'original'
    const id = row.executionIds?.[side]
    if (!id || (ids && !ids.has(id)) || !visible(row)) return []
    const answer = row[side]
    const verdict = candidate ? row.candidateVerdict : row.originalVerdict
    const grade = isUngradedTrial(row) ? 'ungraded' as const : verdict?.status ?? 'pending' as const
    const reuse = row.reusedExecutions?.[side]
    const item = allowed.get(id)
    if (item && matchesPublicTrial(run, item, row, candidate)) {
      if (!answer || item.input !== taskInput(row.check) || item.answerDigest !== digest(answer)) return []
      const reused = item.status === 'reused' || !!item.reusedFrom || (!!reuse && reuse.executionId === item.id)
      const capture = !reused && item.trace?.source === (run.harness ?? 'codex') && !item.trace.interruption
        ? item.trace.capture : undefined
      return [{
        example, source: row.source, candidate, execution: item.id, ...(repeat && { repeat }),
        ...(reuse && reuse.executionId === item.id && { sourceRunId: reuse.sourceRunId }),
        timeSource: reused ? 'reused' as const : 'measured' as const,
        traceCapture: capture === 'complete' || capture === 'partial' ? capture : 'unavailable' as const,
        status: reused ? 'reused' as const : item.status, durationMs: answer.durationMs,
        grade,
        ...scopeFeedback(base),
        reason: verdict?.reason, calls: answer.executions?.map(({ kind, component, entry, status }) =>
          ({ kind, component, entry, status })),
      }]
    }
    if (!reuse || !answer || !verifiedTrialReuse(run, row, candidate, filter.records)) return []
    return [{
      example, source: row.source, candidate, execution: id, ...(repeat && { repeat }),
      sourceRunId: reuse.sourceRunId,
      timeSource: 'reused' as const,
      traceCapture: 'unavailable' as const,
      status: 'reused' as const, durationMs: answer.durationMs,
      grade,
      ...scopeFeedback(base),
      reason: verdict?.reason, calls: answer.executions?.map(({ kind, component, entry, status }) =>
        ({ kind, component, entry, status })),
    }]
  }
  return rows.flatMap(({ row: base, example }) => {
    if (filter.example !== undefined && example !== filter.example) return []
    if (!visible(base)) return []
    const facts = filter.candidate ? [] : outcome(base, base, example, 0)
    for (const [n, attempt] of (run.attempts ?? []).entries()) {
      if (filter.candidate !== undefined && n + 1 !== filter.candidate) continue
      const row = publicResult(attempt, base)
      if (row) facts.push(...outcome(row, base, example, n + 1))
    }
    if (filter.includeRepeats) {
      const seen = new Set(facts.map(f => f.execution))
      const add = (trial: Comparison, candidate: number, repeat: number) => {
        if (filter.candidate !== undefined && candidate !== filter.candidate) return
        for (const fact of outcome(trial, base, example, candidate, repeat)) {
          if (!seen.has(fact.execution)) facts.push(fact)
          seen.add(fact.execution)
        }
      }
      base.repetitions?.forEach((trial, i) => add(trial, 0, i + 1))
      run.attempts?.forEach((attempt, n) => {
        const parent = publicResult(attempt, base)
        if (!parent || !visible(parent)) return
        parent.repetitions?.forEach((trial, i) => {
          add(trial, 0, i + 1)
          add(trial, n + 1, i + 1)
        })
      })
    }
    return facts
  })
}

// One receipt may serve many comparisons. Include earlier failures even
// when a successful retry replaced the row's pointer, and references to
// another run even though the current run did not issue a fresh receipt.
export function publicAttempts(run: Run, records?: Pick<Records, 'get'>) {
  const attempts: NonNullable<EvidenceReport['publicAttempts']> = []
  const live = records?.get(run.id) ?? run
  const slots = publicSlots(run, [...(run.comparisons ?? []), ...(run.unmeasuredProbes ?? [])]
    .filter(row => row.kind === 'development')).filter(({ row }) => isPublicRowAuthorized(run, row, records, live))
  const outcomes = trialOutcomes(run, { records, includeRepeats: true })
  const local = new Map(outcomes.filter(o => !o.sourceRunId || o.sourceRunId === run.id).map(o => [o.execution, o]))
  const bindings = new Map<number, Map<string, typeof slots[number]>>()
  for (const { id, publicTrial, side, status, retryOf } of publicTrialExecutions(run)) {
    if (!publicTrial || (side === 'original') !== (publicTrial.candidate === 0)) continue
    const { candidate, repeat, binding } = publicTrial
    if (!bindings.has(candidate)) bindings.set(candidate,
      new Map(slots.map(slot => [publicTrialBinding(run, slot.row, side, candidate), slot])))
    const slot = bindings.get(candidate)!.get(binding)
    if (!slot) continue
    const answer = local.get(id)
    attempts.push({ example: slot.example, caseId: comparisonCaseId(slot.row)!, candidate, side, status,
      executionId: id, sourceRunId: run.id, ...(repeat && { repeat }), ...(retryOf && { retryOf }),
      ...(answer && { grade: answer.grade }) })
  }
  for (const { example, sourceRunId, execution, repeat, candidate, grade } of outcomes) {
    if (!sourceRunId || sourceRunId === run.id) continue
    const slot = slots.find(s => s.example === example)
    if (slot) attempts.push({ example, caseId: comparisonCaseId(slot.row)!, candidate,
      side: candidate ? 'candidate' : 'original', status: 'reused', executionId: execution, sourceRunId,
      ...(repeat && { repeat }), grade })
  }
  return attempts
}
