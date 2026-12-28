// Operator-installed modules own resources. Only tool descriptions and mounted
// guest paths cross the sandbox. Never place secrets in reports or hints.
import type { Answer, OperationFacts, TaskComponentReport } from '../../contract.ts'
import type { Attempt } from './runner.ts'
import { privateContent } from '../planner-data.ts'

export type ComponentMount = { source: string; target: string; writable?: boolean; runtimeDigest?: string }
export type TaskTools = Record<string, string>
// The broker emits only bounded metadata. A site's HTTP acknowledgement
// says nothing about business acceptance or the state of its ledger.
export interface WebExchange {
  request: number
  phase: 'opening' | 'acting' | 'checking'
  stage: 'attempted' | 'dispatched' | 'rejected' | 'accepted' | 'unknown'
  method: string
  path?: string
  status?: number
  reason?: 'policy_denied' | 'http_rejected' | 'http_error' | 'response_lost' | 'http_response' |
    'local_asset' | 'redirect' | 'response_denied'
}
export interface WebObserverBoundary {
  stage: 'opened' | 'closed' | 'interrupted'
}
export interface ComponentContext extends Attempt {
  id: string
  // Paths from earlier components. These are private references for trusted providers.
  mounts: readonly ComponentMount[]
  // Called before a business write leaves the host. No URL or form payload.
  beforeWrite?: (claim?: () => void) => () => void
  observeWeb?: (event: WebExchange | WebObserverBoundary) => void
}
export type ComponentResult = Omit<TaskComponentReport, 'id' | 'type' | 'calls' | 'verifies'>
export type ObservedOperation = { component: string; tool: string; ok: boolean; facts?: OperationFacts }
export interface LiveComponent {
  mounts?: ComponentMount[]
  instructions?: string
  tools?: TaskTools
  invoke?: (tool: string, input: unknown) => Promise<unknown>
  // Only publish verified, non-sensitive facts. Never echo actor-supplied
  // status, server payloads, arbitrary error messages or dynamic paths.
  facts?: (tool: string, result: unknown) => OperationFacts | undefined
  finish: (answer: Readonly<Answer>, history?: readonly ObservedOperation[]) => Promise<ComponentResult>
  close: () => Promise<void>
}
export interface ComponentPlan {
  // Declare what a successful check establishes, before seeing an answer.
  verifies?: TaskComponentReport['verifies']
  // Recomputed before launch. Include hashes of external inputs, never credentials.
  identity: unknown
  // Checked against the public task before spending a model request.
  requiredOutputs?: string[]
  checkTools?: (available: ReadonlySet<string>) => void
  open: (context: ComponentContext) => Promise<LiveComponent>
}
export type TaskProvider = (config: Record<string, unknown>) => ComponentPlan

// Explicitly recoverable, safe to show to the actor. An unexpected exception
// could mean a committed write with a lost acknowledgement.
export class ComponentInputError extends Error {
  readonly facts?: OperationFacts
  constructor(message: string, facts?: OperationFacts) {
    super(message)
    this.facts = facts
  }
}

const reasons = new Set([
  'invalid_input', 'tool_error', 'policy_denied', 'control_unavailable', 'session_restored',
  'http_rejected', 'http_error', 'response_lost', 'write_unverified', 'no_receipt',
  'receipt_confirmed', 'receipt_rejected', 'receipt_pending',
  'command_failed', 'command_timeout', 'command_output_limit', 'command_signalled',
])

function publicPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 256 && /^\/[\w.~/-]*$/.test(path) &&
    !/\/\/|\/\.|^\/(?:home|root|mnt|tmp|etc|Users|var\/lib)\//.test(path) &&
    !/\/(?:token|secret|password|credential|bearer|api[_-]?key)\//i.test(path) && !privateContent(path)
}

// Apply the same projection at collection and when reading historical reports.
// A path must already have been approved by the provider. Exclude URLs, query
// strings, escaped segments, traversal and credential-like values here too.
export function publicOperationFacts(value: unknown, tools?: TaskTools): OperationFacts | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { httpStatus, path, effect, reason, recovery } = value as OperationFacts
  const facts: OperationFacts = {}
  const { controls, target, outputBytes } = value as OperationFacts
  if (typeof target === 'number' && Number.isSafeInteger(target) && target > 0) facts.target = target
  if (typeof outputBytes === 'number' && Number.isSafeInteger(outputBytes) && outputBytes >= 0) facts.outputBytes = outputBytes
  if (Array.isArray(controls) && controls.every(c => c && Number.isSafeInteger(c.id) && c.id > 0 &&
      typeof c.enabled === 'boolean' && typeof c.writable === 'boolean'))
    facts.controls = controls.map(({ id, enabled, writable, checked }) => ({
      id, enabled, writable, ...(typeof checked === 'boolean' && { checked }),
    }))
  if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599)
    facts.httpStatus = httpStatus
  if (publicPath(path)) facts.path = path
  if (effect && ['confirmed', 'rejected', 'unknown', 'none', 'blocked'].includes(effect)) facts.effect = effect
  if (reason && reasons.has(reason)) facts.reason = reason
  if (Array.isArray(recovery)) {
    const names = recovery.filter(name => typeof name === 'string' && /^[a-z][a-z0-9_-]*$/.test(name) && !privateContent(name) &&
      (!tools || Object.hasOwn(tools, name)))
    if (names.length) facts.recovery = [...new Set(names)]
  }
  if (Object.keys(facts).length) return facts
}
