import type { Attempt, Run } from '../contract.ts'
import { authorizedReview } from './knowledge-store.ts'
import type { Records } from './records.ts'
import { digest } from './execution.ts'
import { authorText } from './step-observation.ts'

export function authorDigest(run: Run, { id, reason, reasonGrants }: Attempt) {
  return digest([run.id, id, reason, reasonGrants])
}

export function authorReason(source: Attempt, run: Run, records: Records | undefined, grants: Set<string>, apiKey: string) {
  const { reason, reasonGrants = [] } = source
  if (authorizedReview(run, records, reasonGrants) &&
      (source.authorDigest === undefined || source.authorDigest === authorDigest(run, source))) {
    const text = authorText(apiKey, reason)
    if (text) {
      for (const grant of reasonGrants) grants.add(grant)
      return { reason: text }
    }
  }
  return reason === null || typeof reason === 'string' && reason.trim() ? { reasonStatus: 'withheld' as const } : {}
}

export function publicDailyRequest(run: Run, apiKey?: string) {
  const { dailyRequest } = run
  if (authorText(apiKey ?? '', dailyRequest)) return { dailyRequest }
  return dailyRequest === null || typeof dailyRequest === 'string' && dailyRequest.trim()
    ? { dailyRequestStatus: 'withheld' as const } : {}
}
