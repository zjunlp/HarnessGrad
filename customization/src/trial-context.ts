import type { Answer, Check, TaskComponentReport } from '../contract.ts'
import { filePrompt, publicFiles, visibleFiles } from './file-task.ts'
import { taskOperations as routes } from './service-contract.ts'
import { taskOperations } from './task-environment-context.ts'
import { publicText } from './environments/runtime-files.ts'
import { researchSecret } from './research-privacy.ts'

// Replay the *recorded* local calls against the frozen input. Unvisited
// transitions, checks and the current service are never consulted as evidence.
function responses(check: Check, answer: Answer) {
  const service = check.fileTask?.service
  if (!service || !answer.service) return
  const table = routes(service)
  let state = service.initial
  const result = []
  for (const { method, path, status } of answer.service.calls) {
    const op = table.get(method + ' ' + path)
    if (!op) return
    const variant = op.variants.get(state) ?? op.variants.get(undefined)
    if (status !== (variant ? 200 : 409)) return
    if (variant?.to !== undefined) state = variant.to
    const body = variant?.response ?? ''
    result.push({ method, path, status, ...(publicText(body) ? { body } : { withheld: true }) })
  }
  return state === answer.service.state ? result : undefined
}

// The producer opts in to specific public fields. Never copy arbitrary live
// provider instructions, mounted host paths, HTML, or terminal output.
export function recordedTools(value: unknown) {
  if (!Array.isArray(value)) return
  return value.filter((v): v is string => typeof v === 'string' && /^[a-z][a-z0-9_-]*$/.test(v) && !researchSecret(v))
}

export function recordedCapabilities({ id, type, offered, guide }: TaskComponentReport) {
  const tools = recordedTools(offered)
  const item = { id, type, tools }
  if (!guide || !['repository', 'runtime', 'simulation', 'web'].includes(type) || researchSecret(guide)) return item
  const hints = Object.fromEntries((tools ?? []).flatMap(name => {
    const hint = guide.tools?.[name]
    return typeof hint === 'string' && publicText(hint) ? [[name, hint]] : []
  }))
  const instructions = typeof guide.instructions === 'string' && publicText(guide.instructions) ? guide.instructions : undefined
  return { ...item, instructions, hints }
}

export function trialContext(check: Check, answer: Answer) {
  const files = publicFiles(check)
  const prompt = filePrompt(check.prompt, files)
  const components = answer.environment?.components.map(recordedCapabilities)
  return {
    task: researchSecret(prompt) ? undefined : prompt,
    inputs: Object.keys(files?.inputs ?? {}),
    outputs: visibleFiles(files)?.outputs ?? [],
    components,
    localResponses: responses(check, answer),
    ...(answer.environment && taskOperations(answer.environment)),
    scope: '任务正文与文件说明按已核对的输入还原。工具清单表示当时提供的能力，操作记录仅证明已触发的调用。网页只留控件状态和受管事实，不含页面正文、表单值和登录信息。',
  }
}
