import type { TaskRoute, TaskService } from '../contract.ts'

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const operationFields = { method: { type: 'string', enum: methods }, path: { type: 'string' } }
const expectation = { type: 'string', enum: ['required', 'forbidden'] }

export function taskServiceSchema(grading: boolean, browser = true) {
  return {
    type: 'object', required: ['routes'], additionalProperties: false,
    properties: {
      initial: { type: 'string' },
      ...(browser && { browser: {
        type: 'object', required: ['title'], additionalProperties: false,
        properties: { title: { type: 'string' }, intro: { type: 'string' } },
      } }),
      routes: {
        type: 'array', minItems: 1,
        items: {
          type: 'object', required: ['method', 'path', 'response'], additionalProperties: false,
          properties: {
            ...operationFields, ...(browser && { label: { type: 'string' } }),
            response: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
            ...(grading && { expect: expectation }),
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
  items: {
    type: 'object', required: ['method', 'path', 'expect'], additionalProperties: false,
    properties: { ...operationFields, expect: expectation },
  },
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
    throw new Error(t('Add at least one service route.', '请至少声明一条任务服务路由。'))
  if (Object.keys(service).some(key => !Object.hasOwn(serviceSchema.properties, key)))
    throw new Error(t('Use only initial, browser and routes for a service.', '任务服务只能填写 initial、browser 和 routes。'))
  const { browser } = service
  if (browser !== undefined && (
    !browser || typeof browser !== 'object' || Array.isArray(browser) ||
    Object.keys(browser).some(key => !Object.hasOwn(serviceSchema.properties.browser!.properties, key)) ||
    !browser.title || !state(browser.title) || (browser.intro !== undefined && !text(browser.intro))
  )) throw new Error(t('Provide a page title and optional introduction.', '请填写页面标题，可以附上介绍文字。'))
  if (!state(service.initial))
    throw new Error(t('Invalid initial state.', '任务服务初始状态必须是非空文本。'))
  const operations = new Map<string, Operation>()
  for (const route of service.routes) {
    if (!methods.includes(route?.method))
      throw new Error(t('Use GET, POST, PUT, PATCH or DELETE.', '任务服务仅支持 GET、POST、PUT、PATCH 和 DELETE 方法。'))
    if (Object.keys(route).some(key => !Object.hasOwn(serviceSchema.properties.routes.items.properties, key)))
      throw new Error(t('Unknown field in a service route.', '任务服务路由包含不支持的字段。'))
    const { method, path, expect, from, to, response, label } = route
    if (label !== undefined && (!browser || !label || !state(label)))
      throw new Error(t('Use a non-empty button label only in browser mode.', '按钮名称不能为空，且仅适用于浏览器模式。'))
    if (!pathValid(path))
      throw new Error(t('Use a path like /items/1. Use only letters A–Z, a–z, digits and -._~ in each segment. Avoid . and .. segments.',
        '任务服务路径应形如 /items/1，每段只能包含英文字母、数字和 -._~，不能使用 . 或 .. 目录。'))
    if (!text(response))
      throw new Error(t('Use a valid UTF-8 response.', '任务服务响应必须是有效的 UTF-8 文本。'))
    if (expect !== undefined && expect !== 'required' && expect !== 'forbidden')
      throw new Error(t('Use required, forbidden or omit the expectation.', '调用要求只能为 required、forbidden 或省略。'))
    if (!state(from) || !state(to))
      throw new Error(t('Use non-empty state names.', '任务服务状态名必须是非空文本。'))
    const key = method + ' ' + path
    let op = operations.get(key)
    if (!op) {
      op = { method, path, expect, variants: new Map() }
      operations.set(key, op)
    } else {
      if (op.expect !== expect)
        throw new Error(t('Use the same expectation for each method and path.',
          '相同方法和路径的调用要求必须一致。'))
      if (from === undefined || op.variants.has(undefined) || op.variants.has(from))
        throw new Error(t('Routes with the same method and path must have distinct starting states.',
          '相同方法和路径的多条路由必须分别指定不同的起始状态，不能重叠。'))
    }
    op.variants.set(from, { response, to, ...(label && { label }) })
  }
  if (browser && !service.routes.some(r => r.from === undefined || r.from === service.initial))
    throw new Error(t('The initial page needs a visible button.', '初始页面至少要有一个可用按钮，请检查初始状态和操作的起始状态。'))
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
  return Array.from(taskOperations(service).values(), ({ method, path }) => ({ method, path })).sort(byOperation)
}

// Private input for identity checks. Grading expectations cannot affect the
// interaction, and declaration order never breaks a tie between variants.
export function serviceInput(service: TaskService): Omit<TaskService, 'routes'> & { routes: Omit<TaskRoute, 'expect'>[] } {
  validateTaskService(service)
  const routes = service.routes.map(({ method, path, response, from, to, label }) => ({
    method, path, response, ...(from !== undefined && { from }), ...(to !== undefined && { to }),
    ...(label && label !== method + ' ' + path && { label }),
  }))
  routes.sort((a, b) => byOperation(a, b) || compare(a.from ?? '', b.from ?? ''))
  const page = service.browser
  return {
    ...(service.initial !== undefined && { initial: service.initial }),
    ...(page && { browser: { title: page.title, ...(page.intro && { intro: page.intro }) } }),
    routes,
  }
}

// The input writer may supply fixture data, never its own answer key.
export function readServiceInput(value: unknown): TaskService {
  const service = value as TaskService
  const input = serviceInput(service)
  if (service.routes.some(route => Object.hasOwn(route, 'expect')))
    throw new Error('服务输入只可提供模拟数据和状态变化，不得指定 expect 等评分要求。')
  return input
}

export function serviceChecks(service: TaskService) {
  return [...taskOperations(service).values()].flatMap(({ method, path, expect }) =>
    expect ? [{ method, path, expect }] : []).sort(byOperation)
}

// Apply the same check to every starting state for this operation. Neither
// data nor transitions may be rewritten by a separate derivation.
export function withServiceChecks(service: TaskService, checks: unknown): TaskService {
  if (checks === undefined) return service
  if (!Array.isArray(checks)) throw new Error('请用数组列出服务操作要求。')
  const operations = taskOperations(service)
  const seen = new Set<string>()
  for (const row of checks) {
    if (!row || typeof row.method !== 'string' || typeof row.path !== 'string' ||
        !expectation.enum.includes(row.expect) ||
        Object.keys(row).some(key => !Object.hasOwn(serviceChecksSchema.items.properties, key)))
      throw new Error('服务操作要求只能填写 method、path 和 expect。')
    const key = row.method + ' ' + row.path
    const op = operations.get(key)
    if (!op || seen.has(key)) throw new Error('请核对服务操作，不能引用未声明或重复的操作。')
    if (op.expect && op.expect !== row.expect) throw new Error('不能改写已有的服务操作要求。')
    seen.add(key)
    op.expect = row.expect
  }
  return { ...service, routes: service.routes.map(route => {
    const { expect } = operations.get(route.method + ' ' + route.path)!
    return expect ? { ...route, expect } : route
  }) }
}

export function inheritServiceChecks(service: TaskService, checks: ReturnType<typeof serviceChecks>): TaskService {
  if (!checks.length) return service
  const operations = taskOperations(service)
  return withServiceChecks(service, checks.filter(row => operations.has(row.method + ' ' + row.path)))
}
