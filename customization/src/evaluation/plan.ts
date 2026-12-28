import { hasServiceChecks } from '../service-contract.ts'
import { binaryDescription } from '../binary-evidence.ts'
import { SubmissionIssue } from '../planner.ts'
import { fileEvaluator } from '../file-evaluator.ts'
import { FileValidationError } from '../file-validation.ts'
import { fixedFileCriteria } from './file-references.ts'
import { deliveryPaths, openCollection, fileCoverage, fileEntry, fileInstructions, isReplyCriterion, presenceOnlyIssue, replyMode } from '../file-contract.ts'
import { serviceMethod } from './service.ts'
import { environmentMethod, isEnvironmentMethod } from './environment.ts'
import { validateExpectedFile } from '../file-content.ts'
import type { Check, FileEvaluator, FileTask, TaskReview } from '../../contract.ts'
import type { Criterion, Control, ScoringPlan } from './types.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new SubmissionIssue(message)
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value))
  )
}

function fields(value: unknown, keys: string[], name: string): asserts value is Record<string, unknown> {
  check(record(value), name + '需要对象。')
  const extra = Object.keys(value).find((k) => !keys.includes(k))
  check(extra === undefined, name + '含不适用的字段 ' + extra + '。')
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

function key(value: unknown): value is string {
  return text(value) && !!value && value.trim() === value && !Object.hasOwn(Object.prototype, value)
}

function fileName(value: unknown): value is string {
  return text(value) && !!value.trim()
}

function stringMap(value: unknown, validKey = key) {
  return record(value) && Object.entries(value).every(([k, v]) => validKey(k) && text(v))
}

export function readControls(input: unknown): Control[] {
  check(Array.isArray(input), '评分检查用例须为数组。')
  for (const sample of input) {
    fields(sample, ['name', 'output', 'artifacts', 'executions', 'serviceCalls', 'expected', 'values'], '检查用例')
    check(key(sample.name), '请说明检查用例验证什么。')
    check(sample.output === undefined || text(sample.output), '样例回答应为文本。')
    check(sample.artifacts === undefined || stringMap(sample.artifacts, fileName), '样例文件应为文件名和内容的映射。')
    if (sample.serviceCalls !== undefined) {
      check(Array.isArray(sample.serviceCalls), '样例服务记录应为数组。')
      for (const call of sample.serviceCalls) {
        fields(call, ['method', 'path', 'status'], '服务记录')
        check(key(call.method) && key(call.path) && (call.status === 200 || call.status === 409), '样例服务操作或状态码无效。')
      }
    }
    if (sample.executions !== undefined) {
      check(Array.isArray(sample.executions), '样例执行记录应为数组。')
      for (const item of sample.executions) {
        fields(item, ['kind', 'status'], '执行记录')
        check(
          text(item.kind) &&
            ['python', 'node', 'mcp'].includes(item.kind) &&
            text(item.status) &&
            ['succeeded', 'failed', 'unknown'].includes(item.status),
          '样例执行记录无效。',
        )
      }
    }
    const expected = sample.expected
    check(
      record(expected) &&
        Object.keys(expected).length &&
        Object.entries(expected).every(
          ([k, v]) =>
            key(k) && text(v) && ['pass', 'fail', 'uncertain', 'clarify', 'not_applicable'].includes(v),
        ),
      '请按判项编号给出检查用例的预期结果。',
    )
    check(
      sample.values === undefined ||
        (record(sample.values) &&
          Object.entries(sample.values).every(([k, v]) => Object.hasOwn(expected, k) && Number.isFinite(v))),
      '样例指标须为对应判项的有限数值。',
    )
  }
  return structuredClone(input) as Control[]
}

export function comparator(method: Criterion): FileEvaluator {
  const { kind, key, absoluteTolerance, relativeTolerance } = method
  check(kind !== 'model' && kind !== 'python', '请指定可直接比较的类型。')
  return fileEvaluator(
    method.path ?? 'output',
    {
      kind,
      ...(key !== undefined && { key }),
      ...(absoluteTolerance !== undefined && { absoluteTolerance }),
      ...(relativeTolerance !== undefined && { relativeTolerance }),
    },
    kind === 'bytes' ? 'base64' : undefined,
  )
}

// Only for readers already entitled to inspect this task's reference.
export function criterionReferences(scoring?: ScoringPlan) {
  return scoring?.criteria.map(({ script, modules, params, ...item }) =>
    item.kind === 'bytes' && item.expected !== undefined
      ? { ...item, expected: binaryDescription(item.expected) }
      : item)
}

export function readScoring(raw: unknown, resolved = false): ScoringPlan {
  fields(raw, ['criteria', 'scripts', 'tests', ...(resolved ? ['scriptRefs'] : [])], '评分方案')
  // Never reserialize parsed JSON references. Exact decimals and duplicate
  // member detection both require the original text at the comparator.
  const input = structuredClone(raw)
  const { criteria, scripts, tests } = input
  check(Array.isArray(criteria) && criteria.length, '请提供评分方案中的判项。')
  check(scripts === undefined || stringMap(scripts), '评分脚本应按名称提供源码。')
  if (input.scriptRefs !== undefined) {
    check(record(input.scriptRefs), '缺少有效的已登记脚本来源。')
    for (const [name, ref] of Object.entries(input.scriptRefs)) {
      fields(ref, ['spaceId', 'id', 'version'], '脚本来源')
      check(record(scripts) && Object.hasOwn(scripts, name) && key(ref.spaceId) && key(ref.id) &&
        typeof ref.version === 'number' && Number.isSafeInteger(ref.version) && ref.version > 0, '已登记脚本来源无效。')
    }
  }
  const ids = new Set<string>()
  const referenced = new Set<string>()
  for (const item of criteria) {
    check(record(item), '评分判项应为对象。')
    const { kind, id, requirement, path, expected, script, params, trace, metric } = item
    check(
      key(id) && id !== '@delivery' && id !== serviceMethod.id && id !== environmentMethod.id && !id.startsWith('@environment:') && !id.startsWith('@file:') && !ids.has(id),
      '评分判项编号应非空且唯一。',
    )
    ids.add(id)
    if (kind === 'json')
      check(typeof expected === 'string',
        id + ' 的 expected 须填写 JSON 原文字符串，例如 "[1,2]"。请勿直接传对象、数组或数值。')
    check(key(requirement), id + ' 缺少对应要求。')
    check(
      text(kind) && ['text', 'bytes', 'csv', 'json', 'model', 'python'].includes(kind),
      id + ' 评分方法无效。',
    )
    const properties = ['kind', 'id', 'requirement', 'path', 'requiredFiles']
    check(path === undefined || fileName(path), id + ' 文件路径无效。')
    for (const field of ['requiredFiles', 'contextFiles'] as const) {
      const paths = item[field]
      if (paths === undefined) continue
      check(
        Array.isArray(paths) && paths.length && paths.every(fileName) && new Set(paths).size === paths.length,
        id + ' 的 ' + field + ' 应声明不重复的交付文件路径。',
      )
    }
    if (kind === 'python') {
      fields(item, [...properties, 'script', 'params', 'trace', 'serviceTrace', 'metric', 'modules'], id)
      check(
        key(script) &&
          record(scripts) &&
          Object.hasOwn(scripts, script) &&
          text(scripts[script]) &&
          scripts[script].trim(),
        id + ' 缺少可用的评分脚本。',
      )
      referenced.add(script)
      if (item.modules !== undefined) {
        check(
          stringMap(item.modules) &&
            Object.entries(item.modules as Record<string, string>).every(
              ([k, v]) => /^[A-Za-z_][A-Za-z_0-9]*$/.test(k) && v.trim(),
            ),
          id + ' 外部评分模块需要有效名称和源码。',
        )
      }
      check(params === undefined || record(params), id + ' 的脚本参数应为对象。')
      check(trace === undefined || typeof trace === 'boolean', id + ' 请用布尔值声明是否需要执行记录。')
      check(item.serviceTrace === undefined || typeof item.serviceTrace === 'boolean', id + ' 请用布尔值声明服务记录。')
      if (metric !== undefined) {
        fields(metric, ['name', 'unit', 'direction'], '指标')
        check(
          key(metric.name) &&
            text(metric.unit) &&
            (metric.direction === 'higher' || metric.direction === 'lower'),
          id + ' 请声明指标名、单位和优劣方向。',
        )
      }
    } else {
      fields(
        item,
        [
          ...properties,
          'expected',
          ...(kind === 'model' ? ['contextFiles'] : []),
          ...(kind === 'csv' || kind === 'json' ? ['key', 'absoluteTolerance', 'relativeTolerance'] : []),
        ],
        id,
      )
      check(text(expected) && (kind !== 'model' || expected.trim()), id + ' 请声明预期结果或评价标准。')
      if (kind !== 'model') {
        try {
          validateExpectedFile(path ?? 'output', expected, comparator(item as unknown as Criterion))
        } catch (error) {
          if (!(error instanceof FileValidationError)) throw error
          throw new SubmissionIssue(id + ' ' + error.message)
        }
      }
    }
  }
  check(!scripts || Object.keys(scripts).every((k) => referenced.has(k)), '请移除未引用的评分脚本。')
  if (tests !== undefined) readControls(tests)
  return input as unknown as ScoringPlan
}

// A fixed constraint may already be measured by the host. Resolve it only
// after merging the plan: a path criterion can displace a default @file check.
function reviewedHostRequirements(task: Task, review?: TaskReview) {
  const requirements = new Set<string>()
  if (!review?.origins?.length || !['accept', 'overlap'].includes(review.status)) return requirements
  const files = task.fileTask
  const ids = new Set(files ? [inventory.id, ...fileChecks(task, task.scoring).map(m => m.id)] : [])
  if (hasServiceChecks(files?.service)) ids.add(serviceMethod.id)
  for (const { delivery, requirement } of review.origins) {
    if (!delivery || !review.covers?.includes(requirement)) continue
    if (isEnvironmentMethod(delivery)) {
      if (files?.environment) requirements.add(requirement)
    } else if (delivery.startsWith('@file:') || delivery === inventory.id || delivery === serviceMethod.id) {
      check(ids.has(delivery), '复核绑定的 ' + delivery + ' 不是本题生效的判项，请按当前的评分方案重新关联。')
      requirements.add(requirement)
    }
  }
  return requirements
}

// Draft diagnostics and the locked plan must authorize exactly the same paths.
export function fileDependencyIssue(item: Criterion, files?: FileTask) {
  const paths = files ? deliveryPaths(files) : []
  if (item.contextFiles) {
    const allowed = paths.filter(path => path !== item.path && files?.encodings?.[path] !== 'base64')
    if (item.contextFiles.some(path => !allowed.includes(path)))
      return { field: 'contextFiles', allowed, error: 'contextFiles 只能引用目标以外已声明的文本交付文件。' }
  }
  for (const path of item.requiredFiles ?? []) {
    if (!paths.includes(path))
      return { field: 'requiredFiles', allowed: paths, error: 'requiredFiles 引用了未声明的交付文件。' }
    if (item.kind !== 'python' && item.path !== path && !item.contextFiles?.includes(path))
      return {
        field: 'requiredFiles', allowed: paths,
        error: 'requiredFiles 与实际读取对象不符。当前目标是' + (item.path ? '文件 ' + item.path : '正文') +
          '，跨文件核对可用 model 的 contextFiles 或 python。',
      }
  }
}

// Resolve aliases once, before running controls. Frozen comparisons keep the reviewed scope.
export function bindScoring(
  task: Pick<Check, 'scoring' | 'fileTask' | 'protocol' | 'originalRequirements'>,
  coverage?: string[] | TaskReview,
  aliases = new Map<string, string>(),
): ScoringPlan | undefined {
  const review = Array.isArray(coverage) ? undefined : coverage
  if (!task.scoring) {
    reviewedHostRequirements(task, review)
    return
  }
  const scope = Array.isArray(coverage) ? coverage : coverage?.covers
  const plan = readScoring(task.scoring, true)
  if (task.fileTask?.evaluators) plan.criteria = fixedFileCriteria(task.fileTask, plan)
  for (const rule of task.protocol?.requirements ?? [])
    if (!aliases.has(rule.id)) aliases.set(rule.id, rule.quote + '（' + rule.comparison + '）')
  for (const item of plan.criteria) {
    // Unmapped user criteria retain their original wording and still run,
    // without claiming that they verify another condition in this review.
    if (scope?.length && !scope.includes(item.requirement) &&
        task.originalRequirements?.[item.id] !== item.requirement) {
      const title = aliases.get(item.requirement)
      check(title && scope.includes(title), item.id + ' 未关联本题已确认的要求。')
      item.requirement = title
    }
    if (item.path !== undefined)
      check(
        task.fileTask && deliveryPaths(task.fileTask).includes(item.path),
        item.id + ' 的 path 只能检查声明过的交付文件。',
      )
    if (item.serviceTrace) check(task.fileTask?.service, item.id + ' 需要本地服务。')
    const issue = fileDependencyIssue(item, task.fileTask)
    if (issue) throw new SubmissionIssue(item.id + ' 的 ' + issue.error)
    if (item.kind !== 'python' && !item.path && task.fileTask?.reply === 'forbidden')
      throw new SubmissionIssue(item.id + ' 禁止正文的任务不能要求核对回答正文。')
    if (item.kind !== 'python')
      check(
        (item.kind === 'bytes') === !!(item.path && fileEntry(task.fileTask?.encodings, item.path)),
        item.id + ' 二进制文件须使用 bytes，其他内容不能使用 bytes。',
      )
  }
  if (task.fileTask) {
    const issue = presenceOnlyIssue(task.fileTask, plan.criteria)
    if (issue) throw new SubmissionIssue(issue)
  }
  const host = reviewedHostRequirements({ ...task, scoring: plan }, review)
  for (const r of scope ?? [])
    check(
      host.has(r) || plan.criteria.some((item) => item.requirement === r),
      '评分方案漏掉了已确认的要求 ' + r + '。',
    )
  return plan
}

type Task = Pick<Check, 'scoring' | 'fileTask'> & Partial<Check>
export const inventory = { id: '@delivery', kind: 'files', requirement: '交付文件清单' } as const
export const aggregate = { id: 'Q1', kind: 'files', requirement: '整份交付' } as const
export type Method = Criterion | typeof inventory | typeof aggregate

// Check only the author's original declarations. Check.expected can also
// contain a generated description and Check.match can be derived from files.
export function validateScoringIntent(
  { fileTask, expected, scoring, exact, match }: {
    fileTask?: FileTask
    expected?: string
    scoring?: ScoringPlan
    exact?: boolean
    match?: Check['match']
  },
  { postHoc = false } = {},
) {
  const shorthand = !!expected?.trim()
  check(!shorthand || !scoring, 'expected 与 scoring 不能同时指定。请把正文或文件要求写入 scoring.criteria。')
  if (exact || match === 'exact')
    check(shorthand, '顶层逐字比较需要正文期望 expected。文件逐字比较请使用该路径的 evaluators 或 text 判项。')
  if (!fileTask) return
  const issue = presenceOnlyIssue(fileTask, scoring?.criteria)
  if (issue) throw new SubmissionIssue(issue)
  if (!shorthand && !scoring?.criteria.some(isReplyCriterion)) return
  check(fileTask.reply !== 'forbidden', '禁止提交正文时不能要求核对正文。文件判项请用 path 指定交付路径。')
  check(postHoc || !deliveryPaths(fileTask).length || fileTask.reply,
    '同时交付文件和核对正文时，请用 reply 明确正文必交（required）或可选（optional）。核对文件请用 scoring.criteria 的 path 或 outputs。')
}

export function specifiedCheck(
  prompt: string,
  expected: string,
  exact?: boolean,
  label = '用户指定试用',
  fileTask?: Check['fileTask'],
  scoring?: Check['scoring'],
): Check {
  if (scoring)
    return {
      label,
      prompt,
      scoring,
      ...(fileTask && { fileTask }),
      expected: expected || scoring.criteria.map((c) => c.requirement).join('\n'),
      match: 'rubric',
      purpose: '按用户提供的评分方案核对',
    }
  if (fileTask && expected.trim())
    return {
      label,
      prompt,
      fileTask,
      expected,
      match: exact ? 'exact' : 'rubric',
      purpose: '核对正文期望及已声明的交付要求',
      scoring: { criteria: [{ id: 'Q1', kind: exact ? 'text' : 'model', requirement: '回答正文', expected }] },
    }
  if (fileTask)
    return {
      label,
      prompt,
      fileTask,
      expected: Object.keys(fileTask.outputs).length ? '交付 ' + deliveryPaths(fileTask).join('、') : '',
      match: 'exact',
      purpose: fileTask.environment
        ? '核对环境执行结果与交付要求'
        : fileTask.service
          ? '核对服务操作和交付要求'
          : !Object.keys(fileTask.outputs).length
            ? '核对交付清单'
            : '按文件类型逐项核对交付内容',
    }
  return { label, prompt, expected, match: exact ? 'exact' : 'rubric', purpose: '按用户指定的期望结果核对' }
}

export function implicit(check: Task): Criterion[] {
  const items =
    !check.fileTask && check.match === 'rubric' && check.requirements?.length
      ? check.requirements
      : [check.purpose ?? '正文']
  return items.map((requirement, i) => ({
    id: 'Q' + (i + 1),
    requirement,
    kind: check.match === 'exact' ? 'text' : 'model',
    expected: check.expected,
  }))
}

export function fileChecks(task: Task, plan?: ScoringPlan): Criterion[] {
  const files = task.fileTask
  if (!files) return []
  return Object.keys(files.outputs).flatMap((path) => {
    if (!Object.hasOwn(files.evaluators ?? {}, path) && plan?.criteria.some((m) => m.path === path)) return []
    return [
      {
        id: '@file:' + path,
        path,
        requirement: path,
        expected: files.outputs[path],
        ...fileEvaluator(path, fileEntry(files.evaluators, path), fileEntry(files.encodings, path)),
      },
    ]
  })
}

export function wholeDelivery(task: Task) {
  return !!task.fileTask && !task.scoring && (!!deliveryPaths(task.fileTask).length || !task.expected?.trim())
}

export function controlMethods(task: Task): Method[] {
  const criteria = task.scoring?.criteria ?? (wholeDelivery(task) ? [aggregate] : implicit(task))
  return task.fileTask ? [...criteria, ...fileChecks(task, task.scoring), inventory] : criteria
}

export function needsJudge(check: Check) {
  return controlMethods(check).some(method => method.kind === 'model')
}

// Anonymous judgment can consider applicability and uncertainty without the
// author's identity, research workspace, or the results of another method.
export function judgmentContext({ conditions, doubts }: Check) {
  return { ...(conditions?.length && { conditions }), ...(doubts?.length && { doubts }) }
}

export function reads(method: Method, files?: FileTask) {
  const paths = files ? deliveryPaths(files) : []
  if (method.kind === 'files')
    return method.id === 'Q1'
      ? ['inventory', 'reply', ...paths.map((path) => 'artifact:' + path)]
      : ['inventory', 'reply']
  if (method.kind === 'python')
    return [
      'prompt',
      'inputs',
      'output',
      'inventory',
      ...(files && openCollection(files) ? ['artifacts'] : paths.map((path) => 'artifact:' + path)),
      ...(method.trace ? ['executions'] : []),
      ...(method.serviceTrace ? ['serviceTrace'] : []),
    ]
  const target = method.path ? 'artifact:' + method.path : 'output'
  if (method.kind !== 'model') return [target]
  if (!files) return ['prompt', target]
  return [
    'prompt', 'inputs', 'inventory', 'reply', target,
    ...(method.contextFiles ?? []).map(path => 'artifact:' + path),
  ]
}

export function scoringInputs(check: Task) {
  const active = controlMethods(check)
  const coverage = check.fileTask && fileCoverage(check.fileTask, active.filter(m => m.kind !== 'files'))
  const methods = active.map(method => ({ id: method.id, reads: reads(method, check.fileTask) }))
  if (check.fileTask?.environment)
    methods.push({ id: environmentMethod.id, reads: [...environmentMethod.reads] })
  if (hasServiceChecks(check.fileTask?.service))
    methods.push({ id: serviceMethod.id, reads: [...serviceMethod.reads] })
  return {
    deliveryPaths: coverage?.paths ?? [], methods,
    ...(check.fileTask && {
      outputMode: openCollection(check.fileTask) ? 'open' : 'fixed', replyMode: replyMode(check.fileTask),
      ...fileInstructions(check.fileTask),
    }),
    ...(coverage?.presenceOnly.length && { presenceOnly: coverage.presenceOnly }),
    ...(coverage?.unchecked.length && { uncheckedFiles: coverage.unchecked }),
  }
}

// Trial contrasts are independent of the assertions supplied in the scoring plan.
export function exploratoryControls(review?: Pick<TaskReview, 'origins'>): Set<number> {
  const indices = new Set<number>()
  for (const origin of review?.origins ?? [])
    for (const link of origin.contrasts ?? []) {
      indices.add(link.positive)
      indices.add(link.negative)
    }
  return indices
}

export function validateControls(criteria: Method[], samples: Control[]) {
  const methods = new Map(criteria.map((c) => [c.id, c]))
  for (const test of samples) {
    for (const id of Object.keys(test.expected)) {
      const method = methods.get(id)
      check(method, '评分检查引用了未知判项 ' + id + '。')
      if (test.values && Object.hasOwn(test.values, id))
        check(method.kind !== 'files' && method.metric, id + ' 未声明指标。')
    }
  }
}
