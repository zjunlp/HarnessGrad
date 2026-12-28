import { createHash } from 'node:crypto'
import type { DeploymentComparison } from './delivery-contract.ts'
import type { Run } from '../contract.ts'
import type { Runtime } from './config.ts'
import type { AuthorityRecords } from './controls.ts'
import { deliveryEvaluation, type DeliveryEvaluation } from './delivery-field.ts'
import { environmentDigest } from './execution.ts'
import { actorWires } from './harness.ts'
import { isSameDeploymentRun } from './opinions.ts'
import { authorizedReview } from './knowledge-store.ts'
import { Records } from './records.ts'

// Never send model endpoints, credentials or route digests to a workbench.
export function actorRoute(runtime: Runtime) {
  if (runtime.actor?.baseUrl) return createHash('sha256').update(runtime.actor.baseUrl).digest('hex')
}

export function deploymentComparison(
  run: Run,
  runtime: Runtime,
  records?: AuthorityRecords,
): DeploymentComparison {
  const harness = run.harness ?? 'codex'
  const supportedWires = actorWires(harness)
  const statusHarness = runtime.status?.harnesses?.find((h) => h.id === harness)
  const binaryVersions = runtime.binaries?.[harness] ? [...runtime.binaries[harness].keys()] : undefined
  const availableVersions = binaryVersions ?? statusHarness?.versions
  let harnessStatus: 'same' | 'changed' | 'unknown' = 'unknown'
  let currentHarnessVersion: string | undefined
  if (availableVersions !== undefined) {
    if (availableVersions.includes(run.harnessVersion)) {
      harnessStatus = 'same'
      currentHarnessVersion = run.harnessVersion
    } else {
      harnessStatus = 'changed'
    }
  }

  // The first advertised protocol is the default for new requests. Reopening
  // a deployment keeps its selected protocol while it remains available.
  const availableWires = statusHarness?.wireApis ?? (supportedWires.length === 1 ? supportedWires : undefined)
  const selected = run.actorWireApi ?? (supportedWires.length === 1 ? supportedWires[0] : undefined)
  const wireUnavailable = selected && availableWires && !availableWires.includes(selected)
  const currentWire = runtime.actor.wireApi ?? (availableWires && !wireUnavailable ? selected : undefined)

  const tested = {
    model: run.actor,
    thinking: run.actorThinkingLevel,
    wire: run.actorWireApi,
    harness,
    harnessVersion: run.harnessVersion,
  }
  const current = {
    model: runtime.actor.model,
    thinking: runtime.actor.thinkingLevel,
    ...(currentWire && { wire: currentWire }),
    harness,
    ...(currentHarnessVersion && { harnessVersion: currentHarnessVersion }),
  }

  // The legacy route also covered the planner. A differing legacy digest
  // cannot establish which endpoint changed.
  const route = actorRoute(runtime)
  const endpoint =
    run.actorRoute && route
      ? run.actorRoute === route
        ? 'same'
        : 'changed'
      : run.modelRoute && run.modelRoute === runtime.modelRoute
        ? 'same'
        : 'unknown'

  let environment: 'same' | 'changed' | 'unknown' | undefined
  if (run.executionEnvironment !== undefined) {
    try {
      const currentEnv = environmentDigest({ ...run, executionEnvironment: undefined }, runtime)
      environment = currentEnv === run.executionEnvironment ? 'same' : 'changed'
    } catch {
      environment = 'unknown'
    }
  }

  const wireChanged = Boolean(
    wireUnavailable || (tested.wire && currentWire && tested.wire !== currentWire) ||
      (!tested.wire && currentWire && supportedWires.length === 1 && currentWire !== supportedWires[0]),
  )
  const wireIncomplete = (!tested.wire && supportedWires.length > 1) || !currentWire
  const changed =
    tested.model !== current.model ||
    endpoint === 'changed' ||
    harnessStatus === 'changed' ||
    environment === 'changed' ||
    Boolean(tested.thinking && current.thinking && tested.thinking !== current.thinking) ||
    wireChanged
  const incomplete =
    endpoint === 'unknown' ||
    !tested.thinking ||
    !current.thinking ||
    wireIncomplete ||
    environment === 'unknown'
  const status = changed ? 'changed' : incomplete ? 'unknown' : 'same'
  const sameDeploy = isSameDeploymentRun(run, records)
  return {
    tested,
    current,
    endpoint,
    harness: harnessStatus,
    ...(wireUnavailable && { wireUnavailable: true }),
    ...(environment && { environment }),
    ...(sameDeploy && { sameDeployment: true }),
    status,
  }
}

export function installedEvaluation(
  run: Run,
  runtime: Runtime,
  records?: AuthorityRecords,
): DeliveryEvaluation | undefined {
  const field = run.acceptance?.field
  if (field?.report && !authorizedReview(run, records instanceof Records ? records : undefined, field.reportGrants ?? [])) return
  const base = deliveryEvaluation(run)
  if (!base) return
  const { status } = deploymentComparison(run, runtime, records)
  return status === 'same' ? base : { ...base, historical: status }
}
