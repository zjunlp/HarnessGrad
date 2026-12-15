import type { Check, Comparison, FileTask } from '../contract.ts'
import { csv } from './file-content.ts'
import { caseKey } from './records.ts'

export function binary(task?: FileTask) {
  return !!task?.encodings && Object.keys(task.encodings).length > 0
}

// Compare the *relationship* between inputs and outputs. If the only observable
// difference is a one-to-one substitution copied from the input, the new file
// does not by itself demonstrate another decision. No field names are assumed.
function* tokens(path: string, body: string) {
  if (path.toLowerCase().endsWith('.csv')) {
    for (const row of csv(body)) {
      for (const value of row) yield value
      yield null
    }
  } else {
    for (const part of body.matchAll(/[\p{L}\p{N}\p{M}_]+|[^\p{L}\p{N}\p{M}_]+/gu)) yield part[0]
  }
}

export function relabeled(previous: Check, current: Check): boolean {
  const left = previous.fileTask
  const right = current.fileTask
  if (!left || !right || binary(left) || binary(right)) return false
  const substitutions = new Map<string, string>()
  const reverse = new Set<string>()
  for (const side of ['inputs', 'outputs'] as const) {
    const names = Object.keys(left[side])
    if (names.length !== Object.keys(right[side]).length) return false
    for (const name of names) {
      if (!Object.hasOwn(right[side], name)) return false
      const before = left[side][name]
      const after = right[side][name]
      if (before === after) continue
      try {
        const other = tokens(name, after)
        for (const a of tokens(name, before)) {
          const b = other.next().value
          if (a === b) continue
          if (a == null || b == null || !a.trim() || !b.trim()) return false
          if (substitutions.has(a)) {
            if (substitutions.get(a) !== b) return false
          } else {
            if (side === 'outputs' || reverse.has(b)) return false
            substitutions.set(a, b)
            reverse.add(b)
          }
        }
        if (!other.next().done) return false
      } catch {
        // Malformed inputs may themselves be the subject of a repair.
        return false
      }
    }
  }
  return substitutions.size > 0
}

// Also enforce this when reading old snapshots whose file reviews only checked
// paths. Public checks may occur after the validation rows in the final list.
export function independentCases(cases: Comparison[]) {
  const prior = cases
    .filter((c) => c.kind !== 'validation' || c.source === 'history' || c.review?.status === 'overlap')
    .map((c) => c.check)
  const keys = new Set(prior.map((c) => caseKey(c.prompt, c.fileTask)))
  const fresh = new Set<Comparison>()
  for (const c of cases) {
    if (c.kind !== 'validation' || c.source === 'history' || c.review?.status !== 'accept') continue
    const key = caseKey(c.check.prompt, c.check.fileTask)
    if (
      (c.review.independentCoverage ?? c.review.covers)?.length !== 0 &&
      !binary(c.check.fileTask) &&
      !keys.has(key) &&
      !prior.some((p) => relabeled(p, c.check))
    )
      fresh.add(c)
    keys.add(key)
    prior.push(c.check)
  }
  return fresh
}
