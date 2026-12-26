import type { TaskService } from '../contract.ts'
import { isBase64 } from './file-evaluator.ts'
import { validateFileTask, type ActorFiles } from './file-task.ts'
import { privateContent } from './planner-data.ts'
import { readServiceInput, serviceInputSchema } from './service-contract.ts'
import { projectFilePath } from './workbench-files.ts'
import { privateWorkbenchFile } from './workbench-turn.ts'
import { RequestError } from './workflow.ts'

// A user supplies data and finite-state transitions only. No profile,
// provider, socket, host path, grading key or executable is accepted.
export type Tryout = {
  action: 'start'
  archiveSha256: string
  prompt: string
  service?: TaskService
  compare?: boolean
  shareOutputPaths?: boolean
  inputs: Record<string, string>
  outputs: string[]
}

const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' }
export const tryoutSchema = {
  oneOf: [
    {
      type: 'object', additionalProperties: false,
      required: ['action', 'archiveSha256', 'prompt', 'inputs', 'outputs'],
      properties: {
        action: { const: 'start' }, archiveSha256: digest, prompt: { type: 'string' },
        compare: { type: 'boolean' }, service: serviceInputSchema, shareOutputPaths: { type: 'boolean' },
        inputs: { type: 'object', additionalProperties: { type: 'string' } },
        outputs: { type: 'array', items: { type: 'string' } },
      },
    },
    {
      type: 'object', additionalProperties: false, required: ['action', 'archiveSha256', 'id'],
      properties: { action: { const: 'cancel' }, archiveSha256: digest, id: { type: 'string' } },
    },
  ],
}

export function tryoutInput(data: Tryout, apiKeys: readonly string[]) {
  const { prompt, outputs } = data
  if (!prompt.trim() || !prompt.isWellFormed() || prompt.includes('\0')) throw new RequestError(400, '请输入试用任务。')
  if (![...Object.keys(data.inputs), ...outputs].every(projectFilePath))
    throw new RequestError(400, '请使用普通的项目文件相对路径，避开隐藏文件和底座配置。')
  const sensitive = () => new RequestError(400, '请移除任务、文件或模拟服务中的凭据及私密推理内容。')
  if (apiKeys.some(key => privateContent([prompt, outputs, data.service], key))) throw sensitive()

  // The browser sends original bytes. Preserve ordinary text for the
  // actor's file instructions and collect all requested outputs losslessly.
  const encodings: Record<string, 'base64'> = Object.create(null)
  const inputs = Object.fromEntries(Object.entries(data.inputs).map(([name, body]) => {
    if (!isBase64(body)) throw new RequestError(400, '输入文件编码无效，请重新选择文件。')
    const bytes = Buffer.from(body, 'base64')
    if (apiKeys.some(key => privateWorkbenchFile(name, bytes, key))) throw sensitive()
    const text = bytes.toString('utf8')
    if (!text.includes('\0') && bytes.equals(Buffer.from(text))) return [name, text]
    encodings[name] = 'base64'
    return [name, body]
  }))
  for (const name of outputs) encodings[name] = 'base64'
  const files: ActorFiles = { inputs, outputs, actorView: 'daily', encodings }
  if (data.service === undefined && !outputs.length && !Object.keys(inputs).length)
    return { prompt, service: undefined, files: undefined }
  let service: TaskService | undefined
  try {
    if (data.service !== undefined) service = readServiceInput(data.service)
    validateFileTask({ inputs, outputs: {}, deliverables: outputs, service, encodings })
  } catch (error) {
    // Only these local schema checks have user-facing diagnostics.
    throw new RequestError(400, error instanceof Error ? error.message : '请检查文件和模拟操作设置。')
  }
  // Collect output bytes regardless of whether a file hint is supplied.
  // Existing API clients requested explicit instructions when listing paths.
  const task = outputs.length && data.shareOutputPaths !== false ? prompt + '\n\n请交付以下文件（相对 /work）' + JSON.stringify(outputs) : prompt
  return { prompt: task, service, files }
}
