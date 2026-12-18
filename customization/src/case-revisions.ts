import { isDeepStrictEqual } from 'node:util'
import type { Check, TaskService } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { conditionTitle } from './acceptance-contract.ts'
import { resolveEvaluationScripts } from './evaluation/library.ts'
import { scoringSchema } from './evaluation/authoring.ts'
import {
  bindScoring,
  controlMethods,
  readScoring,
  scoringInputs,
  validateControls,
} from './evaluation/plan.ts'
import { digest } from './execution.ts'
import { deliveryPaths } from './file-contract.ts'
import { serviceChecks, serviceInput } from './service-contract.ts'
import { SubmissionIssue } from './planner.ts'
import type { CaseRevision, IndependentDraft } from './task-draft.ts'
import { CheckIssue } from './trials.ts'

type Fields = Record<string, unknown>
type Task = AcceptanceSpace['cases'][number]
type Issue = NonNullable<CaseRevision['issue']>

export const editable = [
  'prompt',
  'inputFiles',
  'service',
  'deliverables',
  'reply',
  'evidenceIds',
  'expected',
  'expectedFile',
  'outputFiles',
  'match',
  'scoring',
]

function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function proposal(args: Fields) {
  return Object.fromEntries(editable.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]))
}

export function changes(before: Fields, after: Fields) {
  return editable.filter((key) => !isDeepStrictEqual(before[key], after[key]))
}

function serviceChanged(before: unknown, after: unknown) {
  if (before === undefined || after === undefined) return before !== after
  try {
    return !isDeepStrictEqual(serviceInput(before as TaskService), serviceInput(after as TaskService))
  } catch (e) {
    throw new CheckIssue(e instanceof Error ? e.message : '请核对本题的任务服务。')
  }
}

// Restrict nested writes to tests and criteria. List indices always refer to
// the submitted base revision, even when multiple criteria are removed.
export function patched(before: Fields, args: Fields) {
  const next = structuredClone(before)
  const { set = {}, unset = [] } = args
  if (
    !object(set) ||
    !Array.isArray(unset) ||
    unset.some((k) => typeof k !== 'string' || Object.hasOwn(set, k))
  )
    throw new CheckIssue('请用 set 指定修改，用 unset 明确列出要删除的其他字段。')
  const keys = [...Object.keys(set), ...unset]
  const removed = new Set<number>()
  for (const key of keys) {
    const match = /^scoring\.criteria\.(0|[1-9]\d*)(?:\.([a-zA-Z][a-zA-Z0-9_]*))?$/.exec(key)
    let container = next
    let field = key
    if (match && !keys.includes('scoring')) {
      const items = object(next.scoring) && next.scoring.criteria
      const item = Array.isArray(items) && items[Number(match[1])]
      if (!object(item) || Object.hasOwn(Object.prototype, match[2]))
        throw new CheckIssue('请选择已有判项，序号从 0 开始。')
      if (!match[2]) {
        if (Object.hasOwn(set, key) || keys.some((field) => field.startsWith(key + '.')))
          throw new CheckIssue('整项删除请只在 unset 列出判项路径，不可同时编辑该项。')
        removed.add(Number(match[1]))
        continue
      }
      container = item
      field = match[2]
    } else if (key === 'scoring.tests' && !keys.includes('scoring') && object(next.scoring)) {
      container = next.scoring
      field = 'tests'
    } else if (!editable.includes(key)) {
      throw new CheckIssue('请只修改任务字段，不能同时修改评分方案及其子字段。')
    }
    if (Object.hasOwn(set, key)) container[field] = structuredClone(set[key])
    else delete container[field]
  }
  if (removed.size && object(next.scoring) && Array.isArray(next.scoring.criteria))
    next.scoring.criteria = next.scoring.criteria.filter((_, i) => !removed.has(i))
  const difference = changes(before, next)
  if (difference.some((key) => ['prompt', 'inputFiles', 'deliverables', 'reply'].includes(key)) ||
      (difference.includes('service') && serviceChanged(before.service, next.service))) {
    const stale = ['expected', 'expectedFile', 'outputFiles', 'scoring'].filter(
      (key) => Object.hasOwn(before, key) && !keys.includes(key),
    )
    if (stale.length)
      throw new CheckIssue(
        '输入发生变化，请明确替换或用 unset 移除依赖旧输入的字段 ' + stale.join('、') + '。',
      )
  }
  return next
}

export function currentRevision(task: Task) {
  return task.draft.revisions?.at(-1)
}

export function describeCase(task: Task, revision = currentRevision(task)) {
  return {
    task: task.id,
    revision: revision?.revision ?? 0,
    ...(task.comparison && revision === currentRevision(task) && { comparison: task.comparison }),
    ...(revision && {
      changed: revision.changed,
      ...(revision.missingIndependentFor && { missingIndependentFor: revision.missingIndependentFor }),
      inputDigest: revision.inputDigest,
      referenceDigest: revision.referenceDigest,
      scoringDigest: revision.scoringDigest,
      ...(revision.issue && { issue: revision.issue }),
    }),
  }
}

export function saveRevision(task: Task, fields: Fields, submitted?: Check | IndependentDraft['input']) {
  const previous = currentRevision(task)
  const changed = changes(previous?.fields ?? {}, fields)
  const revision: CaseRevision = {
    revision: (previous?.revision ?? 0) + 1,
    fields: structuredClone(fields),
    changed,
  }
  if (submitted) stamp(revision, submitted)
  if (previous && changed.every((key) => key === 'scoring')) {
    if (
      (revision.inputDigest && previous.inputDigest && revision.inputDigest !== previous.inputDigest) ||
      (revision.referenceDigest &&
        previous.referenceDigest &&
        revision.referenceDigest !== previous.referenceDigest)
    )
      throw new CheckIssue('已保存的输入或参考内容与修订记录不符，请核对文件版本。')
  }
  if (previous && !changed.length) return previous
  if (fields.scoring !== undefined) revision.scoringDigest = digest(fields.scoring)
  ;(task.draft.revisions ??= []).push(revision)
  return revision
}

export function stamp(revision: CaseRevision, submitted: Check | NonNullable<IndependentDraft['input']>) {
  const check = 'expected' in submitted ? submitted : undefined
  const files = check?.fileTask
  const input = 'expected' in submitted ? files : submitted
  revision.inputDigest = digest({
    prompt: submitted.prompt,
    inputs: input?.inputs,
    deliverables: files ? deliveryPaths(files) : input?.deliverables,
    reply: input?.reply,
    ...(input?.environment && { environment: input.environment }),
    service: input?.service && serviceInput(input.service),
  })
  if (check) {
    revision.referenceDigest = digest({
      expected: check.expected, outputs: files?.outputs,
      serviceChecks: files?.service && serviceChecks(files.service),
    })
    if (check.scoring && revision.fields.scoring === undefined) revision.scoringDigest = digest(check.scoring)
  }
}

function type(value: unknown) {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
}

// Pi must let malformed scorers reach the host so the valid parts can be
// saved first. The authoritative validation remains readScoring/bindScoring.
// Walk the published schema only to localize structural failures.
function locate(value: unknown, schema: Fields, path: string): Omit<Issue, 'error'> | undefined {
  const actualType = type(value)
  if (schema.type && schema.type !== actualType) return { path, actualType, allowed: [String(schema.type)] }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    return { path, actualType, allowed: schema.enum }
  if (typeof schema.minLength === 'number' && typeof value === 'string' && value.length < schema.minLength)
    return { path, actualType }
  if (typeof schema.minimum === 'number' && typeof value === 'number' && value < schema.minimum)
    return { path, actualType }
  if (Array.isArray(value) && object(schema.items)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return { path, actualType }
    const ids = new Set<string>()
    for (const [i, entry] of value.entries()) {
      if (path === 'scoring.criteria' && object(entry) && typeof entry.id === 'string') {
        if (ids.has(entry.id)) return { path: path + '.' + i + '.id', actualType: 'string' }
        ids.add(entry.id)
      }
      const error = locate(entry, schema.items, path + '.' + i)
      if (error) return error
    }
  }
  if (object(value)) {
    for (const key of Array.isArray(schema.required) ? schema.required : [])
      if (!Object.hasOwn(value, key)) return { path: path + '.' + key, actualType: 'missing' }
    for (const [key, item] of Object.entries(value)) {
      const field =
        object(schema.properties) && Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : schema.additionalProperties
      if (field === false) return { path: path + '.' + key, actualType: type(item) }
      if (object(field)) {
        const error = locate(item, field, path + '.' + key)
        if (error) return error
      }
    }
  }
}

export function attachScoring(
  check: Check | undefined,
  raw: unknown,
  space: AcceptanceSpace,
): Issue | undefined {
  if (raw === undefined) return
  if (!check) return { path: 'scoring', error: '请将 scoring 与本题输入、预期结果一起提交。' }
  try {
    const plan = readScoring(resolveEvaluationScripts(space, raw))
    const behavior = space.conditions.filter((c) => c.kind === 'behavior')
    for (const [index, item] of plan.criteria.entries()) {
      const c = behavior.find((c) => item.requirement === c.id || item.requirement === conditionTitle(c))
      if (!c)
        return {
          path: 'scoring.criteria.' + index + '.requirement',
          actualType: type(item.requirement),
          allowed: behavior.map((c) => c.id),
          error: '评分判项须关联已登记的 behavior 条件。',
        }
      item.requirement = conditionTitle(c)
      if (item.path !== undefined && (!check.fileTask || !deliveryPaths(check.fileTask).includes(item.path)))
        return {
          path: 'scoring.criteria.' + index + '.path',
          actualType: type(item.path),
          allowed: check.fileTask ? deliveryPaths(check.fileTask) : [],
          error: '只能核对当前任务声明的交付文件。',
        }
      if (
        item.requiredFiles?.some(
          (path) =>
            !check.fileTask ||
            !deliveryPaths(check.fileTask).includes(path) ||
            (item.kind !== 'python' && item.path !== path),
        )
      )
        return {
          path: 'scoring.criteria.' + index + '.requiredFiles',
          actualType: 'array',
          allowed: check.fileTask ? deliveryPaths(check.fileTask) : [],
          reads: scoringInputs({ ...check, scoring: plan }).methods[index].reads,
          error: '声明的文件依赖与实际读取对象不符。请指定文件路径，或用 Python 核对多个文件。',
        }
      if (item.kind !== 'python' && !item.path && check.fileTask?.reply === 'forbidden')
        return {
          path: 'scoring.criteria.' + index + '.path',
          actualType: 'missing',
          allowed: deliveryPaths(check.fileTask),
          reads: ['output'],
          error: '该判项只读取正文，本题禁止提交正文。请指定交付文件路径。',
        }
    }
    check.scoring = bindScoring({ ...check, scoring: plan })
    // Reviewers supply independent Python controls later. Other submitted
    // tests can be checked immediately, including built-in file assertions.
    if (plan.tests && !plan.criteria.some((item) => item.kind === 'python'))
      validateControls(controlMethods(check), plan.tests)
  } catch (e) {
    if (!(e instanceof SubmissionIssue)) throw e
    return { error: e.message, ...(locate(raw, scoringSchema, 'scoring') ?? { path: 'scoring' }) }
  }
}
