import { hasServiceChecks } from '../service-contract.ts'
import { digest } from '../execution.ts'
import type { Execution } from '../project-contract.ts'
import { binding, matchesPlan, methods, observations, verifyBindings, version } from './bindings.ts'
import type { ControlProgress } from './control-progress.ts'
import { riskBinding } from './risk-binding.ts'
import { checkOperations, replayService, serviceMethod } from './service.ts'
import { checkTaskEnvironment } from './environment.ts'
export { rebindVerdict } from './bindings.ts'
export { compare as compareSubmission }
import type { Answer, Check, Comparison, Verdict } from '../../contract.ts'
import { grade, summarizeFindings } from '../checks.ts'
import { compareFile } from '../file-content.ts'
import { gradeFiles, replyIssue, submittedFileIssue, validateFileTask } from '../file-task.ts'
import { deliveryInventory, deliveryPaths } from '../file-contract.ts'
import { fileJudgeTask, judgeSubmission } from './model-files.ts'
import { SubmissionIssue, type DecisionInput } from '../planner.ts'
import {
  bindScoring,
  comparator,
  controlMethods,
  exploratoryControls,
  fileChecks,
  implicit,
  inventory,
  readControls,
  reads,
  validateControls,
  wholeDelivery,
} from './plan.ts'
import { runScript } from './script.ts'
import type { Control, Criterion, Finding, GradingRecord, ScoringPlan } from './types.ts'

export type GradingContext = Pick<DecisionInput, 'model' | 'signal' | 'onUsage' | 'onMetrics' | 'beforeSend'> & {
  grade?: typeof grade
  gradingProgress?: (message: string) => void
  receipts?: Execution[]
  verifySaved?: () => void
  beforeModelCall?: () => void
}

type Side = 'original' | 'candidate'

function info({ id, requirement, kind, path, trace }: Criterion) {
  return { id, requirement, kind, ...(path && { path }), ...(trace && { trace }) }
}

function delivery(task: Check, answer: Answer): Finding {
  const files = task.fileTask!
  const paths = deliveryPaths(files)
  const { missing, extra } = deliveryInventory(files, answer)
  if (extra === null)
    return { ...inventory, status: 'uncertain', outcome: 'error', reason: '未取得有效的交付文件清单。' }
  const errors = [
    replyIssue(files, answer),
    missing.length ? '缺少 ' + missing.join('、') : '',
    extra ? '多交 ' + extra + ' 个文件' : '',
  ].filter(Boolean)
  if (
    !errors.length &&
    paths.some(
      (path) =>
        !Object.hasOwn(files.outputs, path) && !task.scoring?.criteria.some((method) => method.path === path),
    )
  )
    return { ...inventory, status: 'uncertain', reason: '交付清单一致，但部分文件没有参考内容或对应判项。' }
  return {
    ...inventory,
    status: errors.length ? 'fail' : 'pass',
    reason: errors.length ? errors.join('，') : '交付形式符合要求。',
  }
}

function sampleAnswer(sample: Control, task: Check): Answer {
  const calls = sample.serviceCalls
  const trace = calls && task.fileTask?.service && replayService(task.fileTask.service, calls)
  if (calls && !trace) throw new SubmissionIssue('样例服务流水无法按题目重放。')
  return {
    ...(trace && calls && { service: { state: trace.state, calls } }),
    output: sample.output ?? '',
    durationMs: 0,
    skillRead: null,
    ...(sample.artifacts && { artifacts: sample.artifacts, artifactEncodings: task.fileTask?.encodings }),
    ...(sample.executions && {
      executions: sample.executions.map((e) => ({ ...e, component: '', entry: '' })),
    }),
  }
}

function content(method: Criterion, answer: Answer) {
  if (!method.path) return answer.output
  if (answer.artifacts && Object.hasOwn(answer.artifacts, method.path)) return answer.artifacts[method.path]
}

function absent(method: Criterion): Finding {
  return { ...info(method), status: 'fail', reason: '未交付要求的文件。', observation: method.path }
}

function compare(method: Criterion, answer: Answer): Finding {
  const actual = content(method, answer)
  if (actual === undefined) return absent(method)
  const invalid = method.path && submittedFileIssue(answer, method.path, method.kind === 'bytes' ? 'base64' : undefined)
  const difference = invalid || compareFile(method.path ?? 'output', method.expected!, actual, comparator(method))
  return {
    ...info(method),
    status: difference ? 'fail' : 'pass',
    reason: difference ?? '符合指定的比较规则。',
    observation: (method.path ?? '回答正文') + (difference ? '，' + difference : '，核对通过'),
  }
}

function report(findings: Finding[]): Verdict {
  return { ...summarizeFindings(findings), findings }
}

type ControlContext = GradingContext & {
  onJudgment?: (id: string, status: Verdict['status']) => void
}

// Keep each anonymous text aligned with its own delivery, even if a missing
// or malformed target is decided by the host without calling the model.
async function judge(method: Criterion, task: Check, answers: Answer[], ctx: ControlContext) {
  const files = task.fileTask
  const scope = reads(method, files)
  const values = answers.map(answer => judgeSubmission(files, answer, scope, method.path))
  const selected = values.filter(item => 'text' in item)
  const outputs = selected.map(item => item.text)
  const wording = task.originalRequirements?.[method.id] ?? method.requirement
  const check: Check = {
    label: task.label,
    purpose: wording,
    prompt: task.prompt,
    expected: method.expected!,
    match: 'rubric',
    requirements: [wording],
    ...(task.protocol && { protocol: task.protocol }),
  }
  if (outputs.length) ctx.beforeModelCall?.()
  const grades = outputs.length
    ? await (ctx.grade ?? grade)({
        model: ctx.model,
        signal: ctx.signal,
        onUsage: ctx.onUsage,
        onMetrics: ctx.onMetrics,
        beforeSend: ctx.beforeSend,
        beforeModelCall: ctx.beforeModelCall,
        check,
        ...(files && {
          target: method.path ? { kind: 'artifact' as const, path: method.path } : { kind: 'reply' as const },
          fileView: {
            task: fileJudgeTask(files, scope),
            answers: selected.map(item => item.view!),
          },
        }),
        outputs,
      })
    : []
  if (grades.length !== outputs.length) throw new SubmissionIssue('未收到完整的判项结果。')
  let next = 0
  return values.map((value): { part: Finding; initial?: Finding } => {
    if ('issue' in value) return { part: { ...info(method), ...value.issue } }
    const result = grades[next++]
    const part = result?.findings?.[0] ?? result
    const initial = result?.initialFindings?.[0]
    if (!part)
      return { part: { ...info(method), status: 'uncertain', outcome: 'error', reason: '缺少模型判定。' } }
    if (!result.invalidCriterion && !part.invalidCriterion && !result.ungraded && result.status === part.status &&
        (!result.findings || (result.findings.length === 1 && !result.findings[0].outcome)))
      ctx.onJudgment?.(method.id, part.status)
    return {
      part: {
        ...info(method),
        status: part.status,
        reason: part.reason,
        ...(part.invalidCriterion && { invalidCriterion: part.invalidCriterion }),
        ...(part.evidence && { evidence: part.evidence }),
      },
      ...(initial && { initial: { ...initial, ...info(method) } }),
    }
  })
}

async function custom(
  task: Check,
  plan: ScoringPlan,
  answers: Answer[],
  ctx: GradingContext,
  ids?: string[],
) {
  const rows = answers.map(() => new Map<string, Finding>())
  const initial = answers.map(() => new Map<string, Finding>())
  const scripts = new Set<string>()
  const criteria = [...plan.criteria, ...fileChecks(task, plan)].filter((c) => !ids || ids.includes(c.id))
  const judges = criteria.filter(c => c.kind === 'model').length
  let judged = 0
  for (const method of criteria) {
    ctx.signal.throwIfAborted()
    if (method.kind === 'python') {
      const name = method.script!
      if (scripts.has(name)) continue
      scripts.add(name)
      const criteria = plan.criteria.filter((m) => m.script === name)
      for (const [i, answer] of answers.entries()) {
        const values = await runScript({
          code: plan.scripts![name],
          check: task,
          answer,
          criteria,
          signal: ctx.signal,
        })
        for (const entry of values) rows[i].set(entry.id!, entry)
      }
    } else if (method.kind === 'model') {
      if (judges > 1) ctx.gradingProgress?.(`正在核对模型评分项（${++judged}/${judges}）`)
      const parts = await judge(method, task, answers, ctx)
      parts.forEach((item, i) => {
        rows[i].set(method.id, item.part)
        if (item.initial) initial[i].set(method.id, item.initial)
      })
    } else {
      answers.forEach((answer, i) => rows[i].set(method.id, compare(method, answer)))
    }
  }
  return rows.map((row, i) => {
    const findings = criteria.map((c): Finding => {
      const missing = c.requiredFiles?.filter((path) => !Object.hasOwn(answers[i].artifacts ?? {}, path))
      if (missing?.length)
        return {
          ...info(c),
          status: 'fail',
          reason: '未交付本项要求的文件。',
          observation: missing.join('、'),
        }
      if (task.fileTask?.reply === 'optional' && !answers[i].output.trim() && !c.path && c.kind !== 'python')
        return { ...info(c), status: 'uncertain', outcome: 'not_applicable', reason: '本题允许省略正文。' }
      return row.get(c.id)!
    })
    if (task.fileTask && (!ids || ids.includes(inventory.id))) findings.push(delivery(task, answers[i]))
    const verdict = report(findings)
    if (initial[i].size) verdict.initialFindings = findings.map((f) => initial[i].get(f.id!) ?? f)
    return verdict
  })
}

async function run(check: Check, answers: Answer[], ctx: GradingContext, ids?: string[]): Promise<Verdict[]> {
  ctx.signal.throwIfAborted()
  if (check.scoring) return custom(check, check.scoring, answers, ctx, ids)
  if (check.fileTask && !deliveryPaths(check.fileTask).length && check.expected.trim())
    return custom(check, { criteria: implicit(check) }, answers, ctx, ids)
  if (check.fileTask) return answers.map((a) => gradeFiles(check, a))
  // The harness adapters only return after confirmed completion. Empty
  // submissions are different from a failed request or a deliberately empty file.
  const outputs = answers.map((a) => a.output).filter((text) => text.trim())
  if (outputs.length && check.match !== 'exact') ctx.beforeModelCall?.()
  const verdicts = outputs.length
    ? await (ctx.grade ?? grade)({
        check,
        outputs,
        model: ctx.model,
        signal: ctx.signal,
        onUsage: ctx.onUsage,
        onMetrics: ctx.onMetrics,
        beforeSend: ctx.beforeSend,
        beforeModelCall: ctx.beforeModelCall,
      })
    : []
  if (outputs.length !== verdicts.length) throw new SubmissionIssue('未收到完整的检查结果。')
  let next = 0
  return answers.map((answer) => {
    if (!answer.output.trim()) {
      const findings: Finding[] = implicit(check).map((method) => ({
        ...info(method),
        status: 'fail',
        reason: '已结束，未提交要求的回答。',
      }))
      return report(findings)
    }
    const v = verdicts[next++]
    return !v.findings
      ? v
      : {
          ...v,
          findings: v.findings.map((f, i) => ({ ...f, id: 'Q' + (i + 1), kind: 'model' as const })),
        }
  })
}

// Inspect other deterministic outcomes and siblings in the exercised script.
// Never dispatch an unrelated judge or script as a side effect of a control.
function controlIds(check: Check, test: Control) {
  const targets = Object.keys(test.expected)
  const scripts = check.scoring?.criteria
    .filter((c) => targets.includes(c.id) && c.kind === 'python')
    .map((c) => c.script)
  return controlMethods(check)
    .filter((c) => {
      if (targets.includes(c.id)) return true
      if (c.kind === 'model') return false
      if (c.kind === 'python') return scripts?.includes(c.script)
      return true
    })
    .map((c) => c.id)
}

async function testControl(
  check: Check,
  test: Control,
  ctx: GradingContext,
  ids: string[],
  saved?: Pick<GradingRecord['checks'][number], 'actual' | 'actualValues'>,
  retained: string[] = [],
): Promise<GradingRecord['checks'][number]> {
  const answer = sampleAnswer(test, check)
  const pending = ids.filter((id) => !retained.includes(id))
  const verdict = pending.length ? (await run(check, [answer], ctx, pending))[0] : undefined
  const findings = wholeDelivery(check)
    ? [...fileChecks(check).map((method) => compare(method, answer)), delivery(check, answer)]
    : verdict?.findings
  const actual: Control['expected'] = Object.create(null)
  const actualValues: Record<string, number> = Object.create(null)
  const errors: string[] = []
  if (saved)
    for (const id of retained) {
      actual[id] = saved.actual[id]
      if (saved.actualValues && Object.hasOwn(saved.actualValues, id))
        actualValues[id] = saved.actualValues[id]
    }
  if (verdict && (!findings || wholeDelivery(check))) actual.Q1 = verdict.status
  for (const result of findings ?? []) {
    const outcome = result.outcome ?? result.status
    if (result.id && outcome !== 'error' && !result.invalidCriterion) actual[result.id] = outcome
  }
  for (const [id, wanted] of Object.entries(test.expected)) {
    const result = findings?.find((item) => item.id === id)
    const outcome = actual[id]
    if (!outcome || result?.invalidCriterion || (!check.scoring && verdict?.invalidCriterion)) {
      delete actual[id]
      errors.push(id + ' 未取得可核对的实测结果。')
      continue
    }
    if (outcome !== wanted) errors.push(id + ' 应为 ' + wanted + '，实得 ' + outcome + '。')
    if (test.values && Object.hasOwn(test.values, id)) {
      if (result?.metric) actualValues[id] = result.metric.value
      if (test.values[id] !== actualValues[id]) errors.push(id + ' 实测指标与用例不符。')
    }
  }
  const triggered = Object.keys(actual).filter(
    (id) =>
      actual[id] === 'fail' && (id !== 'Q1' || !wholeDelivery(check) || Object.hasOwn(test.expected, id)),
  )
  const joint = triggered.filter((id) => !wholeDelivery(check) || id !== 'Q1').length > 1
  return {
    name: test.name,
    expected: test.expected,
    actual,
    triggered,
    ...(joint && { joint }),
    passed: !errors.length,
    ...(test.values && { expectedValues: test.values, actualValues }),
    ...(errors.length && { reason: errors.join(' ') }),
  }
}

// Exercise the already locked evaluator with additional submissions. Do not
// validate a replacement plan, modify the review, or reroll any real grade.
export async function diagnosticControls(
  row: Comparison, tests: Control[], ctx: GradingContext, progress?: ControlProgress,
) {
  if (!currentGrading(row, ctx)) throw new SubmissionIssue('请先核实评分版本和封存的答卷。')
  const { check, review } = row
  validateControls(controlMethods(check), [
    ...(check.scoring?.tests ?? []),
    ...(review?.controls ?? []),
    ...tests,
  ])
  const checks: GradingRecord['checks'] = []
  const grading = row.grading!
  // An implicit rubric is one model request, including its untargeted
  // findings. A custom plan instead dispatches each model method separately.
  const rubric = !check.scoring && !check.fileTask && check.match === 'rubric'
  for (const test of tests) {
    ctx.signal.throwIfAborted()
    const sample = digest({ test, source: 'author' })
    const ids = controlIds(check, test)
    const models = grading.methods.filter(m => m.kind === 'model' && (rubric || ids.includes(m.id)))
    const actual: Control['expected'] = Object.create(null)
    for (const { id } of models) {
      const status = progress?.read(sample, id)
      if (status && (!Object.hasOwn(test.expected, id) || test.expected[id] === status)) actual[id] = status
    }
    const retained = rubric && Object.keys(actual).length !== models.length ? [] : Object.keys(actual)
    const attempt: ControlContext = {
      ...ctx,
      onJudgment: (id, status) => {
        ctx.signal.throwIfAborted()
        if ((status === 'pass' || status === 'fail') && test.expected[id] === status)
          progress?.save(sample, { [id]: status })
      },
    }
    const result = await testControl(check, test, attempt, ids, { actual }, retained)
    ctx.signal.throwIfAborted()
    if (rubric && result.passed && !retained.length && models.length &&
        Object.keys(result.actual).length === models.length &&
        models.every(m => result.actual[m.id] === 'pass' || result.actual[m.id] === 'fail'))
      progress?.save(sample, result.actual)
    checks.push({
      ...result, source: 'author', sample,
      ...(check.fileTask && models.length && {
        observations: observations(check, sampleAnswer(test, check), grading.methods).filter(m => ids.includes(m.id)),
      }),
      ...(retained.length && { reusedFrom: grading.version, retained }),
    })
  }
  return checks
}

// The grading version binds the actual examples. Also check the role of any
// failed example before reusing a validation that exempted it.
function validControls(row: Comparison, record: GradingRecord) {
  if (record.checks.every(c => c.passed)) return true
  const authorCount = row.check.scoring?.tests?.length ?? 0
  const optional = exploratoryControls(row.review)
  return record.checks.every((c, i) => c.passed ||
    (c.source === 'reviewer' && c.exploratory && optional.has(i + 1 - authorCount)))
}

// Resuming must not start work on an unselected candidate just to determine
// whether a saved verdict can be used.
export function currentGrading(row: Comparison, ctx: GradingContext) {
  const plan = row.grading
  if (plan?.status !== 'validated' || !matchesPlan(row, ctx) || !validControls(row, plan)) return false
  try {
    verifyBindings(row, ctx)
    return true
  } catch (error) {
    if (error instanceof SubmissionIssue) return false
    throw error
  }
}

export async function prepareGrading(
  row: Comparison,
  ctx: GradingContext,
  prior?: GradingRecord,
): Promise<GradingRecord> {
  ctx.signal.throwIfAborted()
  const check = row.check
  const controls = row.review?.controls ?? []
  const previous = row.grading
  if (previous && currentGrading(row, ctx)) return previous
  if (previous?.status === 'validated')
    throw new SubmissionIssue('已锁定的评分方法、题目或模型发生变化，请通过复核流程重新评分。')
  const record: GradingRecord = {
    status: 'invalid',
    version: version(row, ctx),
    methods: [],
    checks: [],
  }
  try {
    if (check.fileTask) validateFileTask(check.fileTask)
    const bound = bindScoring(check, row.review)
    if (bound) check.scoring = bound
    record.version = version(row, ctx)
    record.explicit = !!bound
    record.methods = methods(check, ctx, row.review)
    if (row.review?.origins?.length) record.riskBinding = riskBinding(row, record)
    const tests = readControls([...(bound?.tests ?? []), ...controls])
    const authorCount = bound?.tests?.length ?? 0
    const exploratory = new Set([...exploratoryControls(row.review)].map(i => i + authorCount))
    validateControls(controlMethods(check), tests, exploratory)
    for (const [i, test] of tests.entries()) {
      const source = i < authorCount ? 'author' : 'reviewer'
      const optional = exploratory.has(i + 1)
      const ids = controlIds(check, test)
      const sample = digest({ test, source })
      const dependency = digest({ sample, methods: record.methods.filter((m) => ids.includes(m.id)) })
      const priorRecord = prior ?? previous
      const visible = observations(check, sampleAnswer(test, check), record.methods).filter((m) =>
        ids.includes(m.id),
      )
      const candidates = priorRecord?.checks.filter((c) => c.source === source && c.name === test.name)
      const saved =
        candidates?.find((c) => c.sample === sample) ?? (candidates?.length === 1 ? candidates[0] : undefined)
      // A failed sample can contain a successful independent assertion. Keep
      // only a measured match on the same visible data and unchanged target,
      // including any expected metric. Never carry an author's vote to review.
      const retained =
        saved && bound
          ? ids.filter((id) => {
              const before = priorRecord!.methods.find((m) => m.id === id)?.dependency
              if (
                !before ||
                before !== record.methods.find((m) => m.id === id)?.dependency ||
                !Object.hasOwn(saved.actual, id)
              )
                return false
              if (saved.passed && saved.sample === sample) return true
              const evidence = saved.observations?.find((m) => m.id === id)?.sha256
              return (
                !!evidence &&
                evidence === visible.find((m) => m.id === id)?.sha256 &&
                Object.hasOwn(test.expected, id) &&
                saved.expected[id] === test.expected[id] &&
                saved.actual[id] === test.expected[id] &&
                saved.expectedValues?.[id] === test.values?.[id] &&
                saved.actualValues?.[id] === test.values?.[id]
              )
            })
          : []
      const complete = saved?.passed && saved.dependency === dependency
      // Only emit positions. Private control text and outcomes stay in the review.
      if (!complete && tests.length > 1 && record.methods.some(m =>
        (m.kind === 'model' || m.kind === 'python') && ids.includes(m.id) && !retained.includes(m.id)))
        ctx.gradingProgress?.(`正在验证评分样例（${i + 1}/${tests.length}）`)
      let result: GradingRecord['checks'][number]
      try {
        result = complete
          ? structuredClone(saved)
          : await testControl(check, test, ctx, ids, saved, retained)
      } catch (error) {
        ctx.signal.throwIfAborted()
        if (!optional) throw error
        result = { name: test.name, expected: test.expected, actual: {}, passed: false, reason: '探索性评分检查未取得可核对的结果。' }
      }
      // A retained result can be referenced by different contrasts after
      // editing a review. Its role always comes from this review.
      if (optional) result.exploratory = true
      else delete result.exploratory
      ctx.signal.throwIfAborted()
      record.checks.push({
        ...result,
        source,
        sample,
        observations: visible,
        dependency,
        ...((complete || retained.length) && {
          reusedFrom: priorRecord!.version,
          retained: complete ? ids : retained,
        }),
      })
    }
    const failed = record.checks.find((test) => !test.exploratory && !test.passed)
    if (failed) {
      record.reason =
        '评分检查未通过，第 ' + (record.checks.indexOf(failed) + 1) + ' 个用例。' + failed.reason
      if (record.checks.some((t) => !t.exploratory && Object.keys(t.expected).some((id) => !Object.hasOwn(t.actual, id))))
        record.status = 'error'
    } else record.status = 'validated'
  } catch (error) {
    ctx.signal.throwIfAborted()
    record.status = error instanceof SubmissionIssue ? 'invalid' : 'error'
    record.reason =
      error instanceof SubmissionIssue ? error.message : '评分方案验证未完成，请核对配置和执行环境。'
  }
  row.grading = record
  return record
}

export async function evaluateAnswers(
  row: Comparison,
  sides: Side[],
  ctx: GradingContext,
  ids?: string[],
): Promise<Verdict[]> {
  const record = row.grading
  if (!record || record.status !== 'validated' || !matchesPlan(row, ctx) || !validControls(row, record))
    throw new SubmissionIssue('需要先验证并固定本次评分方案。')
  const answers = sides.map((side) => {
    if (!row[side]) throw new SubmissionIssue('缺少原始答卷，无法评分。')
    return row[side]
  })
  const evidence = sides.map((side) => binding(row, side, ctx))
  const service = row.check.fileTask?.service
  const checkService = hasServiceChecks(service) && (!ids || ids.includes(serviceMethod.id))
  const environment = row.check.fileTask?.environment
  const host = record.methods.filter(m => m.kind === 'environment' && (!ids || ids.includes(m.id)))
  const checkEnvironment = environment && host.length > 0
  // A submission needs the actual file and inventory observations, with or
  // without an operation constraint. Q1 remains a whole-delivery control.
  const result = wholeDelivery(row.check) && (!ids || checkService || checkEnvironment)
    ? await custom(row.check, { criteria: [] }, answers, ctx, ids)
    : await run(row.check, answers, ctx, ids)
  ctx.signal.throwIfAborted()
  if (result.length !== sides.length) throw new SubmissionIssue('未收到完整的检查结果。')
  if (
    row.grading !== record || !matchesPlan(row, ctx) || !validControls(row, record) ||
    sides.some((side, i) => digest(evidence[i]) !== digest(binding(row, side, ctx)))
  )
    throw new SubmissionIssue('评分期间证据或判据发生变化，已停止写入结果。')
  return result.map((v, i) => {
    if (checkService || checkEnvironment) {
      const receipt = evidence[i].integrity === 'verified' ? ctx.receipts?.find(r =>
        r.id === evidence[i].executionId && r.receipt?.complete) : undefined
      const operations = [
        ...(service && checkService ? [checkOperations(service, answers[i], !!receipt)] : []),
        ...(environment && checkEnvironment ? host.map(m =>
          checkTaskEnvironment(environment, answers[i], receipt?.taskEnvironment, m.id, row)) : []),
      ]
      if (!v.findings) throw new SubmissionIssue('缺少与操作记录一起核对的判项。')
      v = {
        ...report([...v.findings, ...operations]),
        ...(v.initialFindings && { initialFindings: [...v.initialFindings, ...operations] }),
      }
    }
    return { ...v, version: record.version, binding: evidence[i] }
  })
}
