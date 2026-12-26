import { createHash } from 'node:crypto'
import type { DeploymentComparison } from './delivery-contract.ts'
import type { Run } from '../contract.ts'
import type { Runtime } from './config.ts'
import { resolveRunAuthority, type AuthorityRecords } from './controls.ts'
import { applyDeliveryEvidence, deliveryEvidenceStatus } from './delivery-attempt.ts'
import { deliveryEvaluation, summarizeChoicesForEvaluation, type DeliveryEvaluation } from './delivery-field.ts'
import { environmentDigest } from './execution.ts'
import { selectionFor } from './field/choice-contract.ts'
import { actorWires } from './harness.ts'
import type { OperationPermissions, ProjectedOpinion } from './material-groups.ts'
import {
  computeOperationPermissions,
  isSameDeploymentRun,
  projectRunOpinions,
  type OpinionProjection,
} from './opinions.ts'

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
      currentHarnessVersion = availableVersions[0]
    }
  }

  // Never copy run.actorWireApi into current.wire when runtime.actor.wireApi is unset
  // on a multi-wire harness, which would silently hide wireApi drift.
  const currentWire =
    runtime.actor.wireApi ??
    statusHarness?.wireApis?.[0] ??
    (supportedWires.length === 1 ? supportedWires[0] : undefined)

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
    (tested.wire && currentWire && tested.wire !== currentWire) ||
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
    ...(environment && { environment }),
    ...(sameDeploy && { sameDeployment: true }),
    status,
  }
}

function applyLiveProjectionToEvaluation(
  base: DeliveryEvaluation,
  run: Run,
  projected: OpinionProjection,
  records?: AuthorityRecords,
): DeliveryEvaluation {
  if (projected.choices) {
    const summary = summarizeChoicesForEvaluation(projected.choices)
    const next: DeliveryEvaluation = {
      ...base,
      reuse: summary.reuse,
      replacement: summary.replacement,
    }
    if (summary.originalReuse) next.originalReuse = summary.originalReuse
    else delete next.originalReuse
    if (summary.reuseChoices) next.reuseChoices = summary.reuseChoices
    else delete next.reuseChoices
    if (summary.replacementChoices) next.replacementChoices = summary.replacementChoices
    else delete next.replacementChoices
    if (summary.reviewedPairs) next.reviewedPairs = summary.reviewedPairs
    else delete next.reviewedPairs
    return next
  }

  // Fallback when field.report.choices is absent: reflect live facts directly on base.
  const value: DeliveryEvaluation = { ...base }
  const sameDeploy = isSameDeploymentRun(run, records)
  const authority = resolveRunAuthority(run, records)
  const deliveryStatus = deliveryEvidenceStatus(run.delivery)
  const deliveryFailed = deliveryStatus?.kind === 'counterevidence' || deliveryStatus?.kind === 'failed'
  const candidateRestricted = Boolean(
    projected.supplementRestriction ||
      authority.revokedBlocks.length ||
      run.regradeSuspension ||
      deliveryFailed,
  )
  if (sameDeploy) {
    value.replacement = 'undecided'
    delete value.reviewedPairs
    if (value.replacementChoices) {
      value.replacementChoices = value.replacementChoices.map((item) => ({
        ...item,
        validity: 'invalidated',
        validityReason: '两侧实际部署相同，重复作答不能声称测出了换版收益。',
      }))
    }
  }
  if (candidateRestricted) {
    const reason =
      projected.supplementRestriction?.reason ??
      authority.revokedBlocks[0]?.reason ??
      run.regradeSuspension?.reason ??
      (deliveryFailed ? deliveryStatus.reason : undefined)
    if (value.reuse !== 'avoid') value.reuse = 'undecided'
    if (value.replacement !== 'retain') {
      value.replacement = 'undecided'
      delete value.reviewedPairs
    }
    if (value.reuseChoices) {
      value.reuseChoices = value.reuseChoices.map((item) =>
        item.side === 'candidate' && item.action !== 'avoid'
          ? {
              ...item,
              validity: run.regradeSuspension ? 'pending_review' : 'invalidated',
              validityReason: reason ?? '候选版建议已失效或待复核。',
            }
          : item,
      )
    }
    if (value.replacementChoices) {
      value.replacementChoices = value.replacementChoices.map((item) =>
        item.action !== 'retain'
          ? {
              ...item,
              validity: run.regradeSuspension ? 'pending_review' : 'invalidated',
              validityReason: reason ?? '候选版换版建议已失效或待复核。',
            }
          : item,
      )
    }
  } else if (
    (projected.businessDecision ?? projected.decision) === 'no_selection' &&
    (value.replacement === 'replace' || value.replacement === 'split')
  ) {
    value.replacement = 'undecided'
    delete value.reviewedPairs
  }
  return value
}

export function runDeliveryEvaluation(
  run: Run,
  records?: AuthorityRecords,
  runtime?: Runtime,
): DeliveryEvaluation | undefined {
  const stored = run.delivery?.assessment
  if (!stored || !('checked' in stored) || !stored.fieldResults) return
  const deliveryStatus = deliveryEvidenceStatus(run.delivery)
  const effective =
    deliveryStatus?.kind === 'counterevidence' || deliveryStatus?.kind === 'failed'
      ? applyDeliveryEvidence(run, stored)
      : stored
  const projected = projectRunOpinions(run, records, runtime, { reader: 'delivery' })
  const effectiveForEval =
    projected.choices && effective.fieldResults
      ? {
          ...effective,
          decision: selectionFor(projected.choices),
          fieldResults: { ...effective.fieldResults, choices: projected.choices },
        }
      : effective
  const base = deliveryEvaluation(effectiveForEval)
  if (!base) return
  return applyLiveProjectionToEvaluation(base, run, projected, records)
}

export function installedEvaluation(
  run: Run,
  runtime: Runtime,
  evaluation?: DeliveryEvaluation,
  records?: AuthorityRecords,
): DeliveryEvaluation | undefined {
  const projected = projectRunOpinions(run, records, runtime, { reader: 'delivery' })
  const base = evaluation
    ? applyLiveProjectionToEvaluation(evaluation, run, projected, records)
    : runDeliveryEvaluation(run, records, runtime)
  if (!base) return
  const { status } = deploymentComparison(run, runtime, records)
  return status === 'same' ? base : { ...base, historical: status }
}

export type RunDeliveryState = {
  comparison: DeploymentComparison
  decision?: Run['decision']
  opinions: ProjectedOpinion[]
  operationPermissions: OperationPermissions
  limitations: string[]
  supplementRestriction?: NonNullable<Run['delivery']>['supplementRestriction']
  evaluation?: DeliveryEvaluation
}

// Unified delivery-reader projection supporting ALL completed runs
// (including non-deliveryReview, no-package, and bare runs without fieldResults).
export function runDeliveryState(
  run: Run,
  runtime: Runtime,
  records?: AuthorityRecords,
): RunDeliveryState {
  const projected = projectRunOpinions(run, records, runtime, { reader: 'delivery' })
  const comparison = deploymentComparison(run, runtime, records)
  const operationPermissions = computeOperationPermissions(run, records)
  const evaluation = installedEvaluation(run, runtime, undefined, records)
  return {
    comparison,
    decision: projected.decision,
    opinions: projected.opinions,
    operationPermissions,
    limitations: projected.limitations,
    ...(projected.supplementRestriction && { supplementRestriction: projected.supplementRestriction }),
    ...(evaluation && { evaluation }),
  }
}
