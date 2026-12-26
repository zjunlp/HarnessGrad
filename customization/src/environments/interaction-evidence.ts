import type { Answer, BrowserAction, ServiceCall, TaskComponentReport } from '../../contract.ts'
import { publicOperationFacts } from './component.ts'
import { EnvironmentEngine } from './engine.ts'
import {
  interactionId, isInteraction, safeRoute, type InteractionEvent, type InteractionSource, type JournalEntry,
} from './interaction-journal.ts'
import {
  EnvironmentIntegrityError, type EnvironmentEvent, type EvidenceManifest, type SealReceipt, type StopReason,
} from './protocol.ts'

export type { InteractionEvent, InteractionSource }
export interface InteractionCoverage {
  source: InteractionSource
  component?: string
  status: 'complete' | 'partial' | 'legacy' | 'unavailable'
  reason: string
  scope: string
  from?: number
  through?: number
  pending?: { layer: 'tool' | 'http'; request: number }[]
}
export interface InteractionEvidence {
  schema: 'interaction-evidence-v1'
  reason: StopReason | 'unsealed' | 'missing' | 'unverified'
  gaps: number[]
  unresolved: number
  coverage: InteractionCoverage[]
  events: InteractionEvent[]
}

const scope = {
  service: '进入本地服务处理函数的请求、拒绝、服务调用和模拟状态赋值。观察表示响应已生成，不保证客户端已读。未到达此入口的尝试不可见。',
  browser: '进入本地浏览器处理函数的请求、DOM 观测、按钮操作、模拟服务调用和状态赋值。观察不保证客户端已读。未到达此入口的尝试不可见。',
  web: '进入受管网页组件处理函数的请求与浏览器实际拦截的 HTTP 请求，排除托管登录、重新登录和冻结后的流量。观察表示工具生成了页面视图。HTTP 受理不证明业务成功，回执来自配置的页面标记，未观测外部账本。',
}
const redaction = '未保留的路径或参数无法据此核对。'
const legacy = '记录仅涵盖已捕获的调用或操作，无法排除未记录的尝试、拒绝和状态变化。'
const validNumber = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0
const toolNames = new Set(['click', 'press', 'observe', 'fill', 'select', 'status', 'navigate', 'reauthenticate', 'direct'])
const reasons = new Set(['unknown_route', 'unknown_tool', 'unavailable', 'busy', 'control_unavailable', 'invalid_input',
  'interrupted', 'policy_denied', 'http_rejected', 'http_error', 'response_lost', 'http_response', 'local_asset',
  'redirect', 'response_denied'])
type Action = Omit<InteractionEvent, 'seq' | 'source' | 'component'>
type RawAction = Extract<JournalEntry, { layer: string }>
type End = InteractionEvidence['reason']

// Project fields explicitly even from sealed data. In particular there are
// no response bytes, labels, form values, credentials, URLs or actor claims.
function action(data: RawAction): Action | undefined {
  const { layer, stage, request, method, path, phase, reason, tool, status } = data
  if (!validNumber(request) || !['tool', 'http', 'service', 'state', 'view'].includes(layer) ||
      !['attempted', 'dispatched', 'rejected', 'accepted', 'observed', 'written', 'unknown'].includes(stage)) return
  const result: Action = { layer, stage, request }
  for (const key of ['button', 'call', 'page', 'during', 'fromState', 'toState'] as const) {
    if (validNumber(data[key])) result[key] = data[key]
  }
  if (method) Object.assign(result, safeRoute(method, path))
  if (phase && ['opening', 'acting', 'checking'].includes(phase)) result.phase = phase
  if (reason && reasons.has(reason)) result.reason = reason
  if (tool && toolNames.has(tool)) result.tool = tool
  if (status && Number.isInteger(status) && status >= 100 && status <= 599) result.status = status
  const controls = publicOperationFacts(data)?.controls
  if (controls) result.controls = controls
  if (Array.isArray(data.available)) result.available = data.available.map(op => safeRoute(op.method, op.path))
  return result
}

function stream(source: InteractionSource, report: InteractionEvidence, component?: string) {
  const identity = { source, ...(component && { component }) }
  const pending = new Map<string, { layer: 'tool' | 'http'; request: number }>()
  let from: number | undefined
  let through: number | undefined
  const requests = { tool: 0, http: 0 }
  let count = 0
  let opened = false
  let closed = false
  let invalid = false
  let recorded = false
  function add(seq: number, entry: Action) {
    recorded = true
    report.events.push({ seq, ...identity, ...entry })
  }
  function finish(request: number | undefined, http = false) {
    if (request) pending.delete((http ? 'http' : 'tool') + request)
  }
  return {
    add, finish,
    get modern() { return count > 0 },
    check(condition: boolean) { if (count && !condition) invalid = true },
    present() { recorded = true },
    collect(event: EnvironmentEvent, entry: JournalEntry) {
      from ??= event.seq
      through = event.seq
      if (event.id !== interactionId(identity, ++count) || closed || (count === 1) !== (entry.stage === 'opened'))
        invalid = true
      if (entry.stage === 'opened') opened = true
      else if (entry.stage === 'closed') closed = true
      else if ('layer' in entry) {
        const item = action(entry)
        if (!item) { invalid = true; return }
        add(event.seq, item)
        const http = item.layer === 'http'
        const layer = http ? 'http' : 'tool'
        if (item.stage === 'attempted' && item.request) {
          if (item.request !== ++requests[layer]) invalid = true
          pending.set(layer + item.request, { layer, request: item.request })
        } else if (!pending.has(layer + item.request) && item.reason !== 'response_denied') invalid = true
        if (item.stage === 'rejected' || item.stage === 'unknown' || item.stage === 'observed' ||
            (http && item.stage === 'accepted')) finish(item.request, http)
        return item
      }
    },
    summarize(problem?: string) {
      const gap = problem || (invalid ? 'missing_events' : pending.size ? 'missing_outcome' :
        !opened || !closed ? 'missing_boundary' : undefined)
      const status = !count ? !recorded ? 'unavailable' : 'legacy' : gap ? 'partial' : 'complete'
      report.coverage.push({
        ...identity, status, reason: status === 'legacy' ? 'legacy' : gap ?? 'completed',
        scope: status === 'legacy' ? legacy : scope[source] + redaction,
        ...(from && { from, through }),
        ...(pending.size && { pending: [...pending.values()] }),
      })
    },
  }
}
type Stream = ReturnType<typeof stream>

function serviceCall(target: Stream, seq: number, call: number, entry: ServiceCall, request?: number) {
  const { method, path } = entry
  const status = publicOperationFacts({ httpStatus: entry.status })?.httpStatus
  const stage = status === 200 ? 'accepted' : status === 409 ? 'rejected' : 'unknown'
  target.add(seq, { layer: 'service', stage, call, ...safeRoute(method, path), status, ...(request && { request }),
    ...(stage === 'rejected' && { reason: 'state_conflict' }) })
  if (stage === 'rejected') target.finish(request)
}

function oldPage(target: Stream, seq: number, item: BrowserAction) {
  if (item.action === 'observe' || item.action === 'click')
    target.add(seq, { layer: 'view', stage: 'observed', tool: item.action,
      ...(item.action === 'click' && validNumber(item.button) && validNumber(item.call) && { button: item.button, call: item.call }) })
}

function webResponse(
  target: Stream, seq: number, call: TaskComponentReport['calls'][number], operation?: number, request?: number,
) {
  const facts = publicOperationFacts(call.facts)
  const { controls, target: button, effect, reason, httpStatus: status, path } = facts ?? {}
  const link = { ...(operation && { operation }), ...(request && { request }),
    ...(toolNames.has(call.tool) && { tool: call.tool }), ...(button && { button }) }
  if (controls) target.add(seq, { ...link, layer: 'view', stage: 'observed', controls })
  // Receipt markers are observations of a configured page, not ledger
  // transactions. In particular a later status lookup stands on its own.
  if (reason === 'receipt_confirmed' || reason === 'receipt_rejected' || effect === 'unknown') {
    const stage = effect === 'confirmed' ? 'accepted' : effect === 'rejected' ? 'rejected' : 'unknown'
    target.add(seq, { ...link, layer: 'receipt', stage, reason, path, status })
  } else if (!call.ok && !controls) {
    const denied = effect === 'blocked' || reason === 'control_unavailable'
    target.add(seq, { ...link, layer: 'tool', stage: denied ? 'rejected' : 'unknown', reason })
  }
  if (!target.modern && controls && effect === 'blocked' && reason === 'policy_denied')
    target.add(seq, { ...link, layer: 'http', stage: 'rejected', reason, path })
  if (!target.modern && status) {
    target.add(seq, { ...link, layer: 'http', status, path, reason,
      stage: status >= 200 && status < 300 ? 'accepted' : reason === 'http_rejected' ? 'rejected' : 'unknown' })
  }
  target.finish(request)
}

function empty(reason: End): InteractionEvidence {
  return { schema: 'interaction-evidence-v1', reason, gaps: [], unresolved: 0, coverage: [], events: [] }
}

function project(events: EnvironmentEvent[], reason: End, seal?: EvidenceManifest) {
  const report = empty(reason)
  const interrupted = reason !== 'completed'
  if (seal) {
    report.gaps = [...seal.coverage.gaps]
    report.unresolved = seal.coverage.unresolved.length
  }
  const gap = !seal?.complete || report.gaps.length || report.unresolved ||
    seal.coverage.through !== events.length || seal.coverage.from !== (events.length ? 1 : 0) ||
    events.some((event, i) => event.seq !== i + 1)
  const problem = interrupted ? reason : gap ? 'missing_events' : undefined
  const web = new Map<string, Stream>()
  const tools = new Map<number, { target: Stream; request?: number }>()
  const calls = new Map<number, Action>()
  const accepted = new Map<number, number>()
  let serviceOpened = false
  let serviceClosed = false
  const pages = new Set<number>()
  // A missing component-open event does not invalidate every later
  // observation. The source on each broker entry can still identify it.
  for (const event of events) if (isInteraction(event)) {
    const data = event.data as JournalEntry
    if (data.source === 'web' && data.component && !web.has(data.component))
      web.set(data.component, stream('web', report, data.component))
    if (data.source === 'browser' && data.stage === 'observed' && data.page) pages.add(data.page)
  }
  let local: Stream | undefined
  if (seal?.manifest.id === 'workspace-browser') local = stream('browser', report)
  if (seal?.manifest.id === 'workspace-service') local = stream('service', report)
  for (const event of events) {
    const { id, seq } = event
    if (id === 'component-open') {
      const data = event.data as { components: { id: string; type: string }[] }
      for (const item of data.components) if (item.type === 'web' && !web.has(item.id)) {
        const target = stream('web', report, item.id)
        if (!problem) target.present()
        web.set(item.id, target)
      }
    } else if (isInteraction(event)) {
      const data = event.data as JournalEntry
      const target = data.source === 'web' ? web.get(data.component!) : local ??= stream(data.source, report)
      const item = target?.collect(event, data)
      if (item?.layer === 'service' && item.stage === 'dispatched' && item.call) calls.set(item.call, item)
      if (item?.stage === 'written' && item.call) {
        local?.check(accepted.get(item.call) === item.request)
        accepted.delete(item.call)
      }
    } else if (id === 'service-open') {
      local ??= stream((event.data as { browser?: unknown }).browser ? 'browser' : 'service', report)
      local.present()
      serviceOpened = true
    } else if (id === 'service-close') {
      serviceClosed = (event.data as { reason?: string }).reason === 'completed'
    } else if (id.startsWith('service-call-')) {
      local ??= stream('service', report)
      const call = Number(id.slice('service-call-'.length))
      const sent = calls.get(call)
      const result = event.data as ServiceCall
      const route = safeRoute(result.method, result.path)
      local.check(!!sent && sent.method === route.method && sent.path === route.path)
      serviceCall(local, seq, call, result, sent?.request)
      if (sent?.request && result.status === 200) accepted.set(call, sent.request)
      calls.delete(call)
    } else if (id.startsWith('browser-action-') && !pages.has(Number(id.slice('browser-action-'.length)))) {
      oldPage(local ??= stream('browser', report), seq, event.data as BrowserAction)
    } else if (id.startsWith('component-request-')) {
      const start = event.data as { id: string; tool: string; request?: number; button?: number }
      const target = web.get(start.id)
      if (!target) continue
      const operation = Number(id.slice('component-request-'.length))
      const request = validNumber(start.request) ? start.request : undefined
      tools.set(operation, { target, request })
      target.add(seq, { layer: 'tool', stage: request ? 'dispatched' : 'attempted', operation,
        ...(toolNames.has(start.tool) && { tool: start.tool }), ...(request && { request }),
        ...(validNumber(start.button) && { button: start.button }) })
    } else if (id.startsWith('component-response-')) {
      const operation = Number(id.slice('component-response-'.length))
      const link = tools.get(operation)
      if (link) webResponse(link.target, seq, event.data as TaskComponentReport['calls'][number], operation, link.request)
    } else if (id.startsWith('business-')) {
      const target = web.get((event.data as { component: string }).component)
      const marker = /^business-(write|rejected)-([1-9][0-9]*)$/.exec(id)
      if (target && !target.modern && marker) target.add(seq, {
        layer: 'http', request: Number(marker[2]), stage: marker[1] === 'write' ? 'attempted' : 'rejected',
        reason: marker[1] === 'write' ? 'write_intent' : 'http_rejected',
      })
    }
  }
  local?.check(serviceOpened && serviceClosed && !calls.size)
  local?.summarize(problem)
  for (const target of web.values()) target.summarize(problem)
  return report
}

// For trusted review after the caller has authorized this execution. Never
// use an actor-supplied manifest, result or component report as an attestation.
export function interactionEvidence(evidence: EvidenceManifest) {
  return project(evidence.events, evidence.reason, evidence)
}

function openJournal(root: string, projectId: string) {
  try {
    return new EnvironmentEngine(root, projectId, { readOnly: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function readInteractionEvidence(root: string, projectId: string, receipt: SealReceipt) {
  const engine = openJournal(root, projectId)
  if (!engine) throw new EnvironmentIntegrityError()
  try {
    return interactionEvidence(engine.read(receipt))
  } finally {
    engine.dispose()
  }
}

// Also usable before completion or after cancellation. This never collects,
// seals, recovers, dispatches or repeats an operation.
export function readInteractionAttempt(root: string, projectId: string, operationId: string, attemptId?: string) {
  const engine = openJournal(root, projectId)
  if (!engine) return empty('missing')
  try {
    const status = engine.lookup(operationId)
    if (!status) return empty('missing')
    if (attemptId !== undefined && status.attemptId !== attemptId) throw new EnvironmentIntegrityError()
    if (status.seal) return interactionEvidence(engine.read(status.seal))
    return project(engine.events(operationId), 'unsealed')
  } finally {
    engine.dispose()
  }
}

// Old, unsealed answers have no global journal sequence. Zero explicitly
// means unknown order across sources. Never reconstruct writes from state.
export function legacyInteractionEvidence({ service, environment }: Pick<Answer, 'service' | 'environment'>) {
  const report = empty('unverified')
  if (service) {
    const target = stream(service.browser ? 'browser' : 'service', report)
    target.present()
    service.calls.forEach((call, index) => serviceCall(target, 0, index + 1, call))
    service.browser?.actions.forEach(item => oldPage(target, 0, item))
    target.summarize()
  }
  for (const [index, item] of (environment?.components ?? []).entries()) if (item.type === 'web') {
    // Without a verified component manifest the name is untrusted. Preserve
    // the component's position in the submitted report instead.
    const target = stream('web', report, 'component-' + (index + 1))
    target.present()
    for (const call of item.calls) {
      const operation = validNumber(call.sequence) ? call.sequence : undefined
      target.add(0, { layer: 'tool', stage: 'attempted', operation, ...(toolNames.has(call.tool) && { tool: call.tool }) })
      webResponse(target, 0, call, operation)
    }
    target.summarize()
  }
  return report
}
