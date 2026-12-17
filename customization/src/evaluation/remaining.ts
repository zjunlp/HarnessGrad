import type { Comparison } from '../../contract.ts'
import type { Control } from './types.ts'

// Never feed a retired assertion to another grader. A scoped plan can
// project its surviving rules; a free-form reference cannot be split safely.
export function remainingComparison(row: Comparison): Comparison | undefined {
  const { reassessment, check, review } = row
  if (!reassessment || reassessment.outcome === 'confirmed') return row
  const plan = check.scoring
  if (!plan || reassessment.outcome !== 'invalid' || !reassessment.affected?.length) return
  const affected = new Set(reassessment.affected)
  const criteria = plan.criteria.filter((c) => !affected.has(c.requirement))
  if (!criteria.length || criteria.length === plan.criteria.length) return
  const removed = new Set(
    plan.criteria
      .filter((c) => affected.has(c.requirement))
      .map((c) => c.script)
      .filter(Boolean),
  )
  // A single program can encode one assertion in another. Reauthor shared programs.
  if (criteria.some((c) => c.script && removed.has(c.script))) return
  const active = new Set(criteria.map((c) => c.id))
  const tests = (items: Control[]) =>
    items.flatMap((test) => {
      const expected = Object.fromEntries(Object.entries(test.expected).filter(([id]) => active.has(id)))
      const values = Object.fromEntries(Object.entries(test.values ?? {}).filter(([id]) => active.has(id)))
      return Object.keys(expected).length ? [{ ...test, expected, values }] : []
    })
  const keep = (r: string) => !affected.has(r)
  return {
    source: row.source,
    kind: row.kind,
    original: row.original,
    ...(row.executionIds?.original && {executionIds:{original:row.executionIds.original}}),
    check: {
      ...check,
      expected: criteria.map((c) => c.requirement).join('\n'),
      originalRequirements:
        check.originalRequirements &&
        Object.fromEntries(Object.entries(check.originalRequirements).filter(([id]) => active.has(id))),
      requirements: check.requirements?.filter(keep),
      scoring: {
        criteria,
        scripts: Object.fromEntries(Object.entries(plan.scripts ?? {}).filter(([id]) => !removed.has(id))),
        tests: tests(plan.tests ?? []),
      },
    },
    review: review && {
      ...review,
      covers: review.covers?.filter(keep),
      independentCoverage: review.independentCoverage?.filter(keep),
      novelCoverage: review.novelCoverage?.filter(keep),
      controls: tests(review.controls ?? []),
    },
  }
}
