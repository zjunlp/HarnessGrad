import type { Run, Comparison } from '../contract.ts'
import {
  conditionTitle,
  type AcceptanceSpace,
  type AcceptanceProof,
  type AcceptanceCondition,
} from './acceptance-contract.ts'
import type { RequirementCoverage } from './evaluation-contract.ts'
import { independentCases } from './evidence-overlap.ts'
import { caseKey } from './records.ts'
import { CheckIssue } from './trials.ts'

export function workspace(run: Run, prepare: boolean): AcceptanceSpace {
  const candidate = prepare ? 0 : (run.selectedAttempt ?? 0)
  const previous = run.rounds?.find((r) => r.candidate === candidate)?.acceptance
  if (!prepare && previous && run.acceptance?.status !== 'completed') {
    // Newly added public examples can shift private comparison numbers.
    const before = run.rounds!.find((r) => r.acceptance === previous)!.comparisons
    const key = (c: Comparison) => caseKey(c.check.prompt, c.check.fileTask)
    const rows = new Map(run.comparisons?.map((c, i) => [key(c), i + 1]))
    const remap = (index: number) => rows.get(key(before[index - 1]))
    // Keep the locked assessment, including its original proof IDs. Private
    // files, methods and notes can have grown while the author reconsidered.
    const prep = run.acceptance
    const resources = prep?.resources
    const carry =
      prep?.id === previous.id &&
      (prep.status === 'preparing' || prep.status === 'prepared') &&
      (!resources ||
        (resources.spaceId === previous.id &&
          resources.runId === run.id &&
          resources.projectId === (run.projectId ?? run.id)))
    const restored = structuredClone({
      ...previous,
      ...(carry && { notes: prep.notes, resources: resources ?? previous.resources }),
    })
    for (const item of [...restored.proofs, ...restored.cases])
      if (item.comparison) item.comparison = remap(item.comparison)
    return (run.acceptance = restored)
  }
  if (!run.acceptance) {
    const last = run.rounds?.at(-1)?.acceptance
    // Methods, sources and the scope of the user's request survive a revision.
    // Test outcomes and proof references only apply to a particular version.
    run.acceptance = {
      id: last?.id ?? crypto.randomUUID(),
      candidate,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      status: prepare ? 'preparing' : 'running',
      conditions:
        last?.conditions.map(({ id, requirement, description, method, kind }) => ({
          id,
          requirement,
          description,
          method,
          kind,
          status: 'missing',
        })) ?? [],
      notes: [...(last?.notes ?? [])],
      resources: structuredClone(last?.resources),
      proofs: [],
      cases: [],
    }
  }
  const space = run.acceptance
  if (!prepare && ['preparing', 'prepared'].includes(space.status)) {
    space.candidate = candidate
    space.status = 'running'
  }
  if (!prepare && space.candidate !== candidate) throw new Error('验收记录与选定版本不一致。')
  return space
}

// Private replays keep their reviewed scope, but not the prior version's case
// or proof. Public regression examples have no such acceptance scope.
function reviewedReplay(row: Comparison) {
  return row.kind === 'validation' && row.source === 'history' && row.review?.status === 'accept'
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
    if (!verdict || space.proofs.some((p) => p.kind === 'comparison' && p.comparison === index)) continue
    const task = space.cases.find((c) => c.comparison === index)
    const conditions = space.conditions.filter(
      (c) =>
        (row.source === 'user' ||
          (reviewedReplay(row) && c.kind === 'behavior') ||
          task?.conditionIds.includes(c.id)) &&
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
    if (p.kind !== 'comparison' || !p.comparison || (p.status !== 'pass' && p.status !== 'fail')) continue
    if (measured(space, rows[p.comparison - 1], p.status)) results.set(p.comparison, p)
  }
  return results
}

function measured(space: AcceptanceSpace, row: Comparison | undefined, status: 'pass' | 'fail') {
  if (!row || row.error || (row.kind === 'validation' && !row.review)) return false
  const verdict = space.candidate ? row.candidateVerdict : row.originalVerdict
  return verdict?.status === status && (!row.review || ['accept', 'overlap'].includes(row.review.status))
}

// A check of an answer inherits the underlying measurement's provenance.
// Keep both results: a successful task can still fail an additional check.
function evidenceScope(run: Run, space: AcceptanceSpace) {
  const rows = run.comparisons ?? []
  const independent = independentCases(rows)
  const results = measurements(space, rows)
  const parents = new Map<AcceptanceProof, AcceptanceProof>()
  for (const p of space.proofs) {
    if (p.kind === 'comparison' || !p.comparison || p.status === 'error') continue
    const row = rows[p.comparison - 1]
    const result = results.get(p.comparison)
    if (result && (space.candidate ? row?.candidate : row?.original)) parents.set(p, result)
  }

  function priorContext(p: AcceptanceProof) {
    if (p.kind !== 'comparison' || p.status !== 'pass' || !p.comparison || p.conditionIds.length) return false
    const row = rows[p.comparison - 1]
    return results.get(p.comparison) === p && (row.kind === 'development' || row.kind === 'regression')
  }

  function independentFor(c: AcceptanceCondition, p: AcceptanceProof) {
    if (c.kind !== 'behavior' || !p.comparison || !p.conditionIds.includes(c.id)) return false
    const row = rows[p.comparison - 1]
    if (!independent.has(row) || p.status === 'error') return false
    const parent = parents.get(p)
    if (p.kind === 'comparison' ? results.get(p.comparison) !== p : !parent) return false
    // An additional executed check can establish its own scope. Reading
    // an answer alone never extends the coverage of the original review.
    if (parent && (p.status === 'pass' || p.status === 'fail')) return true
    return (parent ?? p).conditionIds.includes(c.id) && !!row.review?.covers?.includes(conditionTitle(c))
  }

  // The evaluator chooses the method. Enforce the facts a claim needs:
  // whose activity was observed, which answer was checked and whether it
  // was held out. Tool names do not decide what an observation can support.
  function applicable(c: AcceptanceCondition, p: AcceptanceProof) {
    if (!c.kind || p.status === 'error' || !p.conditionIds.includes(c.id)) return false
    const row = p.comparison ? rows[p.comparison - 1] : undefined
    if (c.kind === 'research') return !!p.authorActivity
    if (c.kind === 'execution') return !!(space.candidate ? row?.candidate : row?.original) && !row?.error
    if (c.kind !== 'behavior') return !p.comparison || (!!row && !row.error)
    const result = p.kind === 'comparison' && p.comparison ? results.get(p.comparison) : parents.get(p)
    if (!result) return false
    // Replays can reveal a defect, but cannot support an independent pass.
    return result.status === 'fail' || p.status === 'fail' || independentFor(c, p)
  }
  return { independent, independentFor, applicable, priorContext, parents }
}

export function proofIndex(run: Run, space: AcceptanceSpace) {
  const scope = evidenceScope(run, space)
  return space.proofs.map((proof, i) => {
    const { detail: _, at: _at, operationId: _operation, ...p } = proof
    const row = p.comparison ? run.comparisons?.[p.comparison - 1] : undefined
    const linked = space.conditions.filter((c) => p.conditionIds.includes(c.id))
    return {
      ...p,
      id: shortRef(space, i),
      usableFor: linked.filter((c) => scope.applicable(c, proof)).map((c) => c.id),
      ...(row && {
        independent: scope.independent.has(row),
        ...(scope.priorContext(proof) && { priorContext: true }),
        independentFor: linked.filter((c) => scope.independentFor(c, proof)).map((c) => c.id),
        ...(p.kind === 'comparison' && {
          novelFor: scope.independent.has(row)
            ? linked.filter((c) => row.review?.novelCoverage?.includes(conditionTitle(c))).map((c) => c.id)
            : [],
        }),
        original: row.originalVerdict?.status,
        candidate: row.candidateVerdict?.status,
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
export function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new CheckIssue('请补充非空文字。')
  return value.trim()
}
export const conditionKinds = ['behavior', 'source', 'artifact', 'execution', 'research']
export function addConditions(run: Run, space: AcceptanceSpace, inputs: unknown) {
  if (!Array.isArray(inputs) || !inputs.length) throw new CheckIssue('请列出要验证的条件。')
  const next = [...space.conditions]
  const notes = [...space.notes]
  const result = inputs.flatMap((item) => {
    const requirement = text(item?.requirement)
    const description = text(item.description)
    const method = text(item.method)
    if (!run.goal.includes(requirement) || !/[\p{L}\p{N}\p{S}]/u.test(requirement))
      throw new CheckIssue('requirement 必须逐字引用用户目标中的具体要求。参考资料放在 method 中作为依据。')
    if (!conditionKinds.includes(item.kind))
      throw new CheckIssue('请指定要核对的行为、来源、交付文件、答题执行或定制查阅记录。')
    const found = next.find(
      (c) => c.kind === item.kind && c.requirement === requirement && c.description === description,
    )
    if (item.scope === 'diagnostic') {
      if (found) throw new CheckIssue('不能用诊断建议替换已登记的验收条件。')
      const note = '仅供诊断，不作为验收条件。' + description + '。' + method
      if (!notes.includes(note)) notes.push(note)
      return []
    }
    if (item.scope !== undefined && item.scope !== 'required')
      throw new CheckIssue('明确要求用 required，额外诊断建议用 diagnostic。')
    if (found) return found
    const c: AcceptanceCondition = {
      id: 'C' + (next.length + 1),
      requirement,
      description,
      method,
      kind: item.kind,
      status: 'missing',
    }
    next.push(c)
    return c
  })
  space.conditions = next
  space.notes = notes
  return result
}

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
  const { applicable, priorContext, parents } = evidenceScope(run, space)
  const failures = new Map<AcceptanceProof, Set<string>>()
  for (const proof of space.proofs) {
    for (const result of [proof, parents.get(proof)]) {
      if (result?.status !== 'fail') continue
      const subjects = failures.get(result) ?? new Set<string>()
      for (const c of space.conditions)
        if ((proof === result || c.kind === 'behavior') && applicable(c, proof)) subjects.add(c.id)
      if (subjects.size) failures.set(result, subjects)
    }
  }
  const saved = new Set<string>()
  const validate = (c: AcceptanceCondition, entry: Record<string, unknown>): AcceptanceCondition => {
    const status = entry.status
    if (
      status !== 'passed' &&
      status !== 'failed' &&
      status !== 'missing' &&
      status !== 'unverified' &&
      status !== 'clarify' &&
      status !== 'error'
    )
      throw new CheckIssue('请报告该条件的状态。')
    const reason = text(entry.reason)
    const ids =
      entry.proofIds == null || (Array.isArray(entry.proofIds) && !entry.proofIds.length)
        ? []
        : members(
            Array.isArray(entry.proofIds) ? entry.proofIds.map((id) => lookupProof(space, id)?.id) : [],
            observed,
            '请使用本版本已看到的证据编号，不能重复。',
          )
    const proofs = space.proofs.filter((p) => ids.includes(p.id))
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
    const relevant = proofs.filter((p) => applicable(c, p))
    for (const p of proofs) {
      if (p.conditionIds.includes(c.id) || linked.has(p)) continue
      if (c.kind === 'behavior' && status === 'unverified' && priorContext(p)) continue
      throw new CheckIssue('引用了未关联此条件的证据，请查 acceptance_state 中的 conditionIds。')
    }
    for (const [result, subjects] of failures)
      if (subjects.has(c.id) && !observed.includes(result))
        throw new CheckIssue('刚收到未通过的实测，请先查看结果再提交该项意见。')
    if (status === 'passed') {
      if ([...proofs, ...linked].some((p) => p.status === 'fail'))
        throw new CheckIssue('有未通过的实测，请核对该项，不能直接通过。')
      if (proofs.some((p) => p.status === 'error')) throw new CheckIssue('执行出错的检查不能作为通过依据。')
      if (!relevant.length) {
        if (c.kind === 'behavior') throw new CheckIssue('需要本版本独立任务的实测或对该答卷的有效检查。')
        if (c.kind === 'research') throw new CheckIssue('请引用主 Agent 的真实查阅记录。')
        throw new CheckIssue('缺少与本项关联的有效证据。请查看验收记录或报告未核实。')
      }
    }
    if (
      status === 'failed' &&
      !relevant.some(
        (p) =>
          p.status === 'fail' ||
          p.status === 'uncertain' ||
          (c.kind === 'behavior' && parents.get(p)?.status === 'fail'),
      )
    )
      throw new CheckIssue('没有失败证据。若依据不足，请选择 unverified。')
    const { stopReason: _, ...condition } = c
    return { ...condition, status, reason, proofIds: ids, ...(stopReason && { stopReason }) }
  }
  if (reports.some((r) => !space.conditions.some((c) => r?.id === c.id)))
    errors.push('包含未知的条件编号，请查 acceptance_state。')
  const reopen = (c: AcceptanceCondition, reason: string): AcceptanceCondition => {
    errors.push(c.id + ' ' + reason)
    saved.delete(c.id)
    const { reason: _, proofIds: _ids, stopReason: _stop, ...pending } = c
    return { ...pending, status: 'missing' }
  }
  space.conditions = space.conditions.map((c) => {
    const entries = reports.filter((r) => r?.id === c.id)
    if (!entries.length && (!finish || !c.reason)) return c
    try {
      if (entries.length > 1) throw new CheckIssue('同一条件只能提交一次。')
      const checked = validate(c, entries[0] ?? c)
      if (entries.length) saved.add(c.id)
      return checked
    } catch (error) {
      if (!(error instanceof CheckIssue)) throw error
      // A rejected correction must never silently leave an older pass in force.
      return reopen(c, error.message)
    }
  })
  // Check the final opinions together, including corrections and withdrawals.
  // A sibling may still pass on separate evidence after the reviewer locates
  // the error. An unassigned failure always blocks a recommendation.
  for (const [result, subjects] of failures) {
    if (
      space.conditions.some(
        (c) => subjects.has(c.id) && c.status === 'failed' && c.proofIds?.includes(result.id),
      )
    )
      continue
    space.conditions = space.conditions.map((c) =>
      subjects.has(c.id) &&
      (c.status === 'passed' ||
        (c.status === 'unverified' && c.stopReason && !c.proofIds?.includes(result.id)))
        ? reopen(c, '有未通过的实测，请核对反例并定位具体失败项。尚未定位时请用 unverified 并引用该结果。')
        : c,
    )
  }
  const pending = space.conditions.filter((c) => !c.reason).map((c) => c.id)
  if (mode === 'complete' && pending.length) errors.push('只需补交 ' + pending.join('、') + ' 的意见。')
  return { saved: [...saved], pending, ...(errors.length && { error: errors.join(' ') }) }
}

export function acceptanceCoverage(run: Run, space: AcceptanceSpace): RequirementCoverage[] {
  const scope = evidenceScope(run, space)
  return [...new Set(space.conditions.map((c) => c.requirement))].map((requirement) => {
    const conditions = space.conditions.filter((c) => c.requirement === requirement)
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
      source: 'goal',
      ...(kinds.length === 1 && kinds[0] === 'behavior' ? {} : { kinds }),
      checks,
      independent: [
        ...new Set(
          space.proofs.flatMap((p) =>
            p.comparison && conditions.some((c) => scope.independentFor(c, p)) ? [p.comparison] : [],
          ),
        ),
      ],
      status: conditions.some((c) => c.status === 'failed')
        ? 'failed'
        : conditions.every((c) => c.status === 'passed')
          ? 'passed'
          : conditions.every((c) => c.status === 'missing')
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
  }
  const counts = Map.groupBy(conditions, (c) => c.status)
  const parts = Array.from(counts, ([status, items]) => labels[status] + ' ' + items.length + ' 项')
  return '共 ' + conditions.length + ' 项验收条件，' + parts.join('，') + '。'
}
