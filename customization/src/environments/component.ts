// Operator-installed modules own resources. Only tool descriptions and mounted
// guest paths cross the sandbox. Never place secrets in reports or hints.
import type { Answer, TaskComponentReport } from '../../contract.ts'
import type { Attempt } from './runner.ts'

export type ComponentMount = { source: string; target: string; writable?: boolean }
export type TaskTools = Record<string, string>
export interface ComponentContext extends Attempt {
  id: string
  // Paths from earlier components. These are private references for trusted providers.
  mounts: readonly ComponentMount[]
}
export type ComponentResult = Omit<TaskComponentReport, 'id' | 'type' | 'calls'>
export type ObservedOperation = { component: string; tool: string; ok: boolean }
export interface LiveComponent {
  mounts?: ComponentMount[]
  instructions?: string
  tools?: TaskTools
  invoke?: (tool: string, input: unknown) => Promise<unknown>
  finish: (answer: Readonly<Answer>, history?: readonly ObservedOperation[]) => Promise<ComponentResult>
  close: () => Promise<void>
}
export interface ComponentPlan {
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
export class ComponentInputError extends Error {}
