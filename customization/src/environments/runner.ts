import { EnvironmentEngine, type ExecutionSession } from './engine.ts'
import {
  EnvironmentIntegrityError, EnvironmentPending, EnvironmentStopped,
  type EvidenceManifest, type InstanceRequest, type WorkspaceReceipt,
} from './protocol.ts'

export interface Attempt {
  root: string
  projectId: string
  operationId: string
  attemptId: string
  version: string
  signal?: AbortSignal
  // Host-only check at the instant a provider declares a persistent write.
  canWrite?: () => boolean
  ttlMs?: number
}

export interface EnvironmentResult<T> {
  result: T
  receipt: WorkspaceReceipt
  evidence: EvidenceManifest<T>
}

function finish<T>(engine: EnvironmentEngine, operationId: string): EnvironmentResult<T> {
  const status = engine.lookup(operationId)
  if (!status?.seal) throw new EnvironmentPending()
  const evidence = engine.collect<T>(status.seal)
  const receipt = { ...status.seal, ...engine.close(operationId) }
  if (evidence.reason !== 'completed' && evidence.reason !== 'environment')
    throw new EnvironmentStopped()
  return { result: evidence.result, receipt, evidence }
}

export function readEvidence<T = unknown>(root: string, projectId: string, receipt: WorkspaceReceipt) {
  const engine = new EnvironmentEngine(root, projectId)
  try {
    return engine.read<T>(receipt)
  } finally {
    engine.dispose()
  }
}

export function recoverEnvironment<T = unknown>(root: string, projectId: string, operationId: string) {
  const engine = new EnvironmentEngine(root, projectId)
  try {
    if (!engine.lookup(operationId)) return undefined
    return finish<T>(engine, operationId)
  } finally {
    engine.dispose()
  }
}

// The callback is a trusted adapter, never the target harness itself. Record
// dispatch before entering it. An interrupted callback may have done external
// work; another process may collect a seal but must not repeat that dispatch.
export async function runEnvironment<T>(
  request: Attempt & InstanceRequest,
  run: (session: ExecutionSession) => T | Promise<T>,
): Promise<EnvironmentResult<T>> {
  const { root, projectId, operationId, signal } = request
  const engine = new EnvironmentEngine(root, projectId)
  try {
    engine.start(operationId, request)
    const status = engine.lookup(operationId)
    if (!status) throw new EnvironmentIntegrityError()
    if (!status.seal) {
      signal?.throwIfAborted()
      const session = engine.claim(operationId, { ttlMs: request.ttlMs, dispatch: true })
      let result: T
      try {
        result = await run(session)
      } catch (error) {
        if (error instanceof EnvironmentPending) throw error
        // Preserve the adapter's typed failure (including unconfirmed files).
        // An unavailable journal still leaves the dispatch marker in place.
        try {
          const reason = signal?.aborted ? 'cancelled' : 'failed'
          const seal = session.seal(reason, null, { unresolved: ['dispatch'] })
          engine.collect(seal)
          engine.close(operationId)
        } catch {
          // Recovery will consult the last committed transition.
        }
        throw error
      }
      // An authoritative completion already obtained wins a concurrent
      // cancellation. The outer workflow decides whether to adopt it.
      session.seal('completed', result)
    }
    return finish<T>(engine, operationId)
  } finally {
    engine.dispose()
  }
}
