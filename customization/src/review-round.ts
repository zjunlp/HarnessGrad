import type { Comparison, Run } from '../contract.ts'
import type { AcceptanceCondition, AcceptanceProof, AcceptanceSpace, RevisionItem } from './acceptance-contract.ts'
import { effectiveStatus } from './assessment-score.ts'
import { evidenceScope, proofIndex, workspace } from './acceptance-evidence.ts'
import { componentDigest } from './components.ts'
import { digest } from './execution.ts'
import { privateProgress } from './private-plan.ts'
import { caseKey, type Records } from './records.ts'
import { requirementLink, validQuote } from './protocol.ts'

// Give the writer a direction, never private tasks or free-form reviewer text.
const areas = {
  behavior: '答题表现',
  artifact: '组件内容或脚本',
  source: '来源与引用',
  execution: '答题时的实际执行',
  research: '定制时的资料查阅记录',
} as const
export const causes: Record<RevisionItem['cause'], string> = {
  incorrect: '结果与要求不符',
  missing: '缺少要求的内容',
  extra: '包含明确禁止的内容',
  order: '顺序不符',
  format: '输出格式不符',
  execution: '执行过程不符',
  evidence: '引用或查阅记录不符',
}

export function canRevise(run: Run): boolean {
  return (
    !run.reuseSkill &&
    run.acceptance?.basis?.purpose !== 'final' &&
    !run.rounds?.some((r) => r.acceptance?.basis) &&
    run.policy !== 'trial' &&
    run.phase !== 'packaging' &&
    (!!run.acceptance || !run.rounds?.some((r) => r.candidate === (run.selectedAttempt ?? 0)))
  )
}

type History = Pick<Records, 'reviewHistory'>

// Across runs a local candidate number, proof ID or reviewer wording is not
// an identity. A changed installation, input, answer or grader is new evidence.
// Ignore incidental changes to elapsed time, token use and feedback wording.
function observation(
  run: Run, space: AcceptanceSpace, rows: Comparison[], c: AcceptanceCondition, proof: AcceptanceProof,
) {
  const side = space.candidate ? 'candidate' : 'original'
  const row = proof.comparison ? rows[proof.comparison - 1] : undefined
  const installation = () => [
    run.harness ?? 'codex', run.harnessVersion, run.executionEnvironment, run.actor, run.actorThinkingLevel,
    space.candidate ? (run.attempts?.[space.candidate - 1]?.skills ?? run.skills)?.map(componentDigest) : run.baselineId,
  ]
  const measurements = row && [row, ...(row.repetitions ?? [])].map(item => {
    const id = item.executionIds?.[side]
    const receipt = id && run.executionHistory?.find(e => e.id === id)
    const answer = item[side]
    return [
      receipt ? receipt.version : installation(),
      answer?.output, answer?.artifacts, answer?.artifactEncodings, answer?.extraArtifactCount,
      effectiveStatus(item, side),
    ]
  })
  return digest([
    c.requirementVersion ?? requirementLink(run, c.source ?? 'goal', c.requirement, c.authorityQuote).requirementVersion,
    c.kind, proof.kind, row && caseKey(row.check.prompt, row.check.fileTask),
    row && (row.grading?.version ?? [row.check.expected, row.check.match, row.check.fileTask?.outputs]),
    measurements ?? installation(), proof.detail, proof.artifact,
  ])
}

function previousSignals(run: Run, records?: History) {
  const sent = new Set<string>()
  for (const prior of records?.reviewHistory(run) ?? []) {
    for (const { acceptance: space, comparisons } of prior.rounds ?? []) {
      if (!space?.revision?.length || space.status !== 'completed') continue
      for (const { id } of space.revision) {
        const c = space.conditions.find(item => item.id === id)
        if (c?.status !== 'failed') continue
        for (const proof of space.proofs)
          if (c.proofIds?.includes(proof.id)) sent.add(observation(prior, space, comparisons, c, proof))
      }
    }
  }
  return sent
}

// A replay still refutes a claim. Reporting changes on the same private
// input repeatedly, however, would give the writer a holdout oracle.
export function revisionOptions(run: Run, records?: History): RevisionItem[] {
  const space = run.acceptance
  if (
    !space ||
    !canRevise(run) ||
    space.candidate !== (run.selectedAttempt ?? 0) ||
    !space.conditions.some((c) => c.status === 'failed') ||
    space.conditions.some((c) => c.status === 'clarify')
  )
    return []
  const index = proofIndex(run, space)
  const sent = previousSignals(run, records)
  const items: RevisionItem[] = []
  for (const c of space.conditions) {
    if (c.status !== 'failed' || !c.reason) continue
    if (c.source === 'reference') {
      if (!validQuote(run.reference, c.requirement) || !validQuote(run.goal, c.authorityQuote)) continue
      const link = requirementLink(run, 'reference', c.requirement, c.authorityQuote)
      if (link.requirementId !== c.requirementId || link.requirementVersion !== c.requirementVersion) continue
    } else {
      if (!validQuote(run.goal, c.requirement)) continue
      if (c.requirementVersion && c.requirementVersion !== requirementLink(run, 'goal', c.requirement).requirementVersion)
        continue
    }
    const prior = (run.rounds ?? []).filter(({ acceptance: old }) =>
      old?.revision?.some(({ id }) =>
        old.conditions.some((p) => p.id === id && p.kind === c.kind &&
          (p.source ?? 'goal') === (c.source ?? 'goal') && p.requirement === c.requirement),
      ),
    )
    const fresh = space.proofs.some((proof, i) => {
      if (!c.proofIds?.includes(proof.id) || !index[i].usableFor.includes(c.id)) return false
      if (c.kind === 'behavior') {
        if (proof.kind !== 'comparison' || !index[i].failedFor?.includes(c.id)) return false
      } else if (proof.status !== 'fail' && proof.status !== 'uncertain') return false
      if (sent.size && sent.has(observation(run, space, run.comparisons ?? [], c, proof))) return false
      if (proof.comparison) {
        const row = run.comparisons?.[proof.comparison - 1]
        if (!row || row.error || row.seal || row.usedInReview?.length) return false
        const key = caseKey(row.check.prompt, row.check.fileTask)
        return !run.rounds?.some((r) =>
          r.comparisons.some((p) => caseKey(p.check.prompt, p.check.fileTask) === key),
        )
      }
      return !prior.some(
        (r) =>
          r.candidate === space.candidate &&
          r.acceptance?.proofs.some((p) => p.kind === proof.kind && p.detail === proof.detail),
      )
    })
    if (!fresh) continue
    const cause =
      c.kind === 'execution'
        ? 'execution'
        : c.kind === 'source' || c.kind === 'research'
          ? 'evidence'
          : 'incorrect'
    items.push({ id: c.id, cause })
  }
  return items
}

// Validate both model arguments and persisted requests at the point of use.
export function checkedRevision(options: RevisionItem[], input: unknown): RevisionItem[] | undefined {
  if (!Array.isArray(input) || !input.length) return
  const selected: RevisionItem[] = []
  for (const item of input) {
    if (
      !options.some((o) => o.id === item?.id) ||
      selected.some((o) => o.id === item.id) ||
      typeof item.cause !== 'string' ||
      !Object.hasOwn(causes, item.cause)
    )
      return
    selected.push({ id: item.id, cause: item.cause })
  }
  return selected
}

function feedbackFor(run: Run, candidate: number, records?: History) {
  const space = run.acceptance
  if (space) {
    if (space.status !== 'completed' || !space.revision) return
    const items = checkedRevision(revisionOptions(run, records), space.revision)
    if (!items) return
    const lines = new Set<string>()
    for (const { id, cause } of items) {
      const c = space.conditions.find((c) => c.id === id)!
      lines.add(
        '请核对' + areas[c.kind ?? 'behavior'] + '。' + causes[cause] + '，涉及原始要求「' + c.requirement + '」。',
      )
    }
    return [...lines].sort().join('')
  }
  // Policies without a reviewer only have the locked comparison verdict.
  const failed = (run.comparisons ?? []).filter(
    (c) =>
      (c.kind === 'validation' || (c.kind === 'regression' && run.policy !== 'specified')) &&
      !c.error &&
      (!c.review || ['accept', 'overlap'].includes(c.review.status)) &&
      effectiveStatus(c, candidate ? 'candidate' : 'original') === 'fail',
  )
  if (!failed.length) return
  return failed.some((c) => candidate && effectiveStatus(c, 'original') === 'pass')
    ? '核对发现起始版本能完成的任务出现退步。'
    : failed.some((c) => c.kind === 'regression')
      ? '之前通过审核的公开案例仍有未满足项。'
      : '保留的验收要求未全部通过。'
}

// Never inject a saved free-text field into the author session. Restore
// exactly the public quote and the allowed issue category from the handoff.
export function authorFeedback(run: Run) {
  return run.rounds?.flatMap(({ acceptance, candidate, comparisons }, index) => {
    const feedback = feedbackFor({
      ...run, selectedAttempt: candidate, acceptance, comparisons, rounds: run.rounds?.slice(0, index),
    }, candidate)
    return feedback ? [{ candidate, feedback }] : []
  })
}

function archive(run: Run, candidate: number, feedback: string) {
  const rounds = (run.rounds ??= [])
  rounds.push({
    at: Date.now(),
    candidate,
    feedback,
    comparisons: run.comparisons ?? [],
    ...(run.coverage && { coverage: run.coverage }),
    ...(run.acceptance && { acceptance: run.acceptance }),
    ...(run.evaluationPlan && { evaluationPlan: run.evaluationPlan }),
  })
  // A new candidate must not inherit the previous suite's completed
  // targets. The previous validation rows remain private regressions.
  delete run.pendingReviews
  delete run.reservedDrafts
  delete run.acceptance
  delete run.evaluationPlan
  delete run.coverage
}

// Diagnosis can select a version even when it finds nothing to fix. Reopen
// the locked plan on fresh inputs, keeping the diagnostic answers as regression
// evidence only. The phase and purpose are persisted together before any I/O.
export function beginFinalReview(run: Run): boolean {
  const space = run.acceptance
  const rows = run.comparisons
  if (
    (run.policy ?? 'independent') !== 'independent' || run.phase === 'packaging' ||
    space?.basis?.purpose !== 'diagnostic' || space.status !== 'completed' ||
    space.candidate !== (run.selectedAttempt ?? 0) || space.revision || space.deferred?.length ||
    !rows?.length || rows.some(row => row.seal || row.error) || run.pendingReviews?.length ||
    run.rounds?.some(round => round.acceptance?.basis) ||
    !space.conditions.some(c => c.kind === 'behavior' && c.status === 'passed')
  ) return false
  const plan = privateProgress(run, space)
  if (plan.awaitingPlan || plan.unplannedConditions?.length || plan.remainingPlanConditions?.length ||
      plan.progress?.remaining || plan.unstableConditions?.length || plan.repeatFailed || plan.repeatUncertain ||
      (plan.progress && plan.progress.measuredRepeats < plan.progress.plannedRepeats)) return false
  const scope = evidenceScope(run, space)
  if (space.conditions.some(c => !['passed', 'not_applicable'].includes(scope.currentStatus(c)))) return false

  archive(run, space.candidate, '')
  run.comparisons = structuredClone(rows)
  const next = workspace(run, false)
  next.status = 'running'
  next.startedAt = next.updatedAt = Date.now()
  next.cases = []
  delete next.proposal
  delete next.recoveryKey
  delete next.progress
  delete next.summary
  if (next.casePlan) {
    delete next.casePlan.progress
    for (const group of next.casePlan.items) delete group.reservedInputs
  }
  run.phase = 'evaluation'
  run.stage = 'validating'
  return true
}

export function requestRevision(run: Run, records?: History): boolean {
  if (!canRevise(run)) return false
  const candidate = run.selectedAttempt ?? 0
  const comparisons = run.comparisons ?? []
  const feedback = feedbackFor(run, candidate, records)
  if (!feedback) return false
  archive(run, candidate, feedback)
  run.comparisons = structuredClone(comparisons.filter((c) => c.kind === 'development'))
  run.phase = 'agent'
  run.stage = 'improving'
  return true
}
