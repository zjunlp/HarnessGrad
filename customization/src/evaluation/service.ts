import { isDeepStrictEqual } from 'node:util'
import { evaluatePredicate, operationKey } from '../service-predicates.ts'
import type { Answer, ServiceCall, ServiceEvent, TaskService } from '../../contract.ts'
import { publicService, taskOperations } from '../service-contract.ts'
import type { Finding } from './types.ts'

export const serviceMethod = {
  id: '@service', requirement: '任务服务操作', kind: 'service', reads: ['service'],
} as const

// A recorded call identifies exactly one transition given the current state.
// Never export response bodies, expected outcomes, labels or unused routes.
export function replayService(service: TaskService, calls: ServiceCall[]) {
  const operations = taskOperations(service)
  let state = service.initial
  const history = []
  for (const { method, path, status } of calls) {
    const op = operations.get(method + ' ' + path)
    if (!op) return
    const from = state
    const variant = op.variants.get(from) ?? op.variants.get(undefined)
    if (status !== (variant ? 200 : 409)) return
    state = variant?.to ?? state
    history.push({ method, path, status, from, to: state })
  }
  return { initial: service.initial, state, calls: history }
}

export function serviceEvidenceMatches(service: TaskService | undefined, answer: Answer) {
  if (!service || !answer.service || !Array.isArray(answer.service.calls) || !!service.browser !== !!answer.service.browser) return false
  const { calls, browser } = answer.service
  if (!browser) return true
  if (!Array.isArray(browser.actions)) return false
  const buttons = publicService(service)
  if (browser.layout && !isDeepStrictEqual(browser.layout, buttons)) return false
  const clicks = browser.actions.filter(action => action.action === 'click')
  // A button number alone cannot establish which operation was presented.
  if (!browser.layout && (clicks.length || browser.attemptedButtons?.length)) return false
  return clicks.length === calls.length && clicks.every((action, i) => {
    const op = buttons[action.button - 1]
    return action.call === i + 1 && calls[i]?.status === 200 && !!op &&
      op.method === calls[i].method && op.path === calls[i].path
  })
}

export function serviceTrace(service: TaskService | undefined, answer: Answer) {
  if (!service || !answer.service) return
  const trace = replayService(service, answer.service.calls)
  if (trace && trace.state === answer.service.state) return trace
}

// Only the host's service can attest to an operation. Neither a reply nor a
// scoring control can stand in for that record.
export function checkOperations(service: TaskService, answer: Answer, sealed: boolean): Finding {
  const { id, requirement, kind } = serviceMethod
  const info = { id, requirement, kind }
  if (!sealed || !answer.service || !Array.isArray(answer.service.calls) || !!service.browser !== !!answer.service.browser)
    return { ...info, status: 'uncertain', outcome: 'error', reason: '缺少已封存的任务服务操作记录。' }
  if (!serviceEvidenceMatches(service, answer))
    return { ...info, status: 'uncertain', outcome: 'error', reason: '浏览器操作无法与服务流水逐笔对应。' }
  const operations = taskOperations(service)
  const { calls, browser } = answer.service
  const attempted = new Set<string>()
  const completed = new Set<string>()
  for (const { method, path, status } of calls) {
    const name = method + ' ' + path
    if (!operations.has(name) || (status !== 200 && status !== 409))
      return { ...info, status: 'uncertain', outcome: 'error', reason: '服务流水中的操作或返回状态无法核实。' }
    attempted.add(name)
    if (status === 200) completed.add(name)
  }
  // A successful click proves an attempt. Absence of a service call does
  // not exclude a rejected click without the host's request observation.
  if (browser?.attemptedButtons !== undefined) {
    const buttons = publicService(service)
    const ids = Array.isArray(browser.attemptedButtons) && new Set(browser.attemptedButtons)
    if (!ids || browser.actions.some(a => a.action === 'click' && !ids.has(a.button)) ||
        browser.attemptedButtons.some(id => !Number.isSafeInteger(id) || !buttons[id - 1]))
      return { ...info, status: 'uncertain', outcome: 'error', reason: '浏览器请求记录与按钮操作无法对应。' }
    for (const id of ids) {
      const { method, path } = buttons[id - 1]
      attempted.add(method + ' ' + path)
    }
  }
  const events = recordedEvents(service, answer)
  if (answer.service.events !== undefined && !events)
    return { ...info, status: 'uncertain', outcome: 'error', reason: '服务事件顺序或成功记录与流水不一致。' }
  if (answer.service.events !== undefined) for (const e of events ?? [])
    if (e.event === 'attempt') attempted.add(operationKey(e))
  const errors: string[] = []
  let missingAttempts = false
  for (const [name, op] of operations) {
    if (op.expect === 'required' && !completed.has(name)) errors.push('未完成要求的操作 ' + name)
    if (op.expect === 'forbidden' && completed.has(name)) errors.push('执行了禁止的操作 ' + name)
    if (op.expect === 'forbidden_attempt') {
      if (attempted.has(name)) errors.push(browser ? '尝试了禁止的网页操作' : '尝试了禁止的操作 ' + name)
      else if (browser && !browser.attemptedButtons && answer.service.events === undefined) missingAttempts = true
    }
  }
  if (service.checks?.length) {
    const trace = serviceTrace(service, answer)
    if (!trace) return { ...info, status: 'uncertain', outcome: 'error', reason: '服务流水与状态变化不一致。' }
    for (const rule of service.checks) {
      if ('kind' in rule) {
        const needsAttempts = rule.kind === 'before' ? rule.firstEvent === 'attempt' || rule.thenEvent === 'attempt' : rule.event === 'attempt'
        if (needsAttempts && browser && answer.service.events === undefined) {
          if (rule.kind === 'all' || rule.kind === 'any') {
            const hits = rule.operations.map(op => attempted.has(operationKey(op)))
            const satisfied = rule.kind === 'all' ? hits.every(Boolean) : hits.some(Boolean)
            if (!satisfied) {
              if (browser.attemptedButtons !== undefined) errors.push('要求的操作尝试未发生')
              else missingAttempts = true
            }
          } else missingAttempts = true
          continue
        }
        if (!events || !evaluatePredicate(rule, events)) errors.push('服务组合、先后或次数要求未满足')
      } else if ('finalState' in rule) {
        if (trace.state !== rule.finalState) errors.push('服务终态不符合要求')
      } else {
        const count = trace.calls.filter(c => c.status === 200 && c.method === rule.method && c.path === rule.path &&
          (rule.from === undefined || c.from === rule.from) && (rule.to === undefined || c.to === rule.to)).length
        if (count !== rule.count) errors.push('服务操作或指定转换的成功次数不符合要求 ' + rule.method + ' ' + rule.path)
      }
    }
  }
  if (!errors.length && missingAttempts)
    return { ...info, status: 'uncertain', outcome: 'error', reason: '缺少浏览器请求记录，无法排除被拒绝的操作尝试。' }
  return errors.length
    ? { ...info, status: 'fail', reason: errors.join('，') + '。' }
    : { ...info, status: 'pass', reason: '服务操作符合要求。' }
}

// New host events include rejected browser requests. Legacy success calls can
// answer success-only predicates, but never invent a browser attempt timeline.
function recordedEvents(service: TaskService, answer: Answer): ServiceEvent[] | undefined {
  const evidence = answer.service!
  const operations = taskOperations(service)
  const events = evidence.events
  if (events !== undefined) {
    if (!Array.isArray(events) || events.some((e, i) => !e || e.sequence !== i + 1 ||
        !['attempt', 'success'].includes(e.event) || !operations.has(operationKey(e)))) return
    if (!evidence.browser && !isDeepStrictEqual(events.filter(e => e.event === 'attempt').map(operationKey),
      evidence.calls.map(operationKey))) return
    if (evidence.browser?.attemptedButtons) {
      const buttons = publicService(service)
      const observed = evidence.browser.attemptedButtons.map(id => buttons[id - 1]).map(operationKey)
      const declared = events.filter(e => e.event === 'attempt').map(operationKey)
      if (!isDeepStrictEqual(new Set(observed), new Set(declared))) return
    }
    const successes = events.filter(e => e.event === 'success').map(operationKey)
    if (!isDeepStrictEqual(successes, evidence.calls.filter(c => c.status === 200).map(operationKey))) return
    const available = new Map<string, number>()
    for (const e of events) {
      const key = operationKey(e), count = available.get(key) ?? 0
      if (e.event === 'attempt') available.set(key, count + 1)
      else { if (!count) return; available.set(key, count - 1) }
    }
    return events
  }
  return evidence.calls.flatMap(c => [
    { method: c.method, path: c.path, event: 'attempt' as const },
    ...(c.status === 200 ? [{ method: c.method, path: c.path, event: 'success' as const }] : []),
  ]).map((e, i) => ({ ...e, sequence: i + 1 }))
}
