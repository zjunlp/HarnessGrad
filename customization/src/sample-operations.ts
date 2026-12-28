import { randomUUID } from 'node:crypto'
import type { Comparison, Run } from '../contract.ts'
import type { SampleProvenance } from './material-groups.ts'
import { controlMethods } from './evaluation/plan.ts'
import { fileCoverage, replyMode } from './file-contract.ts'
import { hasServiceChecks } from './service-contract.ts'
import { effectiveStatus, isUngradedTrial } from './assessment-score.ts'
import { digest, taskInput } from './execution.ts'

// Unified sample creation, provenance binding, status projection shared across trials and field/probes (Plan Section 7.2).

export function buildSampleProvenance(options: {
  id?: string
  source: SampleProvenance['source']
  groupId?: string
  committedAt?: number
  scored: boolean
  postHoc?: boolean
}): SampleProvenance {
  return {
    id: options.id ?? 'S-' + randomUUID(),
    source: options.source,
    ...(options.groupId && { groupId: options.groupId }),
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
    committedAt?: number
    scored?: boolean
  } = {},
): Comparison {
  const scored = options.scored ?? !isUngradedTrial(row)
  row.sample ??= buildSampleProvenance({
    id: options.id ?? row.caseId ?? row.publicCase?.id,
    source: row.source,
    groupId: options.groupId ?? row.materialGroupId,
    committedAt: options.committedAt,
    scored,
  })
  row.caseId = row.caseId ?? row.publicCase?.id ?? row.sample.id
  if (options.groupId && !row.materialGroupId) row.materialGroupId = options.groupId
  return row
}

// Summarize planned targets without copying references, grader code or inputs.
// Actual results (including skipped or reused checks) remain on each verdict.
export function trialScope(row: Comparison) {
  const { check, sample, grading } = row
  const mode = row.postHocEvaluation ? 'postHoc' : isUngradedTrial(row)
    ? 'observe' : sample?.delegated ? 'delegated' : 'direct'
  const files = check.fileTask
  const methods = mode === 'observe' ? [] : grading?.status === 'validated'
    ? grading.methods.map(({ id, kind, path }) => ({ id, kind, ...(path && { path }) }))
    : [
        ...controlMethods(check).map(item => ({
          id: item.id, kind: item.kind, ...(item.kind !== 'files' && item.path && { path: item.path }),
        })),
        ...(hasServiceChecks(files?.service) ? [{ id: '@service', kind: 'service' }] : []),
        ...(files?.environment ? [{ id: '@environment', kind: 'environment' }] : []),
      ]
  const { paths, presenceOnly, unchecked } = files ? fileCoverage(files, methods) :
    { paths: [], presenceOnly: [], unchecked: [] }
  return {
    mode, reply: files ? replyMode(files) : 'required',
    methods: methods.filter(m => m.kind !== 'files' || m.id !== 'Q1'),
    ...(paths.length && { deliverables: paths, presenceOnly, unchecked }),
  }
}

export function summarizeSampleStatus(
  run: Run,
  comparison: number,
  row: Comparison,
  selected: 'candidate' | 'original',
) {
  const status = (c: Comparison, side: typeof selected) => {
    if (!c[side]) return 'unmeasured'
    if (!isUngradedTrial(c)) return effectiveStatus(c, side) ?? 'uncertain'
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
    scope: trialScope(row),
    ...(row.caseId && { caseId: row.caseId }),
    ...(row.sample && { sample: row.sample }),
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
