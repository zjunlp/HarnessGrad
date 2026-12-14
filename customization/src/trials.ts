import type { Check, Comparison, Run } from '../contract.ts'
import { createFileProbe, reviewFileProbe } from './file-probes.ts'
import { caseKey, type Records } from './records.ts'
import { NeedsClarification } from './checks.ts'
import { SubmissionIssue, type DecisionInput } from './planner.ts'
import type { Engines } from './experiment.ts'

export type Request = Pick<DecisionInput, 'model' | 'signal' | 'onUsage'>

export class CheckIssue extends Error {}

function key(c: Pick<Check, 'prompt' | 'fileTask'>) {
  return caseKey(c.prompt, c.fileTask)
}
function specified(
  prompt: string,
  expected: string,
  exact?: boolean,
  label = '用户指定试用',
  fileTask?: Check['fileTask'],
): Check {
  if (fileTask)
    return {
      label,
      prompt,
      fileTask,
      expected: '交付 ' + Object.keys(fileTask.outputs).join('、'),
      match: 'exact',
      purpose: '按文件类型逐项核对交付内容',
    }
  return { label, prompt, expected, match: exact ? 'exact' : 'rubric', purpose: '按用户指定的期望结果核对' }
}

export function previousExamples(run: Run, previous?: Run): Check[] {
  if (previous?.goal !== run.goal || previous.reference !== run.reference || previous.sources?.length)
    return []
  return (previous.comparisons ?? [])
    .filter(
      (c) =>
        (!c.review || c.review.status === 'accept') &&
        (c.kind === 'regression' || (c.kind === 'development' && c.source === 'user')),
    )
    .map((c) => c.check)
}

// Verification prompts are owned by the evaluator. The coordinator can request
// new coverage but cannot inspect, replace or grade individual reserved tasks.
export function trials(
  run: Run,
  previous: Run | undefined,
  records: Records,
  engines: Engines,
  request: Request,
  report: (text: string) => void,
) {
  const { signal } = request
  const reference = () =>
    [
      run.reference,
      ...(run.sources ?? []).map((s) => JSON.stringify(s)),
      ...(run.evidence ?? [])
        .filter((e) => e.kind === 'passage' || e.kind === 'analysis')
        .map(({ code: _, ...entry }) => JSON.stringify(entry)),
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  const inputs = () => ({ ...request, goal: run.goal, reference: reference() })
  const reserved = run.validation ? [run.validation, ...(run.additionalValidations ?? [])] : []
  const history = previousExamples(run, previous)
  let feedback: string | undefined
  let trialFeedback: string | undefined
  const inspect = async (
    check: Check,
    source: Comparison['source'],
    prior: Check[],
    kind: Comparison['kind'],
  ) => {
    signal.throwIfAborted()
    const userProvided = source === 'user'
    if (check.fileTask && userProvided) {
      report('按用户指定的文件和期望内容核对交付')
      return {
        check,
        source,
        kind,
        review: { status: 'accept', reason: '已检查路径和文件格式，使用用户提供的参考文件。' },
      } as Comparison
    }
    report(
      kind === 'validation'
        ? '独立验题，核对验收题的依据、答案和场景差异'
        : '独立验题，核对试用案例与业务要求',
    )
    const review = check.fileTask
      ? await reviewFileProbe({ ...inputs(), check, previous: prior })
      : await engines.reviewTask({
          ...inputs(),
          check,
          userProvided,
          previous: prior.map((c) => c.prompt),
          kind,
        })
    signal.throwIfAborted()
    // An explicit public example can be tried even when its coverage is in
    // dispute. Keep its warning visible and prevent automatic endorsement.
    if (kind === 'validation' && userProvided && review.status === 'overlap') {
      report(review.reason)
      return { check, source, kind, review: { status: review.status, reason: review.reason } } as Comparison
    }
    if (kind === 'development' && userProvided && review.status !== 'accept') {
      report('按用户给出的案例试用，验题意见待核对。' + review.reason)
      return { check, source, kind, review: { status: review.status, reason: review.reason } } as Comparison
    }
    if (review.status === 'clarify' || (userProvided && review.status !== 'accept')) {
      // Never copy a hidden case or a generated answer into the next public goal.
      throw new NeedsClarification(
        kind === 'validation'
          ? '请核对独立验收与需求是否一致。' + review.reason
          : (review.question ?? review.reason),
      )
    }
    if (review.status !== 'accept') {
      report('验题未通过。' + review.reason)
      throw new CheckIssue(review.reason)
    }
    return { check, source, kind, review: { status: review.status, reason: review.reason } } as Comparison
  }
  const makeTrial = async (): Promise<Comparison> => {
    const { trial, expected } = run
    if (run.policy === 'trial' && trial && !expected && !run.fileTask) {
      run.criteria = ['只展示两版实际输出，未指定评分依据']
      return {
        kind: 'development',
        source: 'user',
        check: { label: '用户试用', purpose: '查看输出', prompt: trial, expected: '', match: 'rubric' },
      }
    }
    const result =
      trial && (expected || run.fileTask)
        ? {
            development: specified(trial, expected ?? '', run.exact, undefined, run.fileTask),
            criteria: run.fileTask
              ? ['按文件名和内容核对 ' + Object.keys(run.fileTask.outputs).join('、')]
              : ['按给定期望检查试用结果'],
          }
        : await engines.designChecks({
            ...inputs(),
            trial,
            expected,
            exact: run.exact,
            developmentOnly: true,
            ...(trialFeedback && { feedback: trialFeedback }),
          })
    const check = result.development
    if (reserved.some((c) => key(c) === key(check)))
      throw new CheckIssue('试用与保留案例重合，请用另一条试用案例。')
    const c = await inspect(check, expected || run.fileTask ? 'user' : 'agent', [], 'development')
    run.trial = check.prompt
    run.criteria = result.criteria
    return c
  }
  const trial = async () => {
    try {
      return await makeTrial()
    } catch (error) {
      if (error instanceof CheckIssue || error instanceof SubmissionIssue) trialFeedback = error.message
      throw error
    }
  }
  const probe = async (purpose: string, prior: Check[]) => {
    const check = run.fileTask
      ? await createFileProbe({ ...inputs(), purpose, previous: prior })
      : await engines.createTask({ ...inputs(), purpose, previous: prior.map((c) => c.prompt) })
    if (
      reserved.some((c) => key(c) === key(check)) ||
      records.previouslyChecked(run.projectId!, check.prompt, check.fileTask)
    )
      throw new CheckIssue('请改用其他任务场景。')
    return inspect(check, 'agent', prior, 'development')
  }
  const validation = async (publicChecks: Check[], candidate = 0): Promise<Comparison[]> => {
    if (run.policy === 'trial') return []
    // A decision exposed to the author, even just "did not pass", retires the
    // corresponding evidence. Keep it as a private regression check.
    const retired = new Map<string, Comparison>()
    for (const round of run.rounds ?? []) {
      const locked = round.comparisons.filter((c) => c.kind === 'validation')
      if (round.candidate === candidate) return locked
      for (const old of locked)
        retired.set(key(old.check), {
          kind: 'validation',
          source: 'history',
          check: old.check,
          review: old.review,
          original: old.original,
          originalVerdict: old.originalVerdict,
        })
    }
    const rows: Comparison[] = (run.reservedChecks ??= [])
    const add = async (check: Check, userProvided: boolean) => {
      const duplicate =
        publicChecks.some((c) => key(c) === key(check)) ||
        records.usedForDevelopment(run.projectId!, check.prompt, check.fileTask)
      if (duplicate) throw new CheckIssue('验证场景与已用于改进的案例重合，需要另一条独立任务。')
      const c = await inspect(
        check,
        userProvided ? 'user' : 'agent',
        [...publicChecks, ...rows.map((c) => c.check)],
        'validation',
      )
      if (records.previouslyChecked(run.projectId!, check.prompt, check.fileTask)) c.source = 'history'
      rows.push(c)
      report('已保存独立验题结果')
    }
    if (reserved.length && !retired.size) {
      for (const [i, c] of reserved.entries()) {
        if (i < rows.length) continue
        await add(
          specified(
            c.prompt,
            c.expected,
            c.exact,
            '用户指定验证' + (reserved.length > 1 ? ' ' + (i + 1) : ''),
            c.fileTask,
          ),
          true,
        )
      }
    } else if (run.policy === 'repair' || run.policy === 'specified') {
      return [...retired.values()]
    } else if (run.fileTask && !Object.keys(run.fileTask.inputs).length) {
      report('当前任务只指定交付文件。若要独立验收，请补充一组不同的任务输入与期望文件。')
    } else if (!rows.length) {
      publicChecks = [...publicChecks, ...Array.from(retired.values(), (c) => c.check)]
      report('独立会话依据用户要求准备未用于改进的新任务')
      try {
        const check = run.fileTask
          ? await createFileProbe({
              ...inputs(),
              previous: publicChecks,
              feedback,
              purpose: '独立检验新数据中的不同业务条件组合或边界，保留文件结构。',
            })
          : await engines.createTask({
              ...inputs(),
              purpose: '选择对业务结果有影响、已有试用没有检验的实际情况。',
              previous: publicChecks.map((c) => c.prompt),
              feedback,
            })
        await add(check, false)
      } catch (e) {
        if (e instanceof CheckIssue || e instanceof SubmissionIssue) feedback = e.message
        throw e
      }
    }
    return [...retired.values(), ...rows]
  }
  return { trial, probe, validation, history }
}
