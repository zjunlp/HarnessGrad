import type { Run } from '../contract.ts'
import type { Exchange } from './cooperation-contract.ts'
import { digest } from './execution.ts'
import { securityCleanText } from './knowledge-filter.ts'
import { authorizedReview } from './knowledge.ts'
import type { Records } from './records.ts'
import { authorText } from './step-observation.ts'

type Host = { run: Run; records?: Records }

export function exchangeDigest(run: Run, item: Exchange) {
  return digest([
    run.id,
    item.id,
    item.revision,
    item.candidate,
    item.grants ?? [],
    item.responseGrants ?? [],
    item.question,
    item.focus ?? '',
    item.files ?? [],
    item.examples ?? [],
    item.reply ?? '',
    item.findings ?? [],
    item.trialExecutions ?? [],
  ])
}

export function peerExchange(host: Host, apiKey: string, item: Exchange): boolean {
  return (
    Array.isArray(item.grants) &&
    (item.responseGrants === undefined || Array.isArray(item.responseGrants)) &&
    (item.trialExecutions === undefined || Array.isArray(item.trialExecutions)) &&
    authorizedReview(host.run, host.records, item.grants) &&
    authorizedReview(host.run, host.records, item.responseGrants ?? []) &&
    item.revision === (host.run.conversation?.revision ?? 1) &&
    item.exchangeDigest === exchangeDigest(host.run, item) &&
    authorText(apiKey, item.question) === item.question &&
    (item.reply === undefined || authorText(apiKey, item.reply) === item.reply)
  )
}

export const authorizedExchange = peerExchange

export function exchangeGrants(item: Exchange): string[] {
  return [...(item.grants ?? []), ...(item.responseGrants ?? [])]
}

export function exchangeText(_host: Host, apiKey: string, text: unknown) {
  const clean = authorText(apiKey, text)
  if (!clean || !securityCleanText(clean, apiKey)) return
  return clean
}

export const shareableReply = exchangeText
