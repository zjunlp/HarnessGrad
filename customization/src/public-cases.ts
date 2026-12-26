import { randomUUID } from 'node:crypto'
import type { Comparison, Run } from '../contract.ts'
import { comparisonCaseId } from './opinions.ts'

// Only these rows may enter either public conversation.
export function publicCase(row: Comparison) {
  return row.kind === 'development' && !row.error && row.source !== 'history'
}

export function ensureCaseId(row: Comparison, used?: Set<string>): string {
  const existing = comparisonCaseId(row)
  const id = existing && !used?.has(existing) ? existing : randomUUID()
  row.caseId = id
  used?.add(id)
  return id
}

// Assign once, before execution. Selection may remove rows from the roster.
export function issuePublicCase(
  run: Run,
  example: number,
  row?: Comparison,
): NonNullable<Comparison['publicCase']> {
  const ref = {
    id: randomUUID(),
    example,
    revision: run.conversation?.revision ?? 1,
    round: run.rounds?.length ?? 0,
  }
  if (row) {
    row.publicCase = ref
    row.caseId = row.caseId ?? row.publicCase.id
  }
  return ref
}

export function exampleIndex(rows: readonly Comparison[], example: number) {
  const index = rows.findIndex(row => row.publicCase?.example === example)
  if (index < 0 || rows.some((row, i) => i !== index && row.publicCase?.example === example)) return -1
  return index
}

export function currentPublicCase(run: Run, row: Comparison): row is Comparison & { publicCase: NonNullable<Comparison['publicCase']> } {
  const ref = row.publicCase
  return !!ref && typeof ref.id === 'string' && !!ref.id && Number.isSafeInteger(ref.example) && ref.example > 0 &&
    ref.revision === (run.conversation?.revision ?? 1) && Number.isSafeInteger(ref.round) &&
    ref.round >= 0 && ref.round <= (run.rounds?.length ?? 0)
}

export function publicSlots(run: Run, rows = (run.comparisons ?? []).filter(r => r.kind === 'development')) {
  const issued = new Set<number | string>()
  const ambiguous = new Set<number | string>()
  const slots = rows.flatMap(row => {
    if (!currentPublicCase(run, row)) return []
    const { example, id } = row.publicCase
    for (const key of [example, id]) {
      if (issued.has(key)) ambiguous.add(key)
      issued.add(key)
    }
    return [{ row, example }]
  })
  return slots.filter(({ row, example }) => !ambiguous.has(example) && !ambiguous.has(row.publicCase.id))
}
