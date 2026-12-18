import type { Progress } from '../activity.ts'
import { checkComponentHistory, withComponents } from './composition.ts'
import { checkEnvironmentOutputs, type EnvironmentPlan } from './catalog.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Answer, ServiceEvidence, TaskService } from '../../contract.ts'
import { publicService, serviceInput } from '../service-contract.ts'
import { withTaskService } from './task-service.ts'
import { validateFileTask, type ActorFiles } from '../file-task.ts'
import {
  EnvironmentIntegrityError, EnvironmentStopped, type EvidenceManifest, type Manifest, type WorkspaceReceipt,
} from './protocol.ts'
import { readEvidence, recoverEnvironment, runEnvironment, type Attempt } from './runner.ts'

export const workspaceManifest = {
  id: 'workspace',
  version: '1',
  capabilities: ['text', 'files'],
  evidence: {
    source: 'actor-adapter',
    fields: ['output', 'artifacts', 'artifactEncodings', 'extraArtifactCount', 'executions'],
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
  const { inputs, outputs, reply, encodings } = files
  validateFileTask({ inputs, outputs: {}, deliverables: outputs, reply, encodings, service, environment })
  return {
    prompt, files: structuredClone({
      inputs, outputs, ...(reply && { reply }), ...(encodings && { encodings }),
      ...(service && (service.browser
        ? { browser: { controls: publicService(service).length } }
        : { service: publicService(service) })),
    }),
  }
}

// Reconstruct the exact interleaving. Each accepted form submission is
// journaled by the business service before its resulting page is observed.
function checkHistory(events: EvidenceManifest['events'], service: ServiceEvidence, web: boolean) {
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
    consume('service-open', { type: 'open', browser: { driver, chromium } })
    let call = 0
    for (const [i, action] of actions.entries()) {
      if (!/^[0-9a-f]{64}$/.test(action.pageDigest)) throw new EnvironmentIntegrityError()
      if (action.action === 'click') {
        if (action.call !== call + 1 || calls[call]?.status !== 200 ||
            !Number.isSafeInteger(action.button) || action.button < 1 || !action.label)
          throw new EnvironmentIntegrityError()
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
  const events = environment ? checkComponentHistory(evidence.events, environment) : evidence.events
  if (interactive) {
    if (!service) throw new EnvironmentIntegrityError()
    checkHistory(events, service, web)
  } else if (service !== undefined || events.length) throw new EnvironmentIntegrityError()
  return evidence.result
}

export async function runTask(
  request: Attempt & WorkspaceInput & { service?: TaskService; plan?: EnvironmentPlan; onComponent?: Progress },
  answerWith: (input: WorkspaceInput) => AnswerBody | Promise<AnswerBody>,
) {
  // The service configuration is private to the platform. Bind its behavior
  // to this attempt, independently of any grading expectations.
  const service = request.service && serviceInput(request.service)
  const { plan } = request
  const input = projectInput(request, service, plan?.id)
  if (plan) checkEnvironmentOutputs(plan, input.files?.outputs ?? [])
  const initial = { ...input, ...(service && { service }), ...(plan && { profile: plan.digest }) }
  const manifest = plan ? compositionManifest : service?.browser ? browserManifest : service ? interactiveManifest : workspaceManifest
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
  return workspaceAnswer(readEvidence<AnswerBody>(root, projectId, receipt))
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
