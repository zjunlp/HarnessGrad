import type { Progress } from '../activity.ts'
import { checkComponentHistory, withComponents } from './composition.ts'
import { checkEnvironmentOutputs, type EnvironmentPlan } from './catalog.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Answer, ServiceEvidence, ServiceEvent, TaskService } from '../../contract.ts'
import { publicService, serviceInput } from '../service-contract.ts'
import { withTaskService } from './task-service.ts'
import { originalHistory } from './interaction-journal.ts'
import { validateFileTask, type ActorFiles } from '../file-task.ts'
import {
  EnvironmentIntegrityError, EnvironmentStopped, type EvidenceManifest, type Manifest, type WorkspaceReceipt,
} from './protocol.ts'
import { readEvidence, recoverEnvironment, runEnvironment, type Attempt } from './runner.ts'
import { requestIdentity } from './engine.ts'
import { sha256 } from './store.ts'

export const workspaceManifest = {
  id: 'workspace',
  version: '1',
  capabilities: ['text', 'files'],
  evidence: {
    source: 'actor-adapter',
    fields: ['output', 'artifacts', 'artifactEncodings', 'extraArtifactCount', 'artifactOmissions', 'executions'],
    granularity: 'final answer and adapter-observed artifacts',
    coverage: 'declared outputs in one isolated actor workspace',
  },
  termination: 'actor completed, cancelled or failed',
  recovery: 'collect',
} as const satisfies Manifest

const interactiveManifest = {
  ...workspaceManifest,
  id: 'workspace-service',
  capabilities: [...workspaceManifest.capabilities, 'service'],
  evidence: {
    source: 'actor-adapter and local service',
    fields: [...workspaceManifest.evidence.fields, 'service'],
    granularity: 'final answer, artifacts and ordered service responses',
    coverage: 'declared operations received by the local service during this attempt',
  },
} as const satisfies Manifest

const browserManifest = {
  ...interactiveManifest,
  id: 'workspace-browser',
  capabilities: [...interactiveManifest.capabilities, 'browser'],
  evidence: {
    ...interactiveManifest.evidence,
    source: 'actor-adapter, isolated Chromium and local service',
    granularity: 'page observations and accepted clicks bound to service calls, plus final artifacts',
    coverage: 'one isolated page session and its business state from startup to browser shutdown',
  },
} as const satisfies Manifest

const compositionManifest = {
  ...workspaceManifest, id: 'task-composition',
  capabilities: [...workspaceManifest.capabilities, 'components'],
  evidence: {
    ...workspaceManifest.evidence,
    source: 'actor-adapter and registered task providers',
    fields: [...workspaceManifest.evidence.fields, 'service', 'environment'],
    granularity: 'ordered operation requests, responses, component verdicts and delivered files',
    coverage: 'registered components for the selected profile and any local service',
  },
} as const satisfies Manifest

type AnswerBody = Omit<Answer, 'durationMs'>
interface WorkspaceInput {
  prompt: string
  files?: ActorFiles
}

// Whitelist the public input, even when a caller happens to provide a larger
// object. The existing harness adapter owns /work, mounts and file collection.
function projectInput({ prompt, files }: WorkspaceInput, service?: TaskService, environment?: string): WorkspaceInput {
  if (typeof prompt !== 'string') throw new Error('工作区任务正文无效。')
  if ((service || environment) && !files) files = { inputs: {}, outputs: [] }
  if (!files) return { prompt }
  if (!service && (files.service || files.browser)) throw new Error('缺少工作区的任务服务配置。')
  if (!Array.isArray(files.outputs)) throw new Error('工作区交付路径无效。')
  const { inputs, outputs, reply, encodings, actorView, outputMode } = files
  validateFileTask({ inputs, outputs: {}, deliverables: outputs, reply, encodings, service, environment, actorView, outputMode })
  return {
    prompt, files: structuredClone({
      inputs, outputs, ...(outputMode && { outputMode }), ...(actorView && { actorView }), ...(reply && { reply }), ...(encodings && { encodings }),
      ...(service && (service.browser
        ? { browser: { controls: publicService(service).length } }
        : { service: publicService(service) })),
    }),
  }
}

// The extra event stream certifies rejected attempts and their order. Compare
// every entry with the sealed answer before projecting the call/page history.
function checkServiceEvents(history: EvidenceManifest['events'], service: ServiceEvidence) {
  if (service.events === undefined) return history
  if (!Array.isArray(service.events) || !Array.isArray(service.calls)) throw new EnvironmentIntegrityError()
  const key = (x: { method: string; path: string }) => x.method + ' ' + x.path
  const attempts: string[] = []
  const pending = new Map<string, number>()
  let index = 0, opened = false, closed = false
  const stripped: EvidenceManifest['events'] = []
  for (const [i, record] of history.entries()) {
    if (record.id === 'service-open') {
      if (opened) throw new EnvironmentIntegrityError()
      opened = true
    }
    if (record.id === 'service-close') closed = true
    if (!record.id.startsWith('service-event-')) {
      stripped.push(record)
      if (record.id.startsWith('service-call-')) {
        const call = record.data as { method: string; path: string; status: number }
        const count = call && pending.get(key(call))
        if (!count) throw new EnvironmentIntegrityError()
        pending.set(key(call), count - 1)
        if (call?.status === 200 && (history[i + 1]?.data as ServiceEvent)?.event !== 'success')
          throw new EnvironmentIntegrityError()
      }
      continue
    }
    const event = service.events[index++]
    if (!opened || closed || !event || record.id !== 'service-event-' + index || event.sequence !== index ||
        !isDeepStrictEqual(record.data, event) || !['attempt', 'success'].includes(event.event) ||
        !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(event.method) || typeof event.path !== 'string')
      throw new EnvironmentIntegrityError()
    if (event.event === 'attempt') {
      attempts.push(key(event))
      pending.set(key(event), (pending.get(key(event)) ?? 0) + 1)
    }
    else {
      const prior = history[i - 1]
      const call = prior?.data as { method: string; path: string; status: number }
      if (!prior?.id.startsWith('service-call-') || call?.status !== 200 || key(call) !== key(event) ||
          !attempts.includes(key(event))) throw new EnvironmentIntegrityError()
    }
  }
  if (index !== service.events.length) throw new EnvironmentIntegrityError()
  if (!service.browser) {
    if (!isDeepStrictEqual(attempts, service.calls.map(key))) throw new EnvironmentIntegrityError()
  } else {
    const { layout, attemptedButtons } = service.browser
    if (!Array.isArray(layout) || !layout.length || !Array.isArray(attemptedButtons) ||
        layout.some(op => !op || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(op.method) || typeof op.path !== 'string') ||
        new Set(layout.map(key)).size !== layout.length ||
        attemptedButtons.some(id => !Number.isSafeInteger(id) || !layout[id - 1]) ||
        !isDeepStrictEqual(new Set(attemptedButtons.map(id => key(layout[id - 1]))), new Set(attempts)))
      throw new EnvironmentIntegrityError()
  }
  return stripped
}

// Reconstruct the exact interleaving. Each accepted form submission is
// journaled by the business service before its resulting page is observed.
export function checkServiceHistory(events: EvidenceManifest['events'], service: ServiceEvidence, web: boolean) {
  events = checkServiceEvents(events, service)
  const { browser, calls, state } = service
  if (!Array.isArray(calls) || web !== !!browser) throw new EnvironmentIntegrityError()
  let offset = 0
  function consume(id: string, data: unknown) {
    const event = events[offset++]
    if (event?.id !== id || !isDeepStrictEqual(event.data, data)) throw new EnvironmentIntegrityError()
  }
  if (browser) {
    const { driver, chromium, actions } = browser
    if (!driver || !chromium || !Array.isArray(actions)) throw new EnvironmentIntegrityError()
    consume('service-open', { type: 'open', browser: { driver, chromium, ...(browser.layout && { layout: browser.layout }) } })
    let call = 0
    for (const [i, action] of actions.entries()) {
      if (!/^[0-9a-f]{64}$/.test(action.pageDigest)) throw new EnvironmentIntegrityError()
      if (action.action === 'click') {
        if (action.call !== call + 1 || calls[call]?.status !== 200 ||
            !Number.isSafeInteger(action.button) || action.button < 1 || !action.label)
          throw new EnvironmentIntegrityError()
        if (browser.layout) {
          const target = browser.layout[action.button - 1]
          if (!target || target.method !== calls[call].method || target.path !== calls[call].path)
            throw new EnvironmentIntegrityError()
        }
        consume('service-call-' + (call + 1), calls[call])
        call++
      } else if (action.action !== 'observe') throw new EnvironmentIntegrityError()
      consume('browser-action-' + (i + 1), action)
    }
    if (call !== calls.length) throw new EnvironmentIntegrityError()
  } else {
    consume('service-open', { type: 'open' })
    calls.forEach((call, i) => consume('service-call-' + (i + 1), call))
  }
  consume('service-close', { type: 'close', reason: 'completed', ...(web && state !== undefined && { state }) })
  if (offset !== events.length) throw new EnvironmentIntegrityError()
}

function workspaceAnswer(evidence: EvidenceManifest<AnswerBody>) {
  const composed = evidence.manifest.id === compositionManifest.id
  const web = composed ? !!evidence.result?.service?.browser : evidence.manifest.id === browserManifest.id
  const interactive = (composed && !!evidence.result?.service) || web || evidence.manifest.id === interactiveManifest.id
  const manifest = composed ? compositionManifest : web ? browserManifest : interactive ? interactiveManifest : workspaceManifest
  if (evidence.manifest.id !== manifest.id || evidence.manifest.version !== manifest.version ||
      evidence.reason !== 'completed' || !evidence.complete || typeof evidence.result?.output !== 'string')
    throw new EnvironmentIntegrityError()
  const { service, environment } = evidence.result
  if (composed !== !!environment) throw new EnvironmentIntegrityError()
  const sites = new Set(environment?.components.filter(c => c.type === 'web').map(c => c.id))
  const history = originalHistory(evidence.events, interactive ? web ? 'browser' : 'service' : undefined, sites)
  const events = environment ? checkComponentHistory(history, environment) : history
  if (interactive) {
    if (!service) throw new EnvironmentIntegrityError()
    checkServiceHistory(events, service, web)
  } else if (service !== undefined || events.length) throw new EnvironmentIntegrityError()
  return evidence.result
}

type WorkspaceRequest = WorkspaceInput & { service?: TaskService; plan?: Pick<EnvironmentPlan, 'id' | 'digest'> }
function workspaceRequest(request: WorkspaceRequest) {
  // The service configuration is private to the platform. Bind its behavior
  // to this attempt, independently of any grading expectations.
  const service = request.service && serviceInput(request.service)
  const { plan } = request
  const input = projectInput(request, service, plan?.id)
  const initial = { ...input, ...(service && { service }), ...(plan && { profile: plan.digest }) }
  const manifest = plan ? compositionManifest : service?.browser ? browserManifest : service ? interactiveManifest : workspaceManifest
  return { input, service, initial, manifest }
}

// Re-create the public request bound into the receipt without starting a workspace.
export function matchesWorkspaceRequest(
  projectId: string, receipt: WorkspaceReceipt, request: WorkspaceRequest,
) {
  const { initial, manifest } = workspaceRequest(request)
  const { attemptId, version, requestDigest } = receipt
  return requestIdentity(sha256(projectId), { attemptId, version, initial, manifest }).requestDigest === requestDigest
}

export async function runTask(
  request: Attempt & WorkspaceInput & { service?: TaskService; plan?: EnvironmentPlan; onComponent?: Progress },
  answerWith: (input: WorkspaceInput) => AnswerBody | Promise<AnswerBody>,
) {
  const { plan } = request
  const { input, service, initial, manifest } = workspaceRequest(request)
  if (plan) checkEnvironmentOutputs(plan, input.files?.outputs ?? [])
  const { receipt, evidence } = await runEnvironment(
    { ...request, initial, manifest },
    async session => {
      // Only provider observations may certify a side effect. Discard any
      // claims the actor injected, including claims for undeclared services.
      const respond = async (guest?: Partial<ActorFiles>) => {
        const invoke = async (serviceSocket?: string) => {
          const view = guest || serviceSocket ? {
            prompt: input.prompt,
            files: { ...input.files!, ...guest, ...(serviceSocket && { serviceSocket }) },
          } : input
          const { environment: _env, service: _svc, ...value } = await answerWith(view)
          return value
        }
        if (!service) return invoke()
        const recorded = await withTaskService(service, session, request.signal, invoke)
        return { ...recorded.result, service: recorded.evidence }
      }
      const answer = plan ? await withComponents(request, plan, session, respond) : await respond()
      if (answer.usage) {
        const { input, output, reportedRequests, requests } = answer.usage
        session.seal('completed', answer, {
          usage: { inputTokens: input, outputTokens: output, reportedRequests, requests },
        })
      }
      return answer
    },
  )
  return { answer: workspaceAnswer(evidence), receipt }
}

export function readWorkspace(root: string, projectId: string, receipt: WorkspaceReceipt) {
  return readWorkspaceRecord(root, projectId, receipt).answer
}

// Project both the answer and any operator-facing review from the same
// verified seal. Do not open a second copy of large submitted files.
export function readWorkspaceRecord(root: string, projectId: string, receipt: WorkspaceReceipt) {
  const evidence = readEvidence<AnswerBody>(root, projectId, receipt)
  return { answer: workspaceAnswer(evidence), evidence }
}

export function recoverWorkspace(root: string, projectId: string, operationId: string) {
  try {
    const value = recoverEnvironment<AnswerBody>(root, projectId, operationId)
    if (value) return { answer: workspaceAnswer(value.evidence), receipt: value.receipt }
  } catch (error) {
    if (!(error instanceof EnvironmentStopped)) throw error
  }
}

export const runWorkspace = runTask
