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
    const restored = structuredClone(previous)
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
        (row.source === 'user' || task?.conditionIds.includes(c.id)) &&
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

export function proofIndex(run: Run, space: AcceptanceSpace) {
  const rows = run.comparisons ?? []
  const independent = independentCases(rows)
  return space.proofs.map(({ detail: _, ...p }) => {
    const c = p.comparison ? rows[p.comparison - 1] : undefined
    return {
      ...p,
      ...(c && {
        independent: independent.has(c),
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
const kinds = ['behavior', 'source', 'artifact', 'execution']
export function addConditions(run: Run, space: AcceptanceSpace, inputs: unknown) {
  if (!Array.isArray(inputs) || !inputs.length) throw new CheckIssue('请列出要验证的条件。')
  const next = [...space.conditions]
  const result = inputs.map((item) => {
    const requirement = text(item?.requirement)
    const description = text(item.description)
    const method = text(item.method)
    if (!run.goal.includes(requirement))
      throw new CheckIssue('requirement 必须逐字引用用户目标。参考资料放在 method 中作为依据。')
    if (!kinds.includes(item.kind)) throw new CheckIssue('请选择行为、来源、交付文件或执行记录。')
    const found = next.find((c) => c.requirement === requirement && c.description === description)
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
  return result
}

// Only the evaluator judges the meaning of an observation. The host checks
// provenance and refuses to turn failure, unavailable data or an author trial
// into proof that a new task passed.
function applicable(c: AcceptanceCondition, p: AcceptanceProof, rows: Comparison[], fresh: Set<Comparison>) {
  const row = p.comparison ? rows[p.comparison - 1] : undefined
  if (p.status === 'error') return false
  if (p.kind === 'comparison') {
    if (!row || c.kind !== 'behavior' || !['pass', 'fail'].includes(p.status)) return false
    return p.conditionIds.includes(c.id) && fresh.has(row)
  }
  if (!p.conditionIds.includes(c.id)) return false
  if (c.kind === 'source') return p.kind === 'inspect_citation' || p.kind === 'check_evidence'
  if (c.kind === 'artifact')
    return p.kind === 'inspect_component' || p.kind === 'probe_script' || p.kind === 'verify_python'
  if (c.kind === 'execution') return p.kind === 'inspect_execution' && !!row
  return false
}

export function finalize(run: Run, space: AcceptanceSpace, reports: unknown) {
  if (!space.conditions.length || !Array.isArray(reports) || reports.length !== space.conditions.length)
    throw new CheckIssue('需要逐项报告每个条件。没有证据的项请说明缺口。')
  const rows = run.comparisons ?? []
  const fresh = independentCases(rows)
  const conditions = space.conditions.map((c): AcceptanceCondition => {
    const entry = reports.find((r) => r?.id === c.id)
    if (!entry || !['passed', 'failed', 'missing', 'unverified', 'clarify', 'error'].includes(entry.status))
      throw new CheckIssue('请报告条件 ' + c.id + ' 的状态。')
    const reason = text(entry.reason)
    const ids =
      entry.proofIds == null || (Array.isArray(entry.proofIds) && !entry.proofIds.length)
        ? []
        : members(entry.proofIds, space.proofs, '请使用本版本已有的证据编号。')
    const proofs = space.proofs.filter((p) => ids.includes(p.id))
    const relevant = proofs.filter((p) => applicable(c, p, rows, fresh))
    // A failed batch is a counterexample to the version, not every property
    // that the input exercised. Preserve separate evidence for other conditions.
    const failures = space.proofs.filter(
      (p) =>
        p.conditionIds.length === 1 &&
        p.conditionIds[0] === c.id &&
        p.status === 'fail' &&
        applicable(c, p, rows, fresh),
    )
    let status = entry.status as AcceptanceCondition['status']
    if (failures.length) {
      if (status === 'passed') throw new CheckIssue(c.id + ' 有未通过的实测，请核对该项，不能直接通过。')
      if (failures.some((p) => p.kind === 'comparison')) status = 'failed'
      for (const f of failures) if (!ids.includes(f.id)) ids.push(f.id)
    }
    if (
      status === 'passed' &&
      (!relevant.length || proofs.some((p) => p.status === 'fail' || p.status === 'error'))
    )
      throw new CheckIssue(
        c.id +
          ' 缺少相应的有效证据。行为须有验题确认覆盖的新任务，其他要求须有对应文件、来源或执行记录。可继续核对或说明缺口。',
      )
    if (
      status === 'failed' &&
      !failures.length &&
      !relevant.some((p) => p.status === 'fail' || p.status === 'uncertain')
    )
      throw new CheckIssue(c.id + ' 没有失败证据。若依据不足，请选择 unverified。')
    return { ...c, status, reason, proofIds: ids }
  })
  space.conditions = conditions
}

export function acceptanceCoverage(run: Run, space: AcceptanceSpace): RequirementCoverage[] {
  const rows = run.comparisons ?? []
  const fresh = independentCases(rows)
  return [...new Set(space.conditions.map((c) => c.requirement))].map((requirement) => {
    const conditions = space.conditions.filter((c) => c.requirement === requirement)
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
      checks,
      independent: checks.filter((i) => fresh.has(rows[i - 1])),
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
