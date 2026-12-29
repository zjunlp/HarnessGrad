import type { Run, SelectionReview } from '../contract.ts'
import type { ProjectedOpinion } from './material-groups.ts'
import type { Runtime } from './config.ts'
import { digest } from './execution.ts'
import { deliveryLimitations, hasEntryFailure } from './delivery-status.ts'
import { canRecallSession } from './knowledge-filter.ts'
import { canUseAsBaseline } from './controls.ts'
import { diagnosticObservations, releasedAssessments } from './diagnostic-observations.ts'
import { isTextCredentialSafe, projectRunOpinions, relatedOpinions } from './opinions.ts'
import { isUngradedTrial } from './assessment-score.ts'
import { currentDisputes, statusWithDisputes } from './field/disputes.ts'
import type { Records } from './records.ts'
import type { selectionTarget } from './selection-target.ts'

// Follow the comparison pinned on submission, never today's project default.
// Derive this view on read so that a repaired successor cannot erase a gap.
export function baselineLimitations(
  baseline: Run | undefined, records: Records, runtime?: Runtime, recipient?: Run,
) {
  if (!baseline?.delivery) return
  if (!canUseAsBaseline(baseline, records, { explicit: true }).allowed ||
      (recipient && !canRecallSession(baseline, recipient, records)))
    return ['当前权限无法核对起始版的交付限制。']
  const notes = deliveryLimitations(baseline.delivery).filter(note => isTextCredentialSafe(note, runtime))
  if (notes.length) return notes
}

// A citation records what was consulted, never which version the author recommends.
function selectionAdvice(opinions: ProjectedOpinion[], candidate: number) {
  return relatedOpinions(opinions, op => {
    if (!op.decision && !op.action) return false
    const target = op.target
    if (target && 'candidate' in target && target.candidate && target.candidate !== candidate) return false
    return op.purpose !== 'reuse' || (target?.kind === 'baseline' ? !candidate : target?.kind !== 'candidate' || !!candidate)
  })
}

// A selection may refer to a retained package. Check both the commissioning
// run and the package actually selected. No activity sequence, costs, download
// policy or unrelated project progress enter the user's confirmation.
export function selectionReview(
  run: Run,
  target: Extract<ReturnType<typeof selectionTarget>, { allowed: true }>,
  previous: string | null,
  records: Records,
  runtime?: Runtime,
): SelectionReview {
  const { selected, bare } = target
  const sources = selected.id === run.id ? [run] : [run, selected]
  const limitations = new Set<string>()
  const measurements = sources.map(source => {
    const rows = source.comparisons ?? []
    const read = statusWithDisputes(currentDisputes(source), rows)
    const tested = source.selectedAttempt ? 'candidate' : 'original'
    const prefix = source.id === run.id ? '' : '目标版本 ' + source.id + ' · '
    return rows.flatMap((first, index) => [first, ...(first.repetitions ?? [])].flatMap((row, repeat) => {
      if (!row[tested] || isUngradedTrial(row)) return []
      const status = read(row, tested)
      if (status !== 'fail' && status !== 'uncertain') return []
      const id = row.executionIds?.[tested]
      const version = tested === 'candidate' ? row.candidateVerdict?.version : row.originalVerdict?.version
      const label = prefix + '#' + (index + 1) + (tested === 'candidate' ? ' 候选版' : ' 起始版') +
        (repeat ? '复答 ' + repeat : '计分首答') + (status === 'fail' ? '未通过' : '未核实')
      limitations.add(label + (id ? ' · ' + id : ''))
      return [[id, status, row.grading?.version, version]]
    }))
  })
  const advice = sources.map(source => {
    const projection = projectRunOpinions(source, records, runtime, { reader: 'user' })
    const prefix = source.id === run.id ? '' : '目标版本 ' + source.id + ' · '
    const restricted = projection.reviewUnavailable ? source.acceptance?.field?.report?.limitations : undefined
    for (const note of [...(source.limitations ?? []).filter(text => !restricted?.includes(text)), ...projection.limitations]) {
      if (isTextCredentialSafe(note, runtime)) limitations.add(prefix + note)
    }
    const gaps = source.assessment?.gapDetails
    for (const item of gaps ? [...gaps.selected, ...gaps.comparison] : source.assessment?.gaps ?? [])
      if (isTextCredentialSafe(item, runtime)) limitations.add(prefix + item)
    if (source.assessment?.fulfillment === 'unmet') limitations.add(prefix + '受测版本有未满足的要求。')
    if (source.assessment?.fulfillment === 'unverified') limitations.add(prefix + '受测版本仍有要求未核实。')
    // Advisory observations are not votes. Keep them visible even when the
    // author gave no recommendation, and only for the actual selection.
    const candidate = source.selectedAttempt ?? 0
    for (const item of diagnosticObservations(source, records, { candidate })) {
      if (item.candidate !== candidate) continue
      const label = prefix + (candidate ? '候选版 ' + candidate : '起始版') + '观察 ' + item.executionId
      if (item.status === 'failed' || (item.status === 'interrupted' && !item.recovered))
        limitations.add(label + ' 执行未完成，不能据此判断答卷。')
    }
    for (const item of releasedAssessments(source, records)) {
      if (item.candidate !== candidate || item.status === 'pass') continue
      const label = prefix + (candidate ? '候选版 ' + candidate : '起始版') + ' · ' + item.execution +
        (item.repeat ? ' 复答 ' + item.repeat : '') + (item.author === 'reviewer' ? ' 验收' : ' 研发')
      limitations.add(label + '事后补判' + (item.status === 'fail' ? '未通过' : '未核实') + '，不计入事前得分。')
    }
    return { runId: source.id, opinions: selectionAdvice(projection.opinions, candidate) }
  })
  const report = !bare && selected.delivery?.report
  const facts = {
    ...(report && { technical: {
      target: report.target,
      checks: { build: report.build.status, install: report.install.status, remove: report.remove.status,
        terminal: report.terminal.status, permissions: report.permissions.status },
      ...(report.usageUnknown?.length && { usageUnknown: report.usageUnknown }),
      entries: report.entries
        .filter(entry => entry.required || hasEntryFailure(entry) || report.usageUnknown?.includes(entry.component))
        .map(item => ({
          component: item.component, entry: item.entry, kind: item.kind, required: !!item.required,
          invocation: item.invocation?.status, permissions: item.permissions.status, tool: item.tool.status,
          ...(item.replay?.failed && { replay: item.replay }),
          ...(item.probeSha256 && { probeSha256: item.probeSha256 }),
        })),
    } }),
    targetId: selected.id, previous, bare, harness: selected.harness ?? 'codex',
    harnessVersion: selected.harnessVersion, candidate: selected.selectedAttempt ?? 0,
    ...(!bare && { archiveSha256: selected.delivery?.archiveSha256 }),
    advice, limitations: [...limitations],
  }
  return { ...facts, fingerprint: digest({ ...facts, measurements }) }
}
