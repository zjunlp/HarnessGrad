// Component declaration order says nothing about the order of actions.
// Do not invent a timeline for old reports or ambiguous sequence numbers.
export function orderedOperations<T extends { sequence?: number }>(calls: T[]) {
  const sorted = [...calls].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
  if (sorted.every((op, i) => op.sequence === i + 1)) return { order: 'complete' as const, operations: sorted }
  return { order: 'unavailable' as const, operations: calls }
}
