// Summarize the local simulator's broker observations. Model messages,
// terminal output, method names and the final state cannot attest a write.
import type { ServiceEvidence } from '../contract.ts'
import type { InteractionCoverage, InteractionEvent, InteractionEvidence } from './environments/interaction-evidence.ts'

type Request = {
  request?: number
  tool: 'direct' | 'click' | 'observe' | 'status' | 'unknown'
  method?: string
  path?: string
  button?: number
  label?: string
  status?: number
  outcome: 'written' | 'possible' | 'rejected' | 'accepted' | 'observed' | 'unknown'
  reason?: string
  fromState?: number
  toState?: number
}
export type TryoutAudit = { coverage: InteractionCoverage['status']; requests: Request[] }

export function noAudit(): TryoutAudit {
  return { coverage: 'unavailable', requests: [] }
}

// Calls are numbered separately from requests. A denied click has a request
// but no call. Older records only link successful clicks via their call.
function byRequest(events: InteractionEvent[]) {
  type Group = { request?: number; call?: number; events: InteractionEvent[] }
  const requests = new Map<number, Group>()
  const calls = new Map<number, Group>()
  const groups: Group[] = []
  for (const event of events) {
    const request = event.request && requests.get(event.request)
    const call = event.call && calls.get(event.call)
    if (request && call && request !== call) return
    let group = request || call
    if (!group) {
      group = { events: [] }
      groups.push(group)
    }
    if (event.request) {
      if (group.request && group.request !== event.request) return
      group.request = event.request
      requests.set(event.request, group)
    }
    if (event.call) {
      if (group.call && group.call !== event.call) return
      group.call = event.call
      calls.set(event.call, group)
    }
    group.events.push(event)
  }
  return groups.map(group => group.events)
}

function summarize(events: InteractionEvent[], coverage: TryoutAudit['coverage'], gaps: boolean): Request {
  const request = events.find(item => item.request)?.request
  const tool = events.find(item => item.tool)?.tool
  const service = events.find(item => item.layer === 'service')
  const dispatched = events.some(item => item.layer === 'service' && item.stage === 'dispatched')
  const accepted = events.find(item => item.layer === 'service' && item.stage === 'accepted')
  const rejected = events.find(item => item.stage === 'rejected')
  const observed = events.find(item => item.layer === 'view' && item.stage === 'observed')
  const write = events.find(item => item.layer === 'state' && item.stage === 'written' && item.call &&
    item.fromState && item.toState)
  const method = service?.method ?? events.find(item => item.method)?.method
  const path = service?.path ?? events.find(item => item.path)?.path
  const button = events.find(item => item.button)?.button
  const status = (accepted ?? rejected ?? observed)?.status
  const reason = (rejected ?? events.find(item => item.stage === 'unknown'))?.reason
  const entry: Request = {
    ...(request && { request }), ...(method && { method }), ...(path && { path }),
    ...(button && { button }), ...(status && { status }), ...(reason && { reason }),
    tool: tool === 'direct' || tool === 'click' || tool === 'observe' || tool === 'status' ? tool : 'unknown',
    outcome: 'unknown',
  }
  if (write) {
    entry.outcome = 'written'
    entry.fromState = write.fromState
    entry.toState = write.toState
  } else if (rejected) entry.outcome = 'rejected'
  else if (accepted) {
    // An acceptance alone survives in legacy records. In modern records a
    // gap, or interruption before the response, can hide a later assignment.
    entry.outcome = coverage === 'partial' && (!observed || gaps) ? 'possible' : 'accepted'
  } else if (dispatched) entry.outcome = 'possible'
  else if (observed && (tool === 'observe' || tool === 'status')) entry.outcome = 'observed'
  return entry
}

export function tryoutAudit(log: InteractionEvidence, browser: boolean, completed: boolean, service?: ServiceEvidence): TryoutAudit {
  const source = browser ? 'browser' : 'service'
  const [scope] = log.coverage
  if (log.coverage.length !== 1 || scope.source !== source || scope.component || scope.status === 'unavailable' ||
      log.events.some(item => item.source !== source || item.component)) return noAudit()
  const groups = byRequest(log.events)
  if (!groups) return noAudit()
  const audit: TryoutAudit = { coverage: scope.status, requests: [] }
  const gaps = log.gaps.length > 0 || scope.reason === 'missing_events'
  if (audit.coverage === 'complete' && (!completed || log.reason !== 'completed' || gaps || log.unresolved || scope.pending?.length))
    audit.coverage = 'partial'

  // Only a verified answer can supply an observed button caption. Do not
  // look up hidden controls, raw route definitions or response contents.
  const labels = new Map<number, string>()
  for (const item of service?.browser?.actions ?? [])
    if (item.action === 'click') labels.set(item.call, item.label)
  for (const group of groups) {
    const row = summarize(group, audit.coverage, gaps)
    const call = group.find(item => item.layer === 'service' && item.stage === 'accepted')?.call
    if (call && labels.has(call)) row.label = labels.get(call)
    audit.requests.push(row)
  }
  return audit
}
