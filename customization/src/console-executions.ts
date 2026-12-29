import type { Answer, FileTask, Run, ServiceEvidence, TaskComponentReport } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import { researchSecret } from './research-privacy.ts'
import { publicServiceEvidence, publicSubmissionFiles, publicTaskReport } from './task-environment-context.ts'
import { publicActivityOperation, publicOperationIds } from './trial-control.ts'
import { checkedRepositoryChange, publicTrialExecutions, publicTrialSubmission } from './trial-files.ts'
import { installedEvidence } from './delivery-observations.ts'

// Keep fingerprints and the existing download format alongside public measurements. Never
// serialize an entire provider object, test definition or tool transcript.
function componentDetails({ type, details }: TaskComponentReport) {
  if (!details) return
  const result: Record<string, unknown> = {}
  const digest = (field: string) => {
    const value = details[field]
    if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) result[field] = value
  }
  digest('resetDigest')
  if (type === 'repository') {
    if (typeof details.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(details.commit))
      result.commit = details.commit
    digest('baseDigest')
    digest('finalDigest')
    if (Array.isArray(details.changes)) {
      try {
        result.changes = details.changes.map(item => checkedRepositoryChange(item).change)
      } catch {
        // Never offer a partial or unverified changeset for download.
      }
    }
  } else if (type === 'simulation') {
    digest('actionDigest')
    digest('observationDigest')
  }
  if (Object.keys(result).length) return result
}

function consoleService(service: ServiceEvidence): ServiceEvidence {
  const { calls, state, browser } = publicServiceEvidence(service)
  const recorded = service.browser
  return {
    calls, state,
    ...(browser && recorded && { browser: {
      driver: recorded.driver, chromium: recorded.chromium,
      actions: browser.actions.map((action, i) => ({ ...action, pageDigest: recorded.actions[i].pageDigest })),
    } }),
  }
}

// Rebuild case calls from the same projection used for the agent's observations.
export function consoleAnswer(answer: Answer, task?: FileTask): Answer {
  const {
    service, environment: source, artifacts: _files, artifactEncodings: _encodings,
    extraArtifactCount: _extra, ...fields
  } = answer
  const visible = {
    ...fields,
    ...publicSubmissionFiles(answer, task),
    ...(service && { service: consoleService(service) }),
  }
  if (!source) return visible
  const report = publicTaskReport(source)
  return {
    ...visible,
    environment: {
      id: report.id,
      digest: source.digest,
      components: report.components.map((component, i) => {
        const { calls } = source.components[i]
        const details = componentDetails(source.components[i])
        return {
          ...component,
          calls: component.calls.map((call, index) => ({ ...call, digest: calls[index].digest })),
          ...(details && { details }),
        }
      }),
    },
  }
}

export function consoleExecutions(run: Run, full: boolean, sealed: Set<string>) {
  const trials = publicTrialExecutions(run).filter(ticket => !sealed.has(ticket.id))
  const ids = new Set(trials.map(e => e.id))
  const visible = run.executionHistory?.filter(e => !sealed.has(e.id) &&
    (e.scope === 'development' ? ids.has(e.id) : full || e.scope !== 'validation'))
  const spans = publicOperationIds(run, trials)
  const observed = new Map<string, NonNullable<Execution['trialOperations']>>()
  // Preserve event positions when filtering operations outside the visible trial spans.
  const activities = (run.activities ?? []).map(event => {
    if (!event.trace) return event
    const { operation, tool, ...trace } = event.trace
    if (!operation && !(trace.work === 'answer' && tool?.includes('.'))) return event
    const parent = trace.parentId
    if (!parent || !spans.has(parent) || !tool)
      return { ...event, trace, text: '执行任务环境操作' }
    if (!operation) return event
    const projected = publicActivityOperation(operation)
    const calls = observed.get(parent) ?? []
    calls.push({ ...projected, tool })
    observed.set(parent, calls)
    return { ...event, trace: { ...trace, tool, operation: projected } }
  })
  const installed = installedEvidence(run)
  const status = (entry: Execution, verified: boolean): Execution['trialSubmission'] =>
    verified ? 'verified' : entry.status === 'completed' || entry.status === 'reused' ? 'unverified' : 'not_submitted'
  const executionHistory = visible?.map((entry): Execution => {
    const {
      unconfirmed: _files, late: _late, trialOperations: _calls, trialEvidence: _saved,
      trialSubmission: _status, trace: raw, ...receipt
    } = entry
    // Only the permission-checked trial reader can return raw diagnostics.
    // Both the console and downloadable reports use this projection.
    let trace
    if (raw) {
      const { stderr: _stderr, ...summary } = raw
      trace = { ...summary, calls: raw.calls.map(({ request: _request, output: _output, ...call }) => call) }
    }
    if (entry.scope === 'installation') {
      return {
        ...receipt,
        trialSubmission: status(entry, !!installed?.verified(entry)),
        ...(trace && { trace }),
      }
    }
    if (entry.scope !== 'development') return receipt
    const submission = publicTrialSubmission(run, entry)
    const environment = submission?.submitted.environment
    const context = submission?.context
    const service = submission?.submitted.service
    const calls = !environment && entry.operationId && observed.get(entry.operationId)
    return {
      ...receipt,
      ...(receipt.retryOf && !ids.has(receipt.retryOf) && { retryOf: undefined }),
      ...(trace && { trace }),
      ...(calls && { trialOperations: calls }),
      trialSubmission: status(entry, !!submission),
      ...(submission && {
        trialEvidence: {
          ...(context && { context: {
            task: context.task, inputs: context.inputs, outputs: context.outputs,
            components: context.components, localResponses: context.localResponses, scope: context.scope,
          } }),
          manifest: submission.manifest, missing: submission.missing,
          ...(submission.collection?.open && { open: true }),
          ...(submission.collection?.unavailable && { collectionUnavailable: true }),
          ...(submission.collection?.omissions && { artifactOmissions: submission.collection.omissions }),
          ...(submission.extraArtifactCount && { extraArtifactCount: submission.extraArtifactCount }),
          ...(service && { service: publicServiceEvidence(service) }),
          ...(environment && { taskEnvironment: publicTaskReport(environment) }),
        },
      }),
    }
  })
  const trialJobs = run.trialJobs?.map(({ id, tool, stepId, startedAt, endedAt, status, summary, executions, cursor }) => ({
    id, tool, cursor, stepId, startedAt, endedAt, status,
    ...(summary && !researchSecret(summary) && { summary }),
    executions: executions.filter(id => ids.has(id)),
  }))
  const steps = run.steps?.map(step => {
    if (!step.trialExecution || ids.has(step.trialExecution)) return step
    const { trialExecution: _hidden, ...rest } = step
    return rest
  })
  return { activities, executionHistory, trialJobs, steps }
}
