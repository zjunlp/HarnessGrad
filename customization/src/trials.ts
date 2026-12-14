import type { Check, Comparison, Run } from '../contract.ts'
import { normalize, type Records } from './records.ts'
import { NeedsClarification } from './checks.ts'
import { SubmissionIssue, type DecisionInput } from './planner.ts'
import type { Engines } from './experiment.ts'

export type Request = Pick<DecisionInput, 'model' | 'signal' | 'onUsage'>

export class CheckIssue extends Error {}

function specified(prompt: string, expected: string, exact?: boolean, label = '用户指定试用'): Check {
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
    [run.reference, ...(run.sources ?? []).map((s) => JSON.stringify(s))].filter(Boolean).join('\n\n') ||
    undefined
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
    report(
      kind === 'validation'
        ? '独立验题，核对验收题的依据、答案和场景差异'
        : '独立验题，核对试用案例与业务要求',
    )
    const review = await engines.reviewTask({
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
    const result =
      trial && expected
        ? { development: specified(trial, expected, run.exact), criteria: ['按给定期望检查试用结果'] }
        : await engines.designChecks({
            ...inputs(),
            trial,
            expected,
            exact: run.exact,
            developmentOnly: true,
            ...(trialFeedback && { feedback: trialFeedback }),
          })
    const check = result.development
    if (reserved.some((c) => normalize(c.prompt) === normalize(check.prompt)))
      throw new CheckIssue('试用与保留案例重合，请用另一条试用案例。')
    const c = await inspect(check, expected ? 'user' : 'agent', [], 'development')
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
    const check = await engines.createTask({ ...inputs(), purpose, previous: prior.map((c) => c.prompt) })
    if (reserved.some((c) => normalize(c.prompt) === normalize(check.prompt)))
      throw new CheckIssue('请改用其他任务场景。')
    return inspect(check, 'agent', prior, 'development')
  }
  const validation = async (publicChecks: Check[]): Promise<Comparison[]> => {
    const rows: Comparison[] = []
    const add = async (check: Check, userProvided: boolean) => {
      const duplicate =
        publicChecks.some((c) => normalize(c.prompt) === normalize(check.prompt)) ||
        records.usedForDevelopment(run.projectId!, check.prompt)
      if (duplicate) throw new CheckIssue('验证场景与已用于改进的案例重合，需要另一条独立任务。')
      const c = await inspect(
        check,
        userProvided ? 'user' : 'agent',
        [...publicChecks, ...rows.map((c) => c.check)],
        'validation',
      )
      if (records.previouslyChecked(run.projectId!, check.prompt)) c.source = 'history'
      rows.push(c)
    }
    if (reserved.length) {
      for (const [i, c] of reserved.entries()) {
        await add(
          specified(
            c.prompt,
            c.expected,
            c.exact,
            '用户指定验证' + (reserved.length > 1 ? ' ' + (i + 1) : ''),
          ),
          true,
        )
      }
    } else {
      report('独立会话依据用户要求准备未用于改进的新任务')
      try {
        const check = await engines.createTask({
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
    return rows
  }
  return { trial, probe, validation, history }
}
