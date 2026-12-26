import { repeatEvidence } from './repeat-evidence.ts'
import { hash } from 'node:crypto'
import type { Answer, Run, Comparison } from '../contract.ts'
import {
  conditionTitle,
  type AcceptanceSpace,
  type AcceptanceProof,
  type AcceptanceCondition,
} from './acceptance-contract.ts'
import type { RequirementCoverage } from './evaluation-contract.ts'
import { planGaps } from './case-plan.ts'
import { effectiveStatus } from './assessment-score.ts'
import {
  contrastGaps, contrastStatus, independentCases, independentRequirements, needsReplacement, originContrasts,
} from './evidence-overlap.ts'
import { digest } from './execution.ts'
import { CheckIssue } from './trials.ts'
import { requirementChanges, unassignedFailure } from './requirement-comparison.ts'
import { text } from './acceptance/requirements/register.ts'
import { artifactEvidence } from './acceptance/requirements/artifacts.ts'

export function workspace(run: Run): AcceptanceSpace {
  const candidate = run.selectedAttempt ?? 0
  const basis = () => {
    const digest = (items: unknown[]) =>
      hash('sha256', JSON.stringify([...new Set(items.map((v) => JSON.stringify(v)))].sort()))
    return {
      source: digest(run.attempts?.[candidate - 1]?.citations ?? []),
      research: digest([
        ...(run.steps ?? []).filter((s) => s.outcome === 'done' && s.catalogRead).map((s) => s.catalogRead),
        ...(run.evidence ?? []).filter((e) => e.receipt).map((e) => [e.kind, e.url, e.sha256, e.offset, e.length]),
      ]),
    }
  }
  if (!run.acceptance) {
    run.acceptance = {
      id: crypto.randomUUID(),
      candidate,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      conditions: [],
      notes: [],
      proofs: [],
      cases: [],
    }
  }
  const space = run.acceptance!
  if (space.candidate !== candidate) throw new Error('验收记录与选定版本不一致。')
  space.authorBasis ??= basis()
  return space
}

// Private replays keep their reviewed scope, but not the prior version's case
// or proof. Public regression examples have no such acceptance scope.
function reviewedReplay(row: Comparison) {
  return (
    row.kind === 'validation' &&
    row.source === 'history' &&
    (row.review?.status === 'accept' || row.review?.status === 'overlap')
  )
}

// Resuming after the actor returned, but before Pi observed the tool result,
// must reconstruct exactly the same proof without a second model invocation.
export function recordResults(
  run: Run,
  space: AcceptanceSpace,
  source?: { comparison: number; operationId?: string },
) {
  const comparisons = run.comparisons ?? []
  for (const [i, row] of comparisons.entries()) {
    const index = i + 1
    const verdict = space.candidate ? row.candidateVerdict : row.originalVerdict
    if (!verdict || row.observeOnly ||
        space.proofs.some((p) => p.kind === 'comparison' && p.comparison === index)) continue
    const task = space.cases.find((c) => c.comparison === index)
    const conditions = space.conditions.filter(
      (c) =>
        c.kind === 'behavior' &&
        (row.source === 'user' || reviewedReplay(row) || !!task) &&
        row.review?.covers?.includes(conditionTitle(c)),
    )
    space.proofs.push({
      id: crypto.randomUUID(),
      at: Date.now(),
      kind: 'comparison',
      comparison: index,
      ...(source?.comparison === index && source.operationId && { operationId: source.operationId }),
      status:
        row.error || (row.review && !['accept', 'overlap'].includes(row.review.status))
          ? 'uncertain'
          : verdict.status,
      summary: row.check.label,
      conditionIds: conditions.map((c) => c.id),
    })
  }
}

// Proofs are append-only within one candidate. Expose compact local references
// to Pi, but keep unique IDs on disk and across versions.
function shortRef(space: AcceptanceSpace, index: number) {
  return 'V' + space.candidate + 'P' + (index + 1)
}

export function proofRef(space: AcceptanceSpace, id: string) {
  const index = space.proofs.findIndex((p) => p.id === id)
  return index < 0 ? id : shortRef(space, index)
}

export function lookupProof(space: AcceptanceSpace, id: unknown) {
  return space.proofs.find((p, i) => p.id === id || id === shortRef(space, i))
}

export function conditionView(space: AcceptanceSpace, c: AcceptanceCondition) {
  return { ...c, proofIds: c.proofIds?.map((id) => proofRef(space, id)) }
}

function measurements(space: AcceptanceSpace, rows: Comparison[]) {
  const results = new Map<number, AcceptanceProof>()
  for (const p of space.proofs) {
    if (p.kind !== 'comparison' || !p.comparison) continue
    if (measured(space, rows[p.comparison - 1], p.status)) results.set(p.comparison, p)
  }
  return results
}

function measured(space: AcceptanceSpace, row: Comparison | undefined, status: AcceptanceProof['status']) {
  if (!row || row.error || (row.kind === 'validation' && !row.review)) return false
  const side = space.candidate ? 'candidate' : 'original'
  const verdict = space.candidate ? row.candidateVerdict : row.originalVerdict
  const answer = row[side]
  if (!answer || verdict?.status !== status || verdict.ungraded ||
      (row.review && !['accept', 'overlap'].includes(row.review.status))) return false
  const binding = verdict.binding
  return !binding || (binding.side === side && binding.executionId === row.executionIds?.[side] &&
    binding.answerSha256 === digest(answer))
}

// inspect_records can also return the answer alone. A terminal response
// never establishes that an action was attempted or observed.
function observedExecution(row: Comparison, side: 'candidate' | 'original', proof: AcceptanceProof) {
  const answer = row[side]
  if (!answer || row.error) return false
  const nonempty = (items: unknown) => Array.isArray(items) && items.length > 0
  const observed = (item: Pick<Answer, 'skillRead' | 'skillReads' | 'commands' | 'executions'>) =>
    typeof item.skillRead === 'boolean' || nonempty(item.skillReads) ||
    nonempty(item.commands) || nonempty(item.executions)
  if (!proof.detail) return observed(answer) || !!answer.service ||
    (row.kind === 'development' && nonempty(answer.environment?.components))
  try {
    const receipt = JSON.parse(proof.detail)
    if (!receipt || receipt.repeat !== undefined) return false
    const actionRecord = receipt.actions && typeof receipt.actions === 'object' ? receipt.actions : undefined
    const answerRecord = receipt.answer && typeof receipt.answer === 'object' ? receipt.answer : undefined
    return (
      observed(receipt) ||
      (actionRecord && observed(actionRecord)) ||
      (answerRecord && observed(answerRecord)) ||
      (actionRecord && nonempty(actionRecord.observedTools?.calls)) ||
      (!!answer.service && (Array.isArray(receipt.service?.calls) || Array.isArray(actionRecord?.observedService?.calls))) ||
      (row.kind === 'development' && !!answer.environment &&
        (nonempty(receipt.environment?.components) ||
          nonempty(actionRecord?.observedEnvironment) ||
          nonempty(receipt.operations) ||
          !!receipt.operation))
    )
  } catch {
    return false
  }
}

// Linking a condition to a document cannot turn the document into an
// observation of the delivered code or the actor's actual execution.
function observesSubject(c: AcceptanceCondition, p: AcceptanceProof) {
  // Stored observations from earlier versions only carry the inspected
  // objects in the receipt. Do not infer a delivery from a catalog ID.
  function inspected(field: 'delivery' | 'citations') {
    if (field === 'delivery' ? p.comparedDelivery : p.citationList) return true
    if (!p.detail) return false
    try {
      const receipt = JSON.parse(p.detail)
      return field === 'delivery'
        ? typeof receipt?.delivery?.component === 'string'
        : Array.isArray(receipt?.citations)
    } catch {
      return false
    }
  }
  switch (c.kind) {
    case 'research':
      return !!p.authorActivity && (p.kind === 'inspect_research' || p.kind === 'inspect_component')
    case 'source':
      return (
        p.kind === 'inspect_citation' ||
        p.kind === 'check_evidence' ||
        (p.kind === 'inspect_component' && (!!p.authorActivity || inspected('citations')))
      )
    case 'artifact':
      if (c.artifactScope === 'internal') return false
      if (c.artifactScope === 'new' || c.artifactScope === 'implementation' || c.artifactScope === 'delivered')
        return p.kind === 'inspect_component' && p.artifact?.subject === 'contents' &&
          (!p.authorActivity || inspected('delivery')) &&
          (c.artifactScope !== 'new' || p.artifact.changed === true)
      if (p.artifact?.subject === 'inventory' && p.artifact.count === undefined) return false
      return (
        p.kind === 'probe_locked_script' ||
        (p.kind === 'inspect_component' && (!p.authorActivity || inspected('delivery')))
      )
    case 'execution':
      return p.kind === 'inspect_records'
    default:
      return false
  }
}

export function evidenceScope(run: Pick<Run, 'comparisons'>, space: AcceptanceSpace) {
  const { missing, inapplicable, inconsistent } = artifactEvidence(space)
  const rows = run.comparisons ?? []
  const independent = independentCases(rows)
  const side = space.candidate ? 'candidate' : 'original'
  // These gaps concern reviewer-designed tests of the grader. Preserve them
  // for review without treating an unfinished test as an answer defect.
  const open = contrastGaps(rows, side, space)
  const repeats = repeatEvidence(rows, side, 'validation', space.conditions)
  const replacement = new Set(
    space.conditions
      .filter((c) => c.kind === 'behavior' && needsReplacement(rows, conditionTitle(c), side, space.conditions))
      .map((c) => c.id),
  )
  const results = measurements(space, rows)
  const parents = new Map<AcceptanceProof, AcceptanceProof>()
  for (const p of space.proofs) {
    if (!['inspect_records', 'recompute_records'].includes(p.kind) || !p.comparison || p.status === 'error')
      continue
    const row = rows[p.comparison - 1]
    const result = results.get(p.comparison)
    if (result && (space.candidate ? row?.candidate : row?.original)) parents.set(p, result)
  }

  function priorContext(p: AcceptanceProof) {
    if (p.kind !== 'comparison' || p.status !== 'pass' || !p.comparison || p.conditionIds.length) return false
    const row = rows[p.comparison - 1]
    return (
      results.get(p.comparison) === p &&
      (row.kind === 'development' || row.kind === 'regression') &&
      effectiveStatus(row, side) === 'pass'
    )
  }

  function measurement(p: AcceptanceProof) {
    if (p.kind !== 'comparison') return parents.get(p)
    return p.comparison && results.get(p.comparison) === p ? p : undefined
  }

  function independentFor(c: AcceptanceCondition, p: AcceptanceProof) {
    if (c.kind !== 'behavior' || !p.comparison || !p.conditionIds.includes(c.id)) return false
    const row = rows[p.comparison - 1]
    // An extra calculation inherits the scope fixed before seeing the answer.
    if (!independent.has(row) || !measurement(p)?.conditionIds.includes(c.id)) return false
    const title = conditionTitle(c)
    const status = effectiveStatus(row, side, title)
    return (status === 'pass' || status === 'fail') &&
      !!independentRequirements(row, space.conditions, side)?.includes(title)
  }

  function outcome(c: AcceptanceCondition, p: AcceptanceProof) {
    if (!c.kind || p.status === 'error' || !p.conditionIds.includes(c.id)) return
    if (c.kind !== 'behavior') {
      if (!observesSubject(c, p)) return
      if (inconsistent && c.kind === 'artifact' && p.kind === 'inspect_component') return 'uncertain'
      if (c.kind === 'artifact' && p.artifact?.subject === 'inventory' && p.artifact.count === 0)
        return missing(c, p) ? 'fail' : undefined
      if (c.kind === 'execution') {
        const row = p.comparison && rows[p.comparison - 1]
        if (!row || !observedExecution(row, side, p)) return
      }
      return p.status === 'uncertain' ? 'observation' : p.status
    }
    if (p.kind !== 'comparison' || !p.comparison || !measurement(p)) return
    const row = rows[p.comparison - 1]
    const title = conditionTitle(c)
    if (!row.review?.covers?.includes(title)) return
    const status = effectiveStatus(row, side, title)
    const readings = repeats.get(row)
    if (readings?.some(r => r.failedFor.includes(c.id))) return 'fail'
    if (status !== 'fail' && readings?.some(r => r.unresolvedFor.includes(c.id))) return 'uncertain'
    if (status === 'fail' && unassignedFailure(row, side))
      return 'unassigned'
    if (status === 'pass' && replacement.has(c.id)) return 'replacement'
    return status
  }

  function supports(c: AcceptanceCondition, p: AcceptanceProof, opinion?: 'passed' | 'failed') {
    const status = outcome(c, p)
    if (status === 'observation') return true
    if (status === 'fail') return opinion !== 'passed'
    if (opinion === 'failed' || status !== 'pass') return false
    if (c.kind !== 'behavior') return true
    if (!independentFor(c, p)) return false
    if (c.sameInputAs?.length) {
      const answer = measurement(p)
      if (!answer || !c.sameInputAs.every(id => {
        const other = space.conditions.find(entry => entry.id === id)
        return other && independentFor(other, answer) && outcome(other, answer) === 'pass'
      })) return false
    }
    // Planned quantities are checked separately. Even without an active plan
    // a single submission cannot support a claim about repeated behavior.
    return c.verification !== 'stability' || !!repeats.get(rows[p.comparison! - 1])?.some(
      reading => [c.id, ...(c.sameInputAs ?? [])].every(id =>
        reading.measuredFor.includes(id) && !reading.failedFor.includes(id) && !reading.unresolvedFor.includes(id)),
    )
  }

  // Recompute on each snapshot, including when a ruling changed after a
  // prior opinion. An unlocated failure blocks all affected approvals.
  type Issue = { proof: AcceptanceProof; reason: NonNullable<ReturnType<typeof outcome>> }
  const blockers = new Map<string, Issue[]>()
  const missingDeliverables = new Map<string, AcceptanceProof>()
  for (const c of space.conditions) {
    for (const proof of space.proofs) {
      const reason = outcome(c, proof)
      if (reason === 'fail' && missing(c, proof) && !missingDeliverables.has(c.id))
        missingDeliverables.set(c.id, proof)
      if (!reason || reason === 'pass' || reason === 'observation' || reason === 'replacement') continue
      const entries = blockers.get(c.id) ?? []
      entries.push({ proof, reason })
      blockers.set(c.id, entries)
    }
  }
  function currentStatus(c: AcceptanceCondition) {
    if (missingDeliverables.has(c.id)) return 'failed'
    const status = c.status
    if (status === 'not_applicable')
      return !blockers.has(c.id) && inapplicable(c, space.proofs.filter(p => c.proofIds?.includes(p.id)))
        ? status : 'unverified'
    if (status !== 'passed' && status !== 'failed') return status
    if (status === 'passed' && (blockers.has(c.id) || replacement.has(c.id))) return 'unverified'
    return space.proofs.some((p) => c.proofIds?.includes(p.id) && supports(c, p, status))
      ? status
      : 'unverified'
  }
  return {
    independent,
    independentFor,
    measurement,
    supports,
    inapplicable,
    priorContext,
    parents,
    outcome,
    open,
    replacement,
    blockers,
    missingDeliverables,
    currentStatus,
  }
}

export function proofIndex(run: Run, space: AcceptanceSpace) {
  const scope = evidenceScope(run, space)
  return space.proofs.map((proof, i) => {
    const { detail: _, at: _at, operationId: _operation, ...p } = proof
    const row = p.comparison ? run.comparisons?.[p.comparison - 1] : undefined
    const linked = space.conditions.filter((c) => p.conditionIds.includes(c.id))
    const passedFor: string[] = []
    const failedFor: string[] = []
    const unresolvedFor: string[] = []
    for (const c of linked) {
      const status = scope.outcome(c, proof)
      if (status === 'pass' && scope.independentFor(c, proof)) passedFor.push(c.id)
      if (status === 'fail') failedFor.push(c.id)
      if (
        status === 'uncertain' ||
        status === 'unassigned' ||
        status === 'replacement'
      )
        unresolvedFor.push(c.id)
    }
    return {
      ...p,
      id: shortRef(space, i),
      usableFor: linked.filter((c) => scope.supports(c, proof)).map((c) => c.id),
      ...(proof.artifact?.subject === 'inventory' && {
        notApplicableFor: linked.filter(c => scope.inapplicable(c, [proof])).map(c => c.id),
        failedFor,
      }),
      ...(row && {
        independent: scope.independent.has(row),
        ...(row.review?.origins && {
          contrasts: linked.flatMap((c) => {
            const origin = row.review?.origins?.find((o) => o.requirement === conditionTitle(c))
            return origin ? originContrasts(origin).map(contrast => ({
              condition: c.id, riskId: contrast.riskId, status: contrastStatus(row, { ...origin, contrast }),
            })) : []
          }),
          unknownOriginFor: linked.filter((c) => !scope.independentFor(c, proof) && row.review?.origins?.some(
            (o) => o.requirement === conditionTitle(c) && o.method === 'unknown',
          )).map((c) => c.id),
        }),
        replacementFor: linked.filter((c) => scope.replacement.has(c.id)).map((c) => c.id),
        passedFor,
        failedFor,
        unresolvedFor,
        ...(scope.priorContext(proof) && { priorContext: true }),
        independentFor: linked.filter((c) => scope.independentFor(c, proof)).map((c) => c.id),
        ...(p.kind === 'comparison' && {
          novelFor: scope.independent.has(row)
            ? linked.filter((c) => scope.independentFor(c, proof) &&
                row.review?.novelCoverage?.includes(conditionTitle(c))).map((c) => c.id)
            : [],
        }),
        original: effectiveStatus(row, 'original'),
        candidate: effectiveStatus(row, 'candidate'),
      }),
    }
  })
}

export function members(value: unknown, entries: { id: string }[], error: string) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    new Set(value).size !== value.length ||
    !value.every((id) => entries.some((c) => c.id === id))
  )
    throw new CheckIssue(error)
  return [...value] as string[]
}
export { text, conditionKinds, addConditions } from './acceptance/requirements/register.ts'

// Keep accepted rows even when a sibling edit is invalid. Final submission
// also rechecks saved rows in case a later measurement contradicted them.
export function assessConditions(
  run: Run,
  space: AcceptanceSpace,
  reports: unknown,
  mode: 'record' | 'complete' | 'revise',
  seen = space.proofs.length,
) {
  if (space.candidate !== (run.selectedAttempt ?? 0)) throw new CheckIssue('验收记录与选定版本不一致。')
  const finish = mode !== 'record'
  if (!space.conditions.length) throw new CheckIssue('请先登记验收条件。')
  if (!Array.isArray(reports) || (!finish && !reports.length))
    throw new CheckIssue('请用 results 提交要更新的条件。')
  const errors: string[] = []
  // The model cannot have read observations requested in the same reply.
  const observed = space.proofs.slice(0, seen)
  const { supports, inapplicable, priorContext, parents, blockers, replacement, missingDeliverables } = evidenceScope(run, space)
  const saved = new Set<string>()
  const confirmedMissing = new Set<string>()
  // A linked, observed empty inventory is decisive. It cannot be weakened
  // by an uncertain opinion, a correction, or omission on final submission.
  function absence(c: AcceptanceCondition, proof: AcceptanceProof): AcceptanceCondition {
    confirmedMissing.add(c.id)
    const { stopReason: _stop, ...condition } = c
    return {
      ...condition, status: 'failed', proofIds: [proof.id],
      reason: '锁定版本的组件清单为空，缺少用户明确要求交付的组件。',
    }
  }
  const validate = (c: AcceptanceCondition, entry: AcceptanceCondition | Record<string, unknown>): AcceptanceCondition => {
    const status = entry.status
    if (
      status !== 'passed' &&
      status !== 'failed' &&
      status !== 'not_applicable' &&
      status !== 'missing' &&
      status !== 'unverified' &&
      status !== 'clarify' &&
      status !== 'error'
    )
      throw new CheckIssue('请报告该条件的状态。')
    const reason = text(entry.reason)
    // Only a new, explicit opinion can request automatic references. Rechecking
    // an old opinion must never silently replace its withdrawn evidence.
    const issues = blockers.get(c.id) ?? []
    let ids: string[] = []
    if (entry !== c && entry.proofIds === undefined) {
      ids = observed.filter(p => {
        if (status === 'passed' || status === 'failed') return supports(c, p, status)
        if (status === 'not_applicable') return inapplicable(c, [p])
        return status === 'unverified' && issues.some(issue => issue.proof === p)
      }).map(p => p.id)
    } else if (entry.proofIds !== undefined && (!Array.isArray(entry.proofIds) || entry.proofIds.length)) {
      ids = members(
        Array.isArray(entry.proofIds) ? entry.proofIds.map((id) => lookupProof(space, id)?.id) : [],
        observed,
        '请使用本版本已看到的证据编号，不能重复。',
      )
    }
    const proofs = observed.filter((p) => ids.includes(p.id))
    const stopReason = entry.stopReason === undefined ? undefined : text(entry.stopReason)
    const linked = new Set<AcceptanceProof>()
    if (c.kind === 'behavior') {
      for (const p of proofs) {
        const result = parents.get(p)
        if (!result || !p.conditionIds.includes(c.id)) continue
        if (!observed.includes(result)) throw new CheckIssue('请先查看对应的实测结果。')
        linked.add(result)
        if (!ids.includes(result.id)) ids.push(result.id)
      }
    }
    const relevant = [...proofs, ...linked]
    for (const p of proofs) {
      if (p.conditionIds.includes(c.id) || linked.has(p)) continue
      if (c.kind === 'behavior' && status === 'unverified' && priorContext(p)) continue
      throw new CheckIssue('引用了未关联此条件的证据，请查 acceptance_state 中的 conditionIds。')
    }
    if (issues.some(({ proof }) => !observed.includes(proof)))
      throw new CheckIssue('刚收到待核对的实测，请先查看结果再提交该项意见。')
    if (status === 'not_applicable' && (!inapplicable(c, proofs) || issues.length))
      throw new CheckIssue('请根据用户限定的适用范围，用锁定版本的 inspect_component 清单核实确无适用对象。')
    const empty = missingDeliverables.get(c.id)
    if (empty && status !== 'passed' && (status !== 'failed' || !proofs.includes(empty))) return absence(c, empty)
    if (status === 'passed') {
      if (issues.some(({ reason }) => reason === 'fail' || reason === 'unassigned'))
        throw new CheckIssue('有未通过的实测，请核对反例并定位具体失败项。')
      if (issues.length) throw new CheckIssue('检查存在冲突或尚未核实，请先复核，无法确认时用 unverified。')
      if (replacement.has(c.id)) throw new CheckIssue('判据已撤回，请核对此项是否还有有效独立证据。')
      if (proofs.some((p) => p.status === 'error')) throw new CheckIssue('执行出错的检查不能作为通过依据。')
      if (!relevant.some((p) => supports(c, p, 'passed'))) {
        if (c.kind === 'artifact' && c.artifactScope === 'internal')
          throw new CheckIssue('无法审计底座内部或临时代码，当前证据不能证明其实现方式。请报 unverified。')
        if (c.kind === 'artifact' && (c.artifactScope === 'new' || c.artifactScope === 'implementation' || c.artifactScope === 'delivered'))
          throw new CheckIssue('请核对适用范围内的交付文件内容。组件清单和答卷不能证明实现细节，无法读取时请报 unverified。')
        if (c.verification === 'stability') throw new CheckIssue('需要本版本在同一独立输入上的首答和有效复答。')
        if (c.sameInputAs?.length)
          throw new CheckIssue('需要在同一次独立作答中同时验证本项与 ' + c.sameInputAs.join('、') + '。')
        if (c.kind === 'behavior') throw new CheckIssue('需要本版本独立任务的实测或对该答卷的有效检查。')
        if (c.kind === 'research') throw new CheckIssue('请引用主 Agent 的真实查阅记录。')
        throw new CheckIssue('缺少与本项关联的有效证据。请查看验收记录或报告未核实。')
      }
    }
    if (status === 'failed' && !relevant.some((p) => supports(c, p, 'failed')))
      throw new CheckIssue('没有失败证据。整题失败尚未定位或只有复算差异时请选择 unverified。')
    if (
      status === 'unverified' &&
      stopReason &&
      issues.some(
        ({ proof, reason }) => (reason === 'fail' || reason === 'unassigned') && !ids.includes(proof.id),
      )
    )
      throw new CheckIssue('有未通过的实测，请引用对应反例再说明停止原因。')
    const { stopReason: _, ...condition } = c
    return { ...condition, status, reason, proofIds: ids, ...(stopReason && { stopReason }) }
  }
  if (reports.some((r) => !space.conditions.some((c) => r?.id === c.id)))
    errors.push('包含未知的条件编号，请查 acceptance_state。')
  const reopen = (c: AcceptanceCondition, reason: string): AcceptanceCondition => {
    errors.push(c.id + ' ' + reason)
    saved.delete(c.id)
    const { reason: _, proofIds: _ids, stopReason: _stop, ...pending } = c
    const unresolved = replacement.has(c.id) || blockers.get(c.id)?.some((item) => item.reason !== 'fail')
    return { ...pending, status: unresolved ? 'unverified' : 'missing' }
  }
  space.conditions = space.conditions.map((c) => {
    const entries = reports.filter((r) => r?.id === c.id)
    const empty = missingDeliverables.get(c.id)
    if (finish && !entries.length && empty && observed.includes(empty) && (!c.reason || c.status !== 'failed')) {
      return absence(c, empty)
    }
    if (!entries.length && (!c.reason || (!finish && !blockers.has(c.id) && !replacement.has(c.id)))) return c
    try {
      if (entries.length > 1) throw new CheckIssue('同一条件只能提交一次。')
      const checked = validate(c, entries[0] ?? c)
      if (entries.length) saved.add(c.id)
      return checked
    } catch (error) {
      if (!(error instanceof CheckIssue)) throw error
      // A rejected correction must never silently leave an older pass in force.
      const pending = reopen(c, error.message)
      return empty && observed.includes(empty) ? absence(c, empty) : pending
    }
  })
  const pending = space.conditions.filter((c) => !c.reason).map((c) => c.id)
  if (mode === 'complete' && pending.length) errors.push('只需补交 ' + pending.join('、') + ' 的意见。')
  return {
    saved: [...saved], pending,
    ...(confirmedMissing.size && { confirmedMissing: [...confirmedMissing] }),
    ...(errors.length && { error: errors.join(' ') }),
  }
}

// Fulfillment depends on observations of the selected version. The original
// paired plan still governs progress and any claim of comparative improvement.
export function selectedPlanGaps(run: Pick<Run, 'comparisons'>, space: AcceptanceSpace) {
  const plan = space.casePlan
  if (!plan) return
  const selected = space.candidate && plan.items.some(item => item.method === 'paired')
    ? { ...plan, items: plan.items.map(item => ({ ...item, method: 'selected' as const })) }
    : plan
  return planGaps(selected, run.comparisons ?? [], space.candidate, space)
}

export function acceptanceCoverage(run: Run, space: AcceptanceSpace): RequirementCoverage[] {
  const scope = evidenceScope(run, space)
  const changes = space.candidate ? requirementChanges(run.comparisons ?? []) : undefined
  for (const condition of space.conditions) {
    const item = changes?.get(conditionTitle(condition))
    if (item && condition.kind === 'behavior') condition.comparison = item
    else delete condition.comparison
    const contrasts = (run.comparisons ?? []).flatMap((row, i) => {
      const origin = row.review?.origins?.find((o) => o.requirement === conditionTitle(condition))
      return origin ? originContrasts(origin).flatMap(contrast => {
        const status = contrastStatus(row, { ...origin, contrast })
        return status ? [{
          comparison: i + 1, status,
          ...(!contrast.exploratory && contrast.riskId && { riskId: contrast.riskId }),
          ...(contrast.exploratory && { exploratory: true as const }),
        }] : []
      }) : []
    })
    if (contrasts.length) condition.contrasts = contrasts
    else delete condition.contrasts
  }
  const gaps = selectedPlanGaps(run, space)
  const groups = Map.groupBy(space.conditions, (c) =>
    c.requirementVersion ?? JSON.stringify([c.source ?? 'goal', c.requirement]),
  )
  return [...groups.values()].map((conditions) => {
    const { requirement, source, requirementId, requirementVersion, authorityQuote } = conditions[0]
    const statuses = conditions.map(condition => {
      if (gaps?.failed.has(condition.id)) return 'failed'
      const status = scope.currentStatus(condition)
      return status === 'passed' && (gaps?.committedConditions.has(condition.id) || gaps?.unstable.has(condition.id))
        ? 'unverified' : status
    })
    const applicable = statuses.filter(status => status !== 'not_applicable')
    const kinds = [...new Set(conditions.map((c) => c.kind ?? 'behavior'))]
    const checks = [
      ...new Set(
        space.proofs.flatMap((p) =>
          p.comparison && conditions.some((c) => c.proofIds?.includes(p.id) || p.conditionIds.includes(c.id))
            ? [p.comparison]
            : [],
        ),
      ),
    ]
    return {
      requirement,
      source: source ?? 'goal',
      ...(requirementId && { requirementId }),
      ...(requirementVersion && { requirementVersion }),
      ...(authorityQuote && { authorityQuote }),
      ...(kinds.length === 1 && kinds[0] === 'behavior' ? {} : { kinds }),
      checks,
      independent: [
        ...new Set(
          space.proofs.flatMap((p) =>
            p.comparison && conditions.some((c) => scope.independentFor(c, p)) ? [p.comparison] : [],
          ),
        ),
      ],
      status: !applicable.length
        ? 'not_applicable'
        : applicable.includes('failed')
          ? 'failed'
          : applicable.every((status) => status === 'passed')
            ? 'passed'
            : applicable.every((status) => status === 'missing')
              ? 'missing'
              : 'unverified',
    }
  })
}

// A completed session can still contain missing or inconclusive checks.
// The report is derived from the same opinions used for the recommendation.
export function assessmentSummary(conditions: AcceptanceCondition[]) {
  const labels = {
    passed: '通过',
    failed: '未通过',
    missing: '未测',
    unverified: '未核实',
    error: '检查出错',
    clarify: '待澄清',
    not_applicable: '不适用',
  }
  const counts = Map.groupBy(conditions, (c) => c.status)
  const parts = Array.from(counts, ([status, items]) => labels[status] + ' ' + items.length + ' 项')
  return '共 ' + conditions.length + ' 项验收条件，' + parts.join('，') + '。'
}
