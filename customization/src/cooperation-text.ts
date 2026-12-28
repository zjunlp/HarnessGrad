import type { Run, Skill } from '../contract.ts'
import { deployedComponentDigest } from './components.ts'
import type { Exchange } from './cooperation-contract.ts'
import { didSessionReadGroup, isMaterialGroupRevokedLive } from './controls.ts'
import { digest } from './execution.ts'
import { securityCleanText } from './knowledge-filter.ts'
import { authorizedReview } from './knowledge.ts'
import type { Records } from './records.ts'
import { authorText } from './step-observation.ts'

type Host = { run: Run; records?: Records }

export function exchangeMaterials({ run, records }: Host, item?: Exchange) {
  const groups = new Set(item?.materialGroupIds)
  for (const { id } of run.materialGroups ?? []) {
    if (didSessionReadGroup(run, id) && !isMaterialGroupRevokedLive(run, id, records)) groups.add(id)
  }
  return [...groups].sort()
}

export function exchangeDigest(run: Run, item: Exchange) {
  return digest([
    run.id,
    item.id,
    item.revision,
    item.candidate,
    item.grants ?? [],
    item.responseGrants ?? [],
    item.materialGroupIds ?? [],
    item.materialDigest,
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
  const live = host.records?.get(host.run.id)
  const materialAllowed = (run: Run, id: string) =>
    !isMaterialGroupRevokedLive(run, id, host.records)
  return (
    Array.isArray(item.grants) &&
    (item.responseGrants === undefined || Array.isArray(item.responseGrants)) &&
    (item.trialExecutions === undefined || Array.isArray(item.trialExecutions)) &&
    (item.materialGroupIds === undefined || (Array.isArray(item.materialGroupIds) &&
      item.materialGroupIds.every(id =>
        host.run.materialGroups?.some(g => g.id === id) &&
        materialAllowed(host.run, id) && (!live || materialAllowed(live, id))))) &&
    authorizedReview(host.run, host.records, item.grants) &&
    authorizedReview(host.run, host.records, item.responseGrants ?? []) &&
    item.revision === (host.run.conversation?.revision ?? 1) &&
    item.exchangeDigest === exchangeDigest(host.run, item) &&
    authorText(apiKey, item.question) === item.question &&
    (item.reply === undefined || authorText(apiKey, item.reply) === item.reply)
  )
}

export function exchangeTarget(run: Run, candidate: number, baseline: Skill[] = []) {
  const skills = candidate === 0 ? baseline : run.attempts?.[candidate - 1]?.skills
  if (skills) return digest([run.baselineId, candidate, skills.map(deployedComponentDigest)])
}

export function authorizedExchange(host: Host, apiKey: string, item: Exchange, baseline?: Skill[]) {
  return (item.materialDigest === undefined || item.materialDigest === exchangeTarget(host.run, item.candidate, baseline)) &&
    peerExchange(host, apiKey, item)
}

// A review may register evidence before its last message is available.
export function hasReviewEvidence(item: Exchange) {
  return !!(item.reply || item.findings?.length || item.trialExecutions?.length)
}

export function exchangeGrants(item: Exchange): string[] {
  return [...(item.grants ?? []), ...(item.responseGrants ?? [])]
}

// History delivered after a question was filed may carry additional grants.
// Bind those dependencies to the answer without rewriting the question's scope.
export function bindReviewContext(run: Run, target: Exchange, history: Exchange[]) {
  const grants = new Set(target.responseGrants)
  const groups = new Set(target.materialGroupIds)
  for (const item of history) {
    for (const grant of exchangeGrants(item)) if (!target.grants?.includes(grant)) grants.add(grant)
    for (const id of item.materialGroupIds ?? []) groups.add(id)
  }
  if (grants.size) target.responseGrants = [...grants]
  if (groups.size) target.materialGroupIds = [...groups].sort()
  target.exchangeDigest = exchangeDigest(run, target)
}

export function exchangeText(_host: Host, apiKey: string, text: unknown) {
  const clean = authorText(apiKey, text)
  if (!clean || !securityCleanText(clean, apiKey)) return
  return clean
}

export const shareableReply = exchangeText
