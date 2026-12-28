import { requiredTrialTask } from './material-groups.ts'
import type { Check, FileTask, Run } from '../contract.ts'
import { readScoring, validateScoringIntent } from './evaluation/plan.ts'
import { hasFileReference, outputModeSchema } from './file-contract.ts'
import { submittedFiles } from './file-probes.ts'
import { SubmissionIssue } from './planner.ts'
import { hasServiceChecks, ServiceValidationError, validateTaskService } from './service-contract.ts'
import type { DirectTrialSpec } from './trials.ts'

const paths = { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true }
export const presenceOnlySchema = {
  ...paths, description: '只核对存在、无需逐文件核对内容的交付路径。不能与同路径参考、比较规则或内容判项并用。',
}

export function probeFilesSchema(properties: Record<string, unknown>) {
  return {
    ...properties, outputMode: outputModeSchema, presenceOnly: presenceOnlySchema,
    fileTask: {
      type: 'object', additionalProperties: false, properties: { ...properties, outputMode: outputModeSchema, presenceOnly: presenceOnlySchema },
      description: '文件和服务字段也可放在此对象内，同一字段只填一次。',
    },
  }
}

export const probeInstructions =
  'expected 只指答复正文，可用 exact=true 或 match=exact 逐字比较。也可改用 scoring，将预期写到各判项中。' +
  'json 判项的 expected 须传 JSON 原文字符串，不能直接传对象或数组。' +
  '纯文本任务必须提交正文。有交付文件且核对正文时明确 reply=required 或 optional。文件判项指定 path，逐字文件比较用 text。' +
  'outputs 是参考映射，空对象与省略等效。所有交付路径都列入 presenceOnly 可仅核清单。' +
  'scope 返回模式、正文约定、判项和未单独检查内容的路径 unchecked。'

export function textReplyIssue(reply?: FileTask['reply']) {
  if (reply === 'forbidden') return '禁止提交正文时请指定交付文件。'
  if (reply === 'optional') return '纯文本任务必须提交正文。reply=optional 仅适用于有附件、交付文件、服务或任务环境的任务。'
}

// A registered profile remains part of the execution even for observations.
// Its stored state alone is not a request to grade the submission.
export function observationConflict(run: Run, check: Check) {
  const task = check.fileTask
  return !!(check.expected || check.scoring ||
    task?.environment !== requiredTrialTask(run)?.environment || task?.environmentRequirement ||
    Object.keys(task?.outputs ?? {}).length || task?.presenceOnly?.length ||
    Object.keys(task?.evaluators ?? {}).length || hasServiceChecks(task?.service))
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value))
}

// Resolve the envelope before workspace references, routing or defaults. Tool
// callers cannot inject a profile, actor visibility override or binary codec.
export function flattenProbeFiles(raw: Record<string, unknown>, internal = false) {
  if (raw.fileTask === undefined) return raw
  const { fileTask, ...flat } = raw
  if (!record(fileTask)) throw new SubmissionIssue('fileTask 应为对象。')
  const fields = ['inputs', 'outputs', 'deliverables', 'outputMode', 'presenceOnly', 'reply', 'service', 'evaluators']
  if (internal) fields.push('encodings', 'actorView', 'environment', 'environmentRequirement')
  for (const key of Object.keys(fileTask)) {
    if (!fields.includes(key)) throw new SubmissionIssue('fileTask 不支持字段 ' + key + '。')
    if (flat[key] !== undefined) throw new SubmissionIssue(key + ' 不可在顶层与 fileTask 重复填写。')
  }
  return { ...flat, ...fileTask }
}

export function probePaths(value: unknown, field: string) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.some(path => typeof path !== 'string' || !path.trim()))
    throw new SubmissionIssue(field + ' 须为非空文件路径数组。')
  return value as string[]
}

// Preserve the original reply obligation and literal commitment. An empty
// reference mapping has no effect on the route or the saved request identity.
export function probeRequest(
  run: Run, raw: Record<string, unknown>, fallback: 'delegate' | 'observe' | 'reject', resolvedScripts = false,
) {
  const { expected, exact, match, reply, observeOnly } = raw
  if (observeOnly !== undefined && typeof observeOnly !== 'boolean') throw new SubmissionIssue('observeOnly 请填写布尔值。')
  if (expected !== undefined && (typeof expected !== 'string' || !expected.isWellFormed() || expected.includes('\0')))
    throw new SubmissionIssue('expected 应为有效文本。')
  if (exact !== undefined && typeof exact !== 'boolean') throw new SubmissionIssue('exact 请填写布尔值。')
  if (match !== undefined && match !== 'exact' && match !== 'rubric') throw new SubmissionIssue('match 仅支持 exact 或 rubric。')
  if (match !== undefined && exact !== undefined && (match === 'exact') !== exact)
    throw new SubmissionIssue('exact 与 match 的取值矛盾，请明确匹配方式。')
  if (reply !== undefined && reply !== 'optional' && reply !== 'required' && reply !== 'forbidden')
    throw new SubmissionIssue('reply 须为 required、optional 或 forbidden。')
  const { outputMode } = raw
  if (outputMode !== undefined && outputMode !== 'open' && outputMode !== 'fixed')
    throw new SubmissionIssue('outputMode 须为 open 或 fixed。')
  const deliverables = probePaths(raw.deliverables, 'deliverables')
  const presenceOnly = probePaths(raw.presenceOnly, 'presenceOnly')
  const files = (value: unknown, field: string) => {
    if (!record(value)) throw new SubmissionIssue(field + ' 须为文件路径到文本的映射。')
    return submittedFiles(value, Object.keys(value))
  }
  const inputs = raw.inputs === undefined ? undefined : files(raw.inputs, 'inputs')
  const outputs = raw.outputs === undefined ? {} : files(raw.outputs, 'outputs')
  if (raw.evaluators !== undefined && !record(raw.evaluators)) throw new SubmissionIssue('evaluators 须为文件比较规则映射。')
  const evaluators = raw.evaluators as FileTask['evaluators']
  const service = raw.service as FileTask['service']
  if (service !== undefined) {
    try { validateTaskService(service) }
    catch (error) {
      if (error instanceof ServiceValidationError) throw new SubmissionIssue('service ' + error.message)
      throw error
    }
  }
  const scoring = raw.scoring === undefined ? undefined : readScoring(raw.scoring, resolvedScripts)
  const fileTask: FileTask = { inputs: inputs ?? {}, outputs, deliverables, outputMode, presenceOnly, service, reply, evaluators }
  validateScoringIntent({ expected, exact, match, scoring, fileTask })
  const explicit = !!(expected?.trim() || scoring || hasFileReference(fileTask) ||
    Object.keys(evaluators ?? {}).length)
  if (observeOnly && (explicit || presenceOnly?.length))
    throw new SubmissionIssue('observeOnly=true 时不能同时提供 expected、scoring、文件参考、presenceOnly、比较或操作要求。')
  const requiredTask = requiredTrialTask(run)
  const direct = explicit || !!(raw.prompt && requiredTask?.environment)
  const mode = observeOnly ? 'observe' : direct ? 'direct' :
    fallback === 'delegate' ? 'delegated' : fallback === 'observe' && observeOnly === undefined ? 'observe' : undefined
  if (!mode || (mode === 'observe' && presenceOnly?.length))
    throw new SubmissionIssue('缺少核对依据。请提供 expected、scoring、文件参考、完整 presenceOnly 或操作要求，或设 observeOnly=true 仅观察。')
  if (!Object.keys(inputs ?? {}).length && !Object.keys(outputs).length && !deliverables?.length &&
      outputMode !== 'open' && !service && !requiredTask?.environment) {
    const issue = textReplyIssue(reply)
    if (issue) throw new SubmissionIssue(issue)
  }
  const fields: Partial<DirectTrialSpec> = {
    ...(inputs && { inputs }),
    ...(outputMode && { outputMode }),
    ...(Object.keys(outputs).length && { outputs }),
    ...(deliverables && { deliverables }),
    ...(presenceOnly?.length && { presenceOnly }),
    ...(reply && { reply }),
    ...(Object.keys(evaluators ?? {}).length && { evaluators }),
    ...(service && { service }),
    ...(expected?.trim() && { expected }),
    ...(exact !== undefined && { exact }),
    ...(match && { match }),
    ...(scoring && { scoring }),
    ...(mode === 'observe' && { observeOnly: true }),
  }
  return { fields, mode } as const
}
