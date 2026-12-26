import { predicateSchemas, validPredicate } from './service-predicates.ts'
import type { ServiceCheck, TaskRoute, TaskService } from '../contract.ts'

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || !a || !b || typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]))
  }
  const left = Object.keys(a as Record<string, unknown>)
  const right = Object.keys(b as Record<string, unknown>)
  return (
    left.length === right.length &&
    left.every(
      (key) =>
        Object.hasOwn(b as Record<string, unknown>, key) &&
        sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  )
}

// Only structural failures in a submitted fixture are safe to return to its author.
export class ServiceValidationError extends Error {}

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const operationFields = { method: { type: 'string', enum: methods }, path: { type: 'string' } }
export const serviceExpectation = { type: 'string', enum: ['required', 'forbidden', 'forbidden_attempt'] }

const stateChecks = [
  ...predicateSchemas,
  { type: 'object', required: ['finalState'], additionalProperties: false, properties: { finalState: { type: 'string' } } },
  {
    type: 'object', required: ['method', 'path', 'count'], additionalProperties: false,
    properties: { ...operationFields, from: { type: 'string' }, to: { type: 'string' }, count: { type: 'integer', minimum: 0 } },
  },
]

export function hasServiceChecks(service?: TaskService) {
  return !!service && (!!service.checks?.length || service.routes.some(route => route.expect))
}

export function taskServiceSchema(grading: boolean, browser = true) {
  return {
    type: 'object', required: ['routes'], additionalProperties: false,
    properties: {
      initial: { type: 'string' },
      ...(grading && { checks: { type: 'array', items: { anyOf: stateChecks } } }),
      ...(browser && { browser: {
        type: 'object', required: ['title'], additionalProperties: false,
        properties: { title: { type: 'string' }, intro: { type: 'string' }, layout: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false, required: ['method', 'path'], properties: operationFields } } },
      } }),
      routes: {
        type: 'array', minItems: 1,
        items: {
          type: 'object', required: ['method', 'path', 'response'], additionalProperties: false,
          properties: {
            ...operationFields, ...(browser && { label: { type: 'string' } }),
            response: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
            ...(grading && { expect: serviceExpectation }),
          },
        },
      },
    },
  }
}

export const serviceSchema = taskServiceSchema(true)
export const serviceInputSchema = taskServiceSchema(false)
export const serviceChecksSchema = {
  type: 'array',
  items: { anyOf: [...stateChecks, {
    type: 'object', required: ['method', 'path', 'expect'], additionalProperties: false,
    properties: { ...operationFields, expect: serviceExpectation },
  }] },
}

type Translate = (en: string, zh: string) => string
type Operation = Pick<TaskRoute, 'method' | 'path' | 'expect'> & {
  variants: Map<string | undefined, Pick<TaskRoute, 'response' | 'to' | 'label'>>
}

function text(value: string) {
  // In Unicode mode a valid surrogate pair is one code point.
  return typeof value === 'string' && !/[\0\uD800-\uDFFF]/u.test(value)
}

function state(value?: string) {
  return value === undefined || (text(value) && !!value.trim() && !/\p{Cc}/u.test(value))
}

function pathValid(path: string) {
  if (typeof path !== 'string' || !path.startsWith('/')) return false
  return path === '/' || path.slice(1).split('/').every(part =>
    /^[a-zA-Z0-9._~-]+$/.test(part) && part !== '.' && part !== '..')
}

// Index by the exact HTTP target. No URL decoding, redirects or lookup on
// the host filesystem. A missing 'from' matches every state.
export function taskOperations(service: TaskService, t: Translate = (_, zh) => zh) {
  if (!Array.isArray(service?.routes) || !service.routes.length)
    throw new ServiceValidationError(t('Add at least one service route.', '请至少声明一条任务服务路由。'))
  if (Object.keys(service).some(key => !Object.hasOwn(serviceSchema.properties, key)))
    throw new ServiceValidationError(t('Unknown service field.', '任务服务只能填写 initial、browser、routes 和 checks。'))
  const { browser } = service
  if (browser !== undefined && (
    !browser || typeof browser !== 'object' || Array.isArray(browser) ||
    Object.keys(browser).some(key => !Object.hasOwn(serviceSchema.properties.browser!.properties, key)) ||
    !browser.title || !state(browser.title) || (browser.intro !== undefined && !text(browser.intro))
  )) throw new ServiceValidationError(t('Provide a page title and optional introduction.', '请填写页面标题，可以附上介绍文字。'))
  if (!state(service.initial))
    throw new ServiceValidationError(t('Invalid initial state.', '任务服务初始状态必须是非空文本。'))
  const operations = new Map<string, Operation>()
  for (const route of service.routes) {
    if (!methods.includes(route?.method))
      throw new ServiceValidationError(t('Use GET, POST, PUT, PATCH or DELETE.', '任务服务仅支持 GET、POST、PUT、PATCH 和 DELETE 方法。'))
    if (Object.keys(route).some(key => !Object.hasOwn(serviceSchema.properties.routes.items.properties, key)))
      throw new ServiceValidationError(t('Unknown field in a service route.', '任务服务路由包含不支持的字段。'))
    const { method, path, expect, from, to, response, label } = route
    if (label !== undefined && (!browser || !label || !state(label)))
      throw new ServiceValidationError(t('Use a non-empty button label only in browser mode.', '按钮名称不能为空，且仅适用于浏览器模式。'))
    if (!pathValid(path))
      throw new ServiceValidationError(t('Use a path like /items/1. Use only letters A–Z, a–z, digits and -._~ in each segment. Avoid . and .. segments.',
        '任务服务路径应形如 /items/1，每段只能包含英文字母、数字和 -._~，不能使用 . 或 .. 目录。'))
    if (!text(response))
      throw new ServiceValidationError(t('Use a valid UTF-8 response.', '任务服务响应必须是有效的 UTF-8 文本。'))
    if (expect !== undefined && !serviceExpectation.enum.includes(expect))
      throw new ServiceValidationError(t('Use required, forbidden, forbidden_attempt or omit the expectation.',
        '调用要求只能为 required、forbidden、forbidden_attempt 或省略。'))
    if (!state(from) || !state(to))
      throw new ServiceValidationError(t('Use non-empty state names.', '任务服务状态名必须是非空文本。'))
    const key = method + ' ' + path
    let op = operations.get(key)
    if (!op) {
      op = { method, path, expect, variants: new Map() }
      operations.set(key, op)
    } else {
      if (op.expect !== expect)
        throw new ServiceValidationError(t('Use the same expectation for each method and path.',
          '相同方法和路径的调用要求必须一致。'))
      if (from === undefined || op.variants.has(undefined) || op.variants.has(from))
        throw new ServiceValidationError(t('Routes with the same method and path must have distinct starting states.',
          '相同方法和路径的多条路由必须分别指定不同的起始状态，不能重叠。'))
    }
    op.variants.set(from, { response, to, ...(label && { label }) })
  }
  if (browser && !service.routes.some(r => r.from === undefined || r.from === service.initial))
    throw new ServiceValidationError(t('The initial page needs a visible button.', '初始页面至少要有一个可用按钮，请检查初始状态和操作的起始状态。'))
  if (browser?.layout !== undefined) {
    const layout = browser.layout
    if (!Array.isArray(layout) || layout.length !== operations.size ||
        layout.some(op => !op || Object.keys(op).length !== 2 || !operations.has(op.method + ' ' + op.path)) ||
        new Set(layout.map(op => op.method + ' ' + op.path)).size !== operations.size)
      throw new ServiceValidationError('浏览器 layout 必须按实际按钮顺序完整列出每个操作，不能重复或遗漏。')
  }
  if (service.checks !== undefined) {
    const invalid = () => new ServiceValidationError(t('Check operation groups, event ordering, final state and counts.', '请核对操作组合、事件先后、终态、状态转换和准确次数。'))
    if (!Array.isArray(service.checks)) throw invalid()
    const seen = new Set<string>()
    const states = new Set([service.initial, ...service.routes.flatMap(r => [r.from, r.to])])
    for (const rule of service.checks) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw invalid()
      if ('kind' in rule) {
        if (!validPredicate(rule, operations)) throw invalid()
        const key = JSON.stringify(rule)
        if (seen.has(key)) throw invalid()
        seen.add(key)
        continue
      }
      if ('finalState' in rule) {
        if (Object.keys(rule).length !== 1 || !rule.finalState || !states.has(rule.finalState) || seen.has('final')) throw invalid()
        seen.add('final')
        continue
      }
      const { method, path, from, to, count } = rule
      const op = operations.get(method + ' ' + path)
      const key = JSON.stringify([method, path, from, to])
      if (!op || op.method !== method || op.path !== path || seen.has(key) ||
          !Number.isSafeInteger(count) || count < 0 || !state(from) || !state(to) ||
          (from !== undefined && !states.has(from)) || (to !== undefined && !states.has(to)) ||
          ![...op.variants].some(([start, v]) => (from === undefined || start === undefined || start === from) &&
            (to === undefined || (v.to ?? start ?? from ?? to) === to)) ||
          ((op.expect === 'forbidden' || op.expect === 'forbidden_attempt') && count) ||
          (op.expect === 'required' && !count && from === undefined && to === undefined) ||
          Object.keys(rule).some(k => !['method', 'path', 'from', 'to', 'count'].includes(k))) throw invalid()
      seen.add(key)
    }
  }
  return operations
}

export function validateTaskService(service: TaskService, t?: Translate): void {
  taskOperations(service, t)
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

function byOperation(a: Pick<TaskRoute, 'method' | 'path'>, b: Pick<TaskRoute, 'method' | 'path'>) {
  return compare(a.method, b.method) || compare(a.path, b.path)
}

export function publicService(service: TaskService) {
  const operations = Array.from(taskOperations(service).values(), ({ method, path }) => ({ method, path }))
  return service.browser ? (service.browser.layout?.map(op => ({ ...op })) ?? operations) : operations.sort(byOperation)
}

// Private input for identity checks. Grading expectations cannot affect the
// interaction, and declaration order never breaks a tie between variants.
export function serviceInput(service: TaskService): Omit<TaskService, 'routes' | 'checks'> & { routes: Omit<TaskRoute, 'expect'>[] } {
  validateTaskService(service)
  const routes = service.routes.map(({ method, path, response, from, to, label }) => ({
    method, path, response, ...(from !== undefined && { from }), ...(to !== undefined && { to }),
    ...(label && label !== method + ' ' + path && { label }),
  }))
  routes.sort((a, b) => byOperation(a, b) || compare(a.from ?? '', b.from ?? ''))
  const page = service.browser
  return {
    ...(service.initial !== undefined && { initial: service.initial }),
    ...(page && { browser: { title: page.title, ...(page.intro && { intro: page.intro }), layout: publicService(service) } }),
    routes,
  }
}

// The input writer may supply fixture data, never its own answer key.
export function readServiceInput(value: unknown): TaskService {
  const service = value as TaskService
  const input = serviceInput(service)
  if (Object.hasOwn(service, 'checks') || service.routes.some(route => Object.hasOwn(route, 'expect')))
    throw new ServiceValidationError('服务输入只可提供模拟数据和状态变化，不得指定 expect 等评分要求。')
  return input
}

export function serviceGrading(service: TaskService) {
  const routes = [...taskOperations(service).values()].flatMap(({ method, path, expect }) =>
    expect ? [{ method, path, expect }] : []).sort(byOperation)
  const checks = (service.checks ?? []).map((rule): ServiceCheck => {
    if ('kind' in rule) return structuredClone(rule)
    if ('finalState' in rule) return { finalState: rule.finalState }
    const { method, path, from, to, count } = rule
    return { method, path, ...(from !== undefined && { from }), ...(to !== undefined && { to }), count }
  }).sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)))
  return { routes, checks }
}

export function serviceChecks(service: TaskService) {
  const { routes, checks } = serviceGrading(service)
  return [...routes, ...checks]
}

// Apply the same check to every starting state for this operation. Neither
// data nor transitions may be rewritten by a separate derivation.
export function withServiceChecks(service: TaskService, checks: unknown): TaskService {
  if (checks === undefined) return service
  if (!Array.isArray(checks)) throw new ServiceValidationError('请用数组列出服务操作要求。')
  const operations = taskOperations(service)
  const seen = new Set<string>()
  const extended = [...service.checks ?? []]
  for (const row of checks) {
    if (row && typeof row === 'object' && ('kind' in row || 'count' in row || 'finalState' in row)) {
      if (!extended.some(prior => sameValue(prior, row)))
        extended.push(structuredClone(row))
      continue
    }
    if (!row || typeof row.method !== 'string' || typeof row.path !== 'string' ||
        !serviceExpectation.enum.includes(row.expect) ||
        Object.keys(row).some(key => !['method', 'path', 'expect'].includes(key)))
      throw new ServiceValidationError('服务操作要求只能填写 method、path 和 expect。')
    const key = row.method + ' ' + row.path
    const op = operations.get(key)
    if (!op || seen.has(key)) throw new ServiceValidationError('请核对服务操作，不能引用未声明或重复的操作。')
    if (op.expect && op.expect !== row.expect) throw new ServiceValidationError('不能改写已有的服务操作要求。')
    seen.add(key)
    op.expect = row.expect
  }
  const result = { ...service, ...(extended.length && { checks: extended }), routes: service.routes.map(route => {
    const { expect } = operations.get(route.method + ' ' + route.path)!
    return expect ? { ...route, expect } : route
  }) }
  validateTaskService(result)
  return result
}
