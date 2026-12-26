import type { OperationFacts } from '../../contract.ts'
import { publicOperationFacts, type WebExchange, type WebObserverBoundary } from './component.ts'
import type { ExecutionSession } from './engine.ts'
import { EnvironmentIntegrityError, type EnvironmentEvent } from './protocol.ts'

export type InteractionSource = 'service' | 'browser' | 'web'
type Source = { source: InteractionSource; component?: string }
type Action = {
  layer: 'tool' | 'http' | 'service' | 'state' | 'view' | 'receipt'
  stage: 'observed' | 'attempted' | 'dispatched' | 'rejected' | 'accepted' | 'written' | 'unknown'
  request?: number
  tool?: string
  method?: string
  path?: string
  button?: number
  status?: number
  reason?: string
  // Numbers refer to the original service calls and component operations.
  call?: number
  page?: number
  operation?: number
  // A tool active during an HTTP exchange is not proof of causation.
  during?: number
  phase?: WebExchange['phase']
  controls?: OperationFacts['controls']
  available?: { method: string; path?: string }[]
  fromState?: number
  toState?: number
}
export type InteractionEvent = Source & Action & { seq: number }
type Entry = Action | { stage: 'opened' | 'closed' | 'interrupted' }
export type JournalEntry = Source & Entry

// A second stream inside the same sealed attempt. It never becomes part
// of Answer, the socket responses, a task report or a progress event.
export function interactionJournal(session: ExecutionSession, source: InteractionSource, component?: string) {
  let index = 0
  return (entry: Entry) => {
    const data: JournalEntry = { ...entry, source, ...(component && { component }) }
    session.record(interactionId(data, ++index), data)
  }
}

export function interactionId({ source, component }: Source, index: number) {
  return 'interaction-' + (source === 'web' ? 'web-' + component : 'local') + '-' + index
}

export function isInteraction(event: EnvironmentEvent) {
  return event.id.startsWith('interaction-')
}

// Only apply this to an exact, declared route, never request.url. Filter a
// second time at read time, including when reading old service journals.
export function safeRoute(method: string, path?: string) {
  const safe = publicOperationFacts({ path })?.path
  return {
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method) ? method : 'OTHER',
    ...(safe && { path: safe }),
  }
}

// Keep RPC attempts separate from intercepted browser traffic. They have
// independent IDs and one tool may cause several requests or none at all.
export function webJournal(session: ExecutionSession, component: string) {
  const record = interactionJournal(session, 'web', component)
  let attempts = 0
  let during: number | undefined
  let failed = false
  const controls = new Set<number>()
  return {
    get failed() { return failed },
    observe(event: WebExchange | WebObserverBoundary) {
      if (failed) throw new EnvironmentIntegrityError()
      try {
        if ('request' in event) record({
          layer: 'http', request: event.request, stage: event.stage, phase: event.phase,
          reason: event.reason, status: event.status, ...safeRoute(event.method, event.path), during,
        })
        else record({ stage: event.stage })
      } catch (error) {
        // Playwright route callbacks can catch and convert errors. Fence
        // the whole execution even if the page later recovers.
        failed = true
        throw error
      }
    },
    attempt(tool?: string) {
      const request = ++attempts
      record({ layer: 'tool', stage: 'attempted', request, tool })
      return {
        reject(status: number, reason: string) {
          record({ layer: 'tool', stage: 'rejected', request, status, reason })
        },
        start(operation: number, input: unknown) {
          during = operation
          const target = input && typeof input === 'object' && 'id' in input ? input.id : undefined
          const button = typeof target === 'number' && controls.has(target) ? target : undefined
          return { request, button }
        },
      }
    },
    finish(facts?: OperationFacts) {
      during = undefined
      for (const control of facts?.controls ?? []) controls.add(control.id)
    },
  }
}

// The original call and component histories retain their exact bindings.
// Recognize only numbered entries of a source actually present in this attempt.
export function originalHistory(
  events: EnvironmentEvent[], service: 'browser' | 'service' | undefined, web: Set<string>,
) {
  const indexes = new Map<string, number>()
  return events.filter(event => {
    if (!isInteraction(event)) return true
    const data = event.data as JournalEntry
    if (!data || (data.source === 'web' ? !web.has(data.component!) : data.source !== service || data.component !== undefined))
      throw new EnvironmentIntegrityError()
    const key = data.component ?? ''
    const index = (indexes.get(key) ?? 0) + 1
    if (event.id !== interactionId(data, index) || (index === 1) !== (data.stage === 'opened'))
      throw new EnvironmentIntegrityError()
    indexes.set(key, index)
    return false
  })
}
