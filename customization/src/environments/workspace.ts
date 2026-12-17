import type { Answer } from '../../contract.ts'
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

type AnswerBody = Omit<Answer, 'durationMs'>
interface WorkspaceInput {
  prompt: string
  files?: ActorFiles
}

// Whitelist the public input, even when a caller happens to provide a larger
// object. The existing harness adapter owns /work, mounts and file collection.
function projectInput({ prompt, files }: WorkspaceInput): WorkspaceInput {
  if (typeof prompt !== 'string') throw new Error('工作区任务正文无效。')
  if (!files) return { prompt }
  if (!Array.isArray(files.outputs)) throw new Error('工作区交付路径无效。')
  const { inputs, outputs, reply, encodings } = files
  validateFileTask({ inputs, outputs: {}, deliverables: outputs, reply, encodings })
  return {
    prompt, files: structuredClone({
      inputs, outputs, ...(reply && { reply }), ...(encodings && { encodings }),
    }),
  }
}

function workspaceAnswer(evidence: EvidenceManifest<AnswerBody>) {
  if (evidence.manifest.id !== workspaceManifest.id || evidence.manifest.version !== workspaceManifest.version ||
      evidence.reason !== 'completed' || !evidence.complete || typeof evidence.result?.output !== 'string')
    throw new EnvironmentIntegrityError()
  return evidence.result
}

export async function runWorkspace(
  request: Attempt & WorkspaceInput,
  answerWith: (input: WorkspaceInput) => AnswerBody | Promise<AnswerBody>,
) {
  const initial = projectInput(request)
  const { receipt, evidence } = await runEnvironment(
    { ...request, initial, manifest: workspaceManifest },
    async session => {
      const answer = await answerWith(initial)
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
