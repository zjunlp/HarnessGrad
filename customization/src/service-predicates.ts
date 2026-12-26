import type { ServiceEvent, ServicePredicate, ServiceTarget } from '../contract.ts'

const target = { type: 'object', additionalProperties: false, required: ['method', 'path'], properties: {
  method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string' },
} }
const targets = { type: 'array', minItems: 1, items: target }
const event = { type: 'string', enum: ['attempt', 'success'] }
export const predicateSchemas = [
  { type: 'object', additionalProperties: false, required: ['kind', 'operations', 'event'], properties: {
    kind: { enum: ['all', 'any'] }, operations: targets, event,
  } },
  { type: 'object', additionalProperties: false, required: ['kind', 'first', 'then', 'firstEvent', 'thenEvent'], properties: {
    kind: { const: 'before' }, first: targets, then: targets, firstEvent: event, thenEvent: event,
    firstMatch: { enum: ['all', 'any'] },
  } },
  { type: 'object', additionalProperties: false, required: ['kind', 'operation', 'event', 'count'], properties: {
    kind: { const: 'count' }, operation: target, event, count: { type: 'integer', minimum: 0 },
  } },
]
export const operationKey = (op: ServiceTarget) => op.method + ' ' + op.path

export function validPredicate(value: ServicePredicate, operations: ReadonlyMap<string, unknown>): boolean {
  const known = (op: ServiceTarget) => !!op && Object.keys(op).length === 2 && operations.has(operationKey(op))
  const list = (xs: ServiceTarget[]) => Array.isArray(xs) && xs.length > 0 && xs.every(known) &&
    new Set(xs.map(operationKey)).size === xs.length
  const kind = (x: unknown) => x === 'attempt' || x === 'success'
  const fields = (xs: string[]) => Object.keys(value).every(k => xs.includes(k))
  if (value.kind === 'all' || value.kind === 'any')
    return fields(['kind', 'operations', 'event']) && list(value.operations) && kind(value.event)
  if (value.kind === 'count') return fields(['kind', 'operation', 'event', 'count']) && known(value.operation) &&
    kind(value.event) && Number.isSafeInteger(value.count) && value.count >= 0
  return value.kind === 'before' && fields(['kind', 'first', 'then', 'firstEvent', 'thenEvent', 'firstMatch']) &&
    list(value.first) && list(value.then) && kind(value.firstEvent) && kind(value.thenEvent) &&
    (value.firstMatch === undefined || value.firstMatch === 'all' || value.firstMatch === 'any')
}

// Every consequent needs earlier prerequisites. This does not require a
// consequent to occur; express existence separately with all/any/count.
export function evaluatePredicate(rule: ServicePredicate, events: ServiceEvent[]): boolean {
  const matching = (op: ServiceTarget, kind: 'attempt' | 'success') => events.filter(e =>
    operationKey(e) === operationKey(op) && e.event === kind)
  if (rule.kind === 'count') return matching(rule.operation, rule.event).length === rule.count
  if (rule.kind === 'all' || rule.kind === 'any') {
    const results = rule.operations.map(op => matching(op, rule.event).length > 0)
    return rule.kind === 'all' ? results.every(Boolean) : results.some(Boolean)
  }
  if (rule.kind !== 'before') return false
  return rule.then.flatMap(op => matching(op, rule.thenEvent)).every(after => {
    const results = rule.first.map(op => matching(op, rule.firstEvent).some(before => before.sequence < after.sequence))
    return rule.firstMatch === 'any' ? results.some(Boolean) : results.every(Boolean)
  })
}
