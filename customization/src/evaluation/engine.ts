import { createHash } from 'node:crypto'
import type { Answer, Check, Comparison, Verdict } from '../../contract.ts'
import { grade, summarizeFindings } from '../checks.ts'
import { compareFile } from '../file-content.ts'
import { fileEvaluator } from '../file-evaluator.ts'
import { gradeFiles, replyIssue, validateFileTask } from '../file-task.ts'
import { deliveryPaths } from '../file-contract.ts'
import { SubmissionIssue, type DecisionInput } from '../planner.ts'
import { bindScoring, comparator, readControls, validateControls } from './plan.ts'
import { runScript } from './script.ts'
import type { Control, Criterion, Finding, GradingRecord, ScoringPlan } from './types.ts'

export type GradingContext = Pick<DecisionInput, 'model' | 'signal' | 'onUsage'> & {
  grade?: typeof grade
}

type Side = 'original' | 'candidate'

// The version describes the task, evaluator and controls. Neither an answer
// nor the model's credential is an input to this identity.
function version(check: Check, controls: Control[], ctx: GradingContext) {
  const { model, baseUrl, wireApi, thinkingLevel } = ctx.model
  const needsJudge =
    check.scoring?.criteria.some((c) => c.kind === 'model') ??
    ((!check.fileTask || !deliveryPaths(check.fileTask).length) && check.match === 'rubric')
  const definition = {
    format: 1,
    check,
    controls,
    judge: needsJudge ? { model, baseUrl, wireApi, thinkingLevel } : undefined,
  }
  return createHash('sha256')
    .update(
      JSON.stringify(definition, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest('hex')
}

function implicit(check: Check): Criterion[] {
  if (check.fileTask) {
    const files = check.fileTask
    if (!deliveryPaths(files).length && check.expected.trim())
      return [{ id: 'Q1', requirement: check.purpose, kind: 'model', expected: check.expected }]
    return Object.keys(files.outputs).map((path, i) => ({
      id: 'Q' + (i + 1),
      path,
      requirement: path,
      ...fileEvaluator(path, files.evaluators?.[path], files.encodings?.[path]),
    }))
  }
  const items = check.match === 'rubric' && check.requirements?.length ? check.requirements : [check.purpose]
  return items.map((requirement, i) => ({
    id: 'Q' + (i + 1),
    requirement,
    kind: check.match === 'exact' ? 'text' : 'model',
  }))
}

function info({ id, requirement, kind, path, trace }: Criterion) {
  return { id, requirement, kind, ...(path && { path }), ...(trace && { trace }) }
}

const inventory = { id: '@delivery', kind: 'files', requirement: '交付文件清单' } as const

function delivery(task: Check, answer: Answer): Finding {
  const files = task.fileTask!
  const paths = deliveryPaths(files)
  const missing = paths.filter((path) => !Object.hasOwn(answer.artifacts ?? {}, path))
  const extra =
    (answer.extraArtifactCount ?? 0) +
    Object.keys(answer.artifacts ?? {}).filter((path) => !paths.includes(path)).length
  if (!Number.isSafeInteger(extra) || extra < 0)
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

// Explicit file contracts remain binding. A script may implement the content
// checks itself; unattached files still use their declared comparator.
function fileChecks(task: Check, plan: ScoringPlan): Criterion[] {
  if (!task.fileTask || !deliveryPaths(task.fileTask).length) return []
  const files = task.fileTask
  return implicit(task).flatMap((method) => {
    const path = method.path!
    if (!Object.hasOwn(files.evaluators ?? {}, path) && plan.criteria.some((m) => m.path === path)) return []
    return [{ ...method, id: '@file:' + path, expected: files.outputs[path] }]
  })
}

function sampleAnswer(sample: Control, task: Check): Answer {
  return {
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
  const difference = compareFile(method.path ?? 'output', method.expected!, actual, comparator(method))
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

// Model judges only see their own criterion and anonymized text. Group the
// sides, as in the standard rubric path, so identical outputs are graded once.
async function judge(method: Criterion, task: Check, answers: Answer[], ctx: GradingContext) {
  const values = answers.map((answer) => content(method, answer))
  const outputs = values.filter((v): v is string => !!v?.trim())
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
  const grades = outputs.length
    ? await (ctx.grade ?? grade)({
        model: ctx.model,
        signal: ctx.signal,
        onUsage: ctx.onUsage,
        check,
        outputs,
      })
    : []
  if (grades.length !== outputs.length) throw new SubmissionIssue('未收到完整的判项结果。')
  let next = 0
  return values.map((value): { part: Finding; initial?: Finding } => {
    if (value === undefined) return { part: absent(method) }
    if (!value.trim())
      return { part: { ...info(method), status: 'fail', reason: '已结束，未提交要求的内容。' } }
    const result = grades[next++]
    const part = result?.findings?.[0] ?? result
    const initial = result?.initialFindings?.[0]
    if (!part)
      return { part: { ...info(method), status: 'uncertain', outcome: 'error', reason: '缺少模型判定。' } }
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
  const verdicts = outputs.length
    ? await (ctx.grade ?? grade)({
        check,
        outputs,
        model: ctx.model,
        signal: ctx.signal,
        onUsage: ctx.onUsage,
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

async function testControl(
  check: Check,
  test: Control,
  ctx: GradingContext,
): Promise<GradingRecord['checks'][number]> {
  const [verdict] = await run(check, [sampleAnswer(test, check)], ctx, Object.keys(test.expected))
  const findings = verdict.findings
  const actual: Control['expected'] = Object.create(null)
  const actualValues: Record<string, number> = Object.create(null)
  const errors: string[] = []
  for (const [id, wanted] of Object.entries(test.expected)) {
    const result = findings?.find((item) => item.id === id)
    const outcome =
      result?.outcome ?? result?.status ?? (!findings && id === 'Q1' ? verdict.status : undefined)
    if (outcome === 'error' || !outcome || result?.invalidCriterion || verdict.invalidCriterion) {
      errors.push(id + ' 未取得可核对的实测结果。')
      continue
    }
    actual[id] = outcome
    if (outcome !== wanted) errors.push(id + ' 应为 ' + wanted + '，实得 ' + outcome + '。')
    if (test.values && Object.hasOwn(test.values, id)) {
      if (result?.metric) actualValues[id] = result.metric.value
      if (test.values[id] !== result?.metric?.value) errors.push(id + ' 实测指标与用例不符。')
    }
  }
  return {
    name: test.name,
    expected: test.expected,
    actual,
    passed: !errors.length,
    ...(test.values && { expectedValues: test.values, actualValues }),
    ...(errors.length && { reason: errors.join(' ') }),
  }
}

// Resuming must not start work on an unselected candidate just to determine
// whether a saved verdict can be used.
export function currentGrading(row: Comparison, ctx: GradingContext) {
  const plan = row.grading
  return plan?.status === 'validated' && plan.version === version(row.check, row.review?.controls ?? [], ctx)
}

export async function prepareGrading(row: Comparison, ctx: GradingContext): Promise<GradingRecord> {
  ctx.signal.throwIfAborted()
  const check = row.check
  const controls = row.review?.controls ?? []
  const previous = row.grading
  if (previous && currentGrading(row, ctx)) return previous
  if (previous?.status === 'validated')
    throw new SubmissionIssue('已锁定的评分方法、题目或模型发生变化，请通过复核流程重新评分。')
  const record: GradingRecord = {
    status: 'invalid',
    version: version(check, controls, ctx),
    methods: [],
    checks: [],
  }
  try {
    if (check.fileTask) validateFileTask(check.fileTask)
    const bound = bindScoring(check, row.review?.covers)
    if (bound) check.scoring = bound
    record.version = version(check, controls, ctx)
    const criteria = bound?.criteria ?? implicit(check)
    record.explicit = !!bound
    record.methods = criteria.map(info)
    if (bound && check.fileTask) record.methods.push(...fileChecks(check, bound).map(info), inventory)
    if (!bound && check.fileTask && !deliveryPaths(check.fileTask).length && check.expected.trim())
      record.methods.push(inventory)
    const tests = readControls([...(bound?.tests ?? []), ...controls])
    validateControls(!bound && check.fileTask ? criteria.slice(0, 1) : criteria, tests)
    for (const test of tests) {
      const result = await testControl(check, test, ctx)
      ctx.signal.throwIfAborted()
      record.checks.push(result)
    }
    const failed = record.checks.find((test) => !test.passed)
    if (failed) {
      record.reason =
        '评分检查未通过，第 ' + (record.checks.indexOf(failed) + 1) + ' 个用例。' + failed.reason
      if (record.checks.some((t) => Object.keys(t.actual).length < Object.keys(t.expected).length))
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
  if (
    !record ||
    record.status !== 'validated' ||
    record.version !== version(row.check, row.review?.controls ?? [], ctx)
  )
    throw new SubmissionIssue('需要先验证并固定本次评分方案。')
  const answers = sides.map((side) => {
    if (!row[side]) throw new SubmissionIssue('缺少原始答卷，无法评分。')
    return row[side]
  })
  const result = await run(row.check, answers, ctx, ids)
  ctx.signal.throwIfAborted()
  if (result.length !== sides.length) throw new SubmissionIssue('未收到完整的检查结果。')
  return result.map((v) => ({ ...v, version: record.version }))
}
