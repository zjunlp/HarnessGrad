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
export function recordResults(run: Run, space: AcceptanceSpace) {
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

function measurements(space: AcceptanceSpace) {
  const results = new Map<number, AcceptanceProof>()
  for (const p of space.proofs) if (p.kind === 'comparison' && p.comparison) results.set(p.comparison, p)
  return results
}

function measured(space: AcceptanceSpace, row: Comparison | undefined, status: 'pass' | 'fail') {
  if (!row || row.error || (row.kind === 'validation' && !row.review)) return false
  const verdict = space.candidate ? row.candidateVerdict : row.originalVerdict
  return verdict?.status === status && (!row.review || ['accept', 'overlap'].includes(row.review.status))
}

// A reviewer can locate an error in a condition added after grading. Keep
// the answer inspection separate from the original review's coverage.
function inspectedAnswers(space: AcceptanceSpace, rows: Comparison[], results: Map<number, AcceptanceProof>) {
  const answers = new Map<AcceptanceProof, AcceptanceProof>()
  for (const p of space.proofs) {
    if (p.kind !== 'inspect_execution' || p.status !== 'uncertain' || !p.comparison) continue
    const result = results.get(p.comparison)
    if (
      result &&
      (result.status === 'pass' || result.status === 'fail') &&
      measured(space, rows[p.comparison - 1], result.status)
    )
      answers.set(p, result)
  }
  return answers
}

// Looking at a measured answer later can explain why the reviewer stopped.
// It cannot expand the original review or its independent coverage.
function priorContext(
  space: AcceptanceSpace,
  p: AcceptanceProof,
  row?: Comparison,
  condition?: AcceptanceCondition,
  inspected = false,
) {
  if (!row || p.kind !== 'comparison' || p.status !== 'pass' || !measured(space, row, 'pass')) return false
  if (inspected) return true
  if (!p.conditionIds.length) return row.kind === 'development' || row.kind === 'regression'
  return !!condition && p.conditionIds.includes(condition.id)
}

export function proofIndex(run: Run, space: AcceptanceSpace) {
  const rows = run.comparisons ?? []
  const independent = independentCases(rows)
  const answers = inspectedAnswers(space, rows, measurements(space))
  return space.proofs.map(({ detail: _, at: _at, ...p }, i) => {
    const c = p.comparison ? rows[p.comparison - 1] : undefined
    return {
      ...p,
      id: shortRef(space, i),
      usableFor: space.conditions
        .filter((target) => applicable(target, space.proofs[i], rows, independent, answers))
        .map((t) => t.id),
      ...(c && {
        independent: independent.has(c),
        ...(p.kind === 'comparison' && {
          ...(priorContext(space, space.proofs[i], c) && { priorContext: true }),
          independentFor: space.conditions
            .filter(
              (target) => p.conditionIds.includes(target.id) && independentlyCovered(c, target, independent),
            )
            .map((target) => target.id),
        }),
        original: c.originalVerdict?.status,
        candidate: c.candidateVerdict?.status,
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

function independentlyCovered(row: Comparison, c: AcceptanceCondition, fresh: Set<Comparison>) {
  if (c.kind !== 'behavior' || !fresh.has(row)) return false
  const scope = row.review?.independentCoverage ?? row.review?.covers
  return !!scope?.includes(conditionTitle(c))
}

// Only the evaluator judges the meaning of an observation. The host checks
// provenance and refuses to turn failure, unavailable data or an author trial
// into proof that a new task passed.
function applicable(
  c: AcceptanceCondition,
  p: AcceptanceProof,
  rows: Comparison[],
  fresh: Set<Comparison>,
  inspected: Map<AcceptanceProof, AcceptanceProof>,
) {
  const row = p.comparison ? rows[p.comparison - 1] : undefined
  if (p.status === 'error') return false
  if (p.kind === 'comparison') {
    if (!row || c.kind !== 'behavior' || !['pass', 'fail'].includes(p.status)) return false
    // A replay can still refute a requirement. Only fresh checks can prove it.
    if (!p.conditionIds.includes(c.id)) return false
    if (p.status === 'fail')
      return !row.error && (row.review?.status === 'accept' || row.review?.status === 'overlap')
    return independentlyCovered(row, c, fresh)
  }
  if (!p.conditionIds.includes(c.id)) return false
  if (c.kind === 'behavior') return inspected.get(p)?.status === 'fail'
  if (c.kind === 'source') return p.kind === 'inspect_citation' || p.kind === 'check_evidence'
  if (c.kind === 'artifact')
    return p.kind === 'inspect_component' || p.kind === 'probe_script' || p.kind === 'verify_python'
  if (c.kind === 'research') return p.kind === 'inspect_research'
  if (c.kind === 'execution') return p.kind === 'inspect_execution' && !!row
  return false
}

const requiredEvidence = {
  behavior: 'run_case 的独立任务，需经验题确认覆盖此项',
  source: 'inspect_citation 或 check_evidence 的原文记录',
  research: 'inspect_research 的定制 Agent 查阅记录',
  execution: 'inspect_execution 的答题记录',
  artifact: 'inspect_component、probe_script 或 verify_python 的组件证据',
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
  const finish = mode !== 'record'
  if (!space.conditions.length) throw new CheckIssue('请先登记验收条件。')
  if (!Array.isArray(reports) || (!finish && !reports.length))
    throw new CheckIssue('请用 results 提交要更新的条件。')
  const rows = run.comparisons ?? []
  const fresh = independentCases(rows)
  const errors: string[] = []
  // The model cannot have read observations requested in the same reply.
  const observed = space.proofs.slice(0, seen)
  const comparisons = measurements(space)
  const answers = inspectedAnswers(space, rows, comparisons)
  const applies = (c: AcceptanceCondition, p: AcceptanceProof) => applicable(c, p, rows, fresh, answers)
  // A failed measurement challenges every linked pass until its cause is
  // identified. Even a single reviewed condition may explain only part of a task.
  const failures = new Map<AcceptanceProof, Set<string>>()
  for (const proof of space.proofs) {
    const result = answers.get(proof) ?? proof
    if (result.status !== 'fail') continue
    const subjects = failures.get(result) ?? new Set<string>()
    for (const c of space.conditions)
      if ((proof === result || c.kind === 'behavior') && applies(c, proof)) subjects.add(c.id)
    failures.set(result, subjects)
  }
  const saved = new Set<string>()
  const validate = (c: AcceptanceCondition, entry: Record<string, unknown>): AcceptanceCondition => {
    if (
      typeof entry.status !== 'string' ||
      !['passed', 'failed', 'missing', 'unverified', 'clarify', 'error', 'no_new_case'].includes(entry.status)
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
    // Bind a cited answer to its actual measurement, including failures.
    // Keep the link on this opinion, never on the original comparison.
    const inspected = new Set<AcceptanceProof>()
    if (c.kind === 'behavior') {
      for (const p of proofs) {
        const result = answers.get(p)
        if (!result || !p.conditionIds.includes(c.id) || !observed.includes(result)) continue
        inspected.add(result)
        if (!ids.includes(result.id)) ids.push(result.id)
      }
      for (const result of inspected) if (!proofs.includes(result)) proofs.push(result)
    }
    const relevant = proofs.filter((p) => applies(c, p))
    const limited = entry.status === 'no_new_case'
    if (limited) {
      const known = proofs.every((p) => {
        if (!p.comparison) return false
        if (p.kind === 'comparison')
          return priorContext(space, p, rows[p.comparison - 1], c, inspected.has(p))
        const result = comparisons.get(p.comparison)
        if (!result || !proofs.includes(result) || !p.conditionIds.includes(c.id)) return false
        return (
          (p.kind === 'inspect_execution' && p.status === 'uncertain') ||
          (p.kind === 'verify_python' && p.status === 'pass')
        )
      })
      if (c.kind !== 'behavior' || !proofs.length || !known)
        throw new CheckIssue(
          'no_new_case 只用于行为条件，请引用已通过的公开试用或本项复测。缺少关联时用 inspect_execution 传入 comparison 和 conditionIds，引用返回的证据编号。未测请用 missing。',
        )
      if (
        space.proofs.some(
          (p) =>
            applies(c, p) ||
            (p.conditionIds.includes(c.id) &&
              p.comparison &&
              (p.status === 'fail' || comparisons.get(p.comparison)?.status === 'fail')),
        )
      )
        throw new CheckIssue('本项已有独立实测或失败反例，请核对结果后提交意见。')
    } else if (proofs.some((p) => !p.conditionIds.includes(c.id) && !inspected.has(p)))
      throw new CheckIssue('引用了未关联此条件的证据，请查 acceptance_state 中的 conditionIds。')
    const status: AcceptanceCondition['status'] = limited
      ? 'unverified'
      : (entry.status as AcceptanceCondition['status'])
    for (const [result, subjects] of failures)
      if (subjects.has(c.id) && !observed.includes(result))
        throw new CheckIssue('刚收到未通过的实测，请先查看结果再提交该项意见。')
    if (status === 'passed' && proofs.some((p) => p.status === 'fail'))
      throw new CheckIssue('有未通过的实测，请核对该项，不能直接通过。')
    if (status === 'passed' && (!relevant.length || proofs.some((p) => p.status === 'error')))
      throw new CheckIssue(
        '需要' + requiredEvidence[c.kind ?? 'behavior'] + '。请核对 conditionIds，缺证时可选 unverified。',
      )
    if (status === 'failed' && !relevant.some((p) => p.status === 'fail' || p.status === 'uncertain'))
      throw new CheckIssue('没有失败证据。若依据不足，请选择 unverified。')
    const { noNewCase: _, ...condition } = c
    return {
      ...condition,
      status,
      reason,
      proofIds: ids,
      ...(limited && status === 'unverified' && { noNewCase: true }),
    }
  }
  if (reports.some((r) => !space.conditions.some((c) => r?.id === c.id)))
    errors.push('包含未知的条件编号，请查 acceptance_state。')
  const reopen = (c: AcceptanceCondition, reason: string): AcceptanceCondition => {
    errors.push(c.id + ' ' + reason)
    saved.delete(c.id)
    const { reason: _, proofIds: _ids, noNewCase: _limited, ...pending } = c
    return { ...pending, status: 'missing' }
  }
  space.conditions = space.conditions.map((c) => {
    const entries = reports.filter((r) => r?.id === c.id)
    if (!entries.length && (!finish || !c.reason)) return c
    try {
      if (entries.length > 1) throw new CheckIssue('同一条件只能提交一次。')
      const checked = validate(c, entries[0] ?? (c.noNewCase ? { ...c, status: 'no_new_case' } : c))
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
      c.status === 'passed' && subjects.has(c.id)
        ? reopen(c, '有未通过的实测，请核对具体失败项。尚未定位时请用 unverified。')
        : c,
    )
  }
  const pending = space.conditions.filter((c) => !c.reason).map((c) => c.id)
  if (mode === 'complete' && pending.length) errors.push('只需补交 ' + pending.join('、') + ' 的意见。')
  return { saved: [...saved], pending, ...(errors.length && { error: errors.join(' ') }) }
}

export function acceptanceCoverage(run: Run, space: AcceptanceSpace): RequirementCoverage[] {
  const rows = run.comparisons ?? []
  const fresh = independentCases(rows)
  const comparisons = measurements(space)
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
      independent: checks.filter((i) =>
        conditions.some(
          (c) =>
            comparisons.get(i)?.conditionIds.includes(c.id) && independentlyCovered(rows[i - 1], c, fresh),
        ),
      ),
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
