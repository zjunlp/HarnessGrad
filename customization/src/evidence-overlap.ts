import { isDeepStrictEqual } from 'node:util'
import type { Comparison, FileTask, Run } from '../contract.ts'
import { effectiveStatus, invalidFor } from './assessment-score.ts'
import { controlEvidence } from './evaluation-contract.ts'
import type { ContrastStatus, RequirementOrigin } from './acceptance-contract.ts'
import { caseKey } from './records.ts'

export { findingStatus, invalidFor } from './assessment-score.ts'

// Identical prompts do not establish that two versions faced the same
// grading contract. Older pairs have the check but no recorded version.
export function sameCheck(a: Comparison, b: Comparison) {
  return a.grading?.version === b.grading?.version && isDeepStrictEqual(a.check, b.check)
}

export function binary(task?: FileTask) {
  return !!task?.encodings && Object.keys(task.encodings).length > 0
}

// The reviewer supplies a falsifiable hypothesis and a derivation. Only
// service-observed grading controls can establish that the method rejected it.
export function contrastStatus(row: Comparison, origin: RequirementOrigin): ContrastStatus | undefined {
  if (!origin.contrast) return
  const { criterion, positive, negative } = origin.contrast
  if (positive === negative) return 'indistinguishable'
  const controls = row.review?.controls ?? []
  const good = controls[positive - 1]
  const bad = controls[negative - 1]
  const method = row.grading?.methods.find((m) => m.id === criterion)
  if (!good || !bad || !method) return 'unverified'
  if (criterion.startsWith('@file:')) {
    if (method.path !== criterion.slice(6)) return 'unverified'
  } else if (criterion !== '@delivery' && method.requirement !== origin.requirement &&
      (criterion !== 'Q1' || row.check.scoring || row.review?.covers?.length !== 1)) return 'unverified'
  if (method.path) {
    if (good.artifacts?.[method.path] === bad.artifacts?.[method.path]) return 'indistinguishable'
    // Changing two files cannot isolate one file's ordering requirement.
    const paths = new Set([...Object.keys(good.artifacts ?? {}), ...Object.keys(bad.artifacts ?? {})])
    for (const name of paths) {
      if (name !== method.path && good.artifacts?.[name] !== bad.artifacts?.[name]) return 'joint'
    }
  } else if (method.kind !== 'python' && method.kind !== 'files' && good.output === bad.output) {
    return 'indistinguishable'
  }
  const observed = controlEvidence(row.grading, criterion)
  const seen = (ids: number[], index: number) =>
    ids.includes(index + (row.check.scoring?.tests?.length ?? 0))
  if (!seen(observed.positive, positive)) return 'unverified'
  if (seen(observed.joint, negative)) return 'joint'
  return seen(observed.negative, negative) ? 'verified' : 'unverified'
}

// Older reviews identify covered requirements only. An explicit empty
// subset, unlike an omitted field, grants no independent credit.
export function independentRequirements(row: Comparison) {
  if (row.usedInReview?.length) return []
  const { covers, independentCoverage, origins } = row.review ?? {}
  if (!covers) return independentCoverage || invalidFor(row) ? [] : undefined
  const graded = [row.originalVerdict, row.candidateVerdict]
  const omitted = graded.some((v) => v?.findings?.some((f) => f.outcome === 'not_applicable'))
  return covers.filter((r) => {
    if (origins && !origins.some((o) => o.requirement === r && o.method === 'original' && o.records.length &&
        (!o.contrast || contrastStatus(row, o) === 'verified')))
      return false
    if ((independentCoverage && !independentCoverage.includes(r)) || invalidFor(row, r)) return false
    return (
      !omitted ||
      effectiveStatus(row, 'original', r) !== undefined ||
      effectiveStatus(row, 'candidate', r) !== undefined
    )
  })
}

// Even a one-bit rejection can change the next selection. Returning to an
// earlier candidate restores its measurements, never the independence of a
// second selection. Leave the immutable round, its claims and proofs intact.
export function markFeedbackInputs(run: Run) {
  if (!run.rounds?.length || !run.comparisons?.length) return
  const decisions = new Map<string, Set<number>>()
  for (const [i, round] of run.rounds.entries()) {
    for (const item of round.comparisons) {
      if (item.kind !== 'validation') continue
      const key = caseKey(item.check.prompt, item.check.fileTask)
      const uses = decisions.get(key) ?? new Set()
      decisions.set(key, uses.add(i + 1))
    }
  }
  run.comparisons = run.comparisons.map((row) => {
    if (row.kind !== 'validation') return row
    const uses = decisions.get(caseKey(row.check.prompt, row.check.fileTask))
    if (!uses || isDeepStrictEqual([...uses], row.usedInReview)) return row
    return { ...row, usedInReview: [...uses] }
  })
}

// Review catches disguised replays. Block identical inputs regardless of
// public/history row order. Which conditions the task proves is separate.
export function independentCases(cases: Comparison[]) {
  const keys = new Set(
    cases
      .filter((c) => c.kind !== 'validation' || c.source === 'history' || c.review?.status === 'overlap' ||
        c.usedInReview?.length)
      .map(({ check }) => caseKey(check.prompt, check.fileTask)),
  )
  const fresh = new Set<Comparison>()
  for (const c of cases) {
    if (c.kind !== 'validation' || c.source === 'history' || c.review?.status !== 'accept') continue
    const key = caseKey(c.check.prompt, c.check.fileTask)
    if (!invalidFor(c) && !binary(c.check.fileTask) && !keys.has(key)) fresh.add(c)
    keys.add(key)
  }
  return fresh
}

// An unrelated, ordinary pass cannot close a previously identified gap.
// A stronger independent sample targeting the same hypothesis can.
export function contrastGaps(rows: Comparison[], side: 'candidate' | 'original') {
  const open = new Map<string, string>()
  const verified = new Set<string>()
  for (const row of independentCases(rows)) {
    const eligible = independentRequirements(row)
    for (const origin of row.review?.origins ?? []) {
      const title = origin.requirement
      if (!origin.contrast || !row.review?.covers?.includes(title) || invalidFor(row, title)) continue
      const key = JSON.stringify([title, origin.contrast.hypothesis])
      open.set(key, title)
      if (eligible?.includes(title) && effectiveStatus(row, side, title) === 'pass')
        verified.add(key)
    }
  }
  for (const key of verified) open.delete(key)
  return new Set(open.values())
}

// A withdrawn condition needs a new measurement on the same side. An
// earlier pass (even one on another input) cannot repair a later withdrawal.
export function needsReplacement(
  comparisons: Comparison[],
  requirement: string,
  side: 'candidate' | 'original',
): boolean {
  const validation = comparisons.filter((row) => row.kind === 'validation')
  let after = 0
  for (const [i, row] of validation.entries()) {
    if (invalidFor(row, requirement)) after = Math.max(after, i + 1, row.reassessment?.priorMeasurements ?? 0)
  }
  if (!after) return false
  const independent = independentCases(comparisons)
  return !validation
    .slice(after)
    .some(
      (row) =>
        independent.has(row) &&
        independentRequirements(row)?.includes(requirement) &&
        effectiveStatus(row, side, requirement) === 'pass',
    )
}
