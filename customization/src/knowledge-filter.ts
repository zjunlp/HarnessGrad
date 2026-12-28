import { hash } from 'node:crypto'
import type { Run } from '../contract.ts'
import type { KnowledgeItem, KnowledgeText } from './knowledge-contract.ts'
import {
  canRecallOutbound, canReceiveHistoricalSource, isMaterialGroupRevokedLive,
  isRootDevelopmentRevoked, isSnapshotArchived, resolveComparisonSource,
  resolveGroupSource, resolveRunAuthority, sessionRevocations,
} from './controls.ts'
import { containsRealCredential } from './planner-data.ts'
import { normalize, type Records } from './records.ts'

// Plan Section 2.4 & 4.2:
// Authorization is enforced at entry, read, and execution boundaries — NEVER by
// word-overlap matching or word-form censorship against ordinary technical prose.
// Text here uses the same credential checks as live sessions and tool results.

export function publicText(value: unknown) {
  return securityCleanText(value)
}

export function securityCleanText(value: unknown, apiKey?: string) {
  if (typeof value !== 'string' || !value.trim()) return
  if (containsRealCredential(value, apiKey)) return
  return value
}

export function cleanText(item: KnowledgeText) {
  const fields = [item.title, item.body, item.basis, ...(item.script ? [item.script] : [])]
  return (
    fields.every((field) => publicText(field) && publicText(normalize(field))) &&
    !!publicText(fields.join(''))
  )
}

export function runKnowledgeRestrictions(run: Run, records?: Pick<Records, 'get'>) {
  const live = records?.get(run.id) ?? run
  const auth = resolveRunAuthority(live, records)
  return {
    archived: isSnapshotArchived(live),
    outboundRestricted: auth.outboundRestricted,
    trialOnly: auth.distributionRestrictions.length > 0,
    revoked: isRootDevelopmentRevoked(live) ||
      isMaterialGroupRevokedLive(live, 'development-inputs', records) || auth.revokedBlocks.length > 0,
  }
}

// Each observation belongs to the session that produced it. Access to a
// published method or a plugin listing does not authorize all its later uses.
export function canRecallSession(
  source: Run,
  target: Run,
  records?: Pick<Records, 'get'>,
  saved?: Pick<KnowledgeItem, 'trialOnly' | 'outboundRestricted'>,
) {
  const src = runKnowledgeRestrictions(source, records)
  if (src.archived || src.revoked || !canRecallOutbound(source, target, records)) return false
  const dest = runKnowledgeRestrictions(target, records)
  if (dest.archived) return false
  if ((saved?.outboundRestricted || src.outboundRestricted) && !dest.outboundRestricted) return false
  return !(saved?.trialOnly || src.trialOnly) || dest.trialOnly
}

// A partially withdrawn run can still supply public rows from independent
// sources. Pin the withdrawals and the recipient's access to those rows so a
// later withdrawal invalidates the transcript, including after a restart.
export function projectRecordAccess(source: Run, target: Run, records: Records) {
  const recipient = records.get(target.id) ?? target
  if (isSnapshotArchived(source) || isSnapshotArchived(recipient) ||
      isRootDevelopmentRevoked(source) || isMaterialGroupRevokedLive(source, 'development-inputs', records) ||
      !canRecallOutbound(source, recipient, records) || (source.trialOnly && !recipient.trialOnly)) return
  const auth = resolveRunAuthority(source, records)
  const destination = resolveRunAuthority(recipient, records)
  if ((auth.outboundRestricted && !destination.outboundRestricted) ||
      (auth.distributionRestrictions.length && !destination.distributionRestrictions.length)) return
  const rootAllowed = canReceiveHistoricalSource(recipient, resolveGroupSource(source, 'development-inputs', records), records)
  const excluded = (source.comparisons ?? []).flatMap((row, i) =>
    row.kind !== 'validation' && !canReceiveHistoricalSource(recipient, resolveComparisonSource(source, row, records), records)
      ? [i] : [])
  const digest = hash('sha256', JSON.stringify([
    rootAllowed, excluded, sessionRevocations(source, records), auth.revokedBlocks,
  ]))
  return { grant: 'record/' + digest + '/' + source.id, rootAllowed, sessionAllowed: !auth.revokedBlocks.length }
}
