import type { Comparison } from '../../contract.ts'
import { digest } from '../execution.ts'
import type { GradingRecord } from './types.ts'

// Keep the identities separate. Blind checks may add evidence on the same
// grading contract, never change the original submission or its score.
export function reviewBinding(row: Comparison, record: GradingRecord) {
  return digest({
    version: record.version, methods: record.methods, check: row.check,
    covers: row.review?.covers, origins: row.review?.origins, controls: row.review?.controls,
    pending: row.review?.pendingEvidence, independent: row.review?.independentCoverage,
  })
}

export function matchesReview(row: Comparison) {
  const record = row.grading
  return !!record?.reviewBinding && record.reviewBinding === reviewBinding(row, record)
}
