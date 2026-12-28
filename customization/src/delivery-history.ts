import type { Delivery } from './delivery-contract.ts'
import { recordedRows } from './delivery-observations.ts'
import { effectiveStatus } from './assessment-score.ts'

// History omits reused grades. Keep the sample position from the original
// dispatch, including when an earlier result was omitted.
export function failedTrials(delivery: Delivery) {
  const history = delivery.history ?? []
  return [...history, delivery].flatMap((entry, i) => {
    if (entry.configuration && delivery.configuration && entry.configuration !== delivery.configuration) return []
    return recordedRows(entry, i < history.length).flatMap(({ row, sample }) =>
      !entry.reused?.some(item => item.sample === sample) &&
      (!entry.business || entry.trialLinks?.some(link => link.sample === sample && link.status === 'fail' &&
        link.reinstallExecutionId === row.executionIds?.candidate &&
        (link.origin === 'fresh' || link.origin === 'regraded'))) &&
      row.candidate && !row.candidateVerdict?.ungraded && effectiveStatus(row, 'candidate') === 'fail'
        ? [{ attempt: i + 1, sample, row }] : [])
  })
}
