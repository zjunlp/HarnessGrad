import type { Check, Comparison, Run } from '../contract.ts'
import { createHash } from 'node:crypto'
import { fileExamples } from './file-probes.ts'
import { binary, relabeled } from './evidence-overlap.ts'
import { caseKey, type Records } from './records.ts'
import { NeedsClarification } from './checks.ts'
import { SubmissionIssue, type DecisionInput } from './planner.ts'
import type { Engines } from './experiment.ts'
import type { EvaluationPlan } from './evaluation-contract.ts'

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
  ): Promise<Comparison> => {
    signal.throwIfAborted()
    const userProvided = source === 'user'
    const validation = kind === 'validation'
    // A fixed, user-owned acceptance contract needs no interpretation. Keep
    // semantic review for generated checks, rubrics and independent claims.
    const fixed = userProvided && run.policy === 'specified' && check.match === 'exact'
    if (fixed || (check.fileTask && userProvided && !validation)) {
      report(
        check.fileTask ? '按用户指定的文件和期望内容核对交付' : '按用户指定答案逐字核对，不推断新场景表现',
      )
      return { check, source, kind }
    }
    const overlap = (reason: string): Comparison => {
      if (!userProvided) throw new CheckIssue(reason)
      report(reason)
      return { check, source, kind, review: { status: 'overlap', reason } }
    }
    if (binary(check.fileTask) || (check.fileTask && prior.some((p) => binary(p.fileTask)))) {
      return overlap('二进制文件不交给验题模型。仍按指定文件核对，未确认独立性。')
    }
    if (check.fileTask && prior.some((p) => relabeled(p, check))) {
      return overlap('输入中的值发生替换，但结果只沿用对应替换，未体现新的业务情形。')
    }
    report(validation ? '独立验题，核对验收题的依据、答案和场景差异' : '独立验题，核对试用案例与业务要求')
    const requirements =
      validation && !run.evaluationPlan?.unavailable
        ? run.evaluationPlan?.requirements.map((r) => r.requirement)
        : undefined
    const review = await engines.reviewTask({
      ...inputs(),
      check,
      userProvided,
      previous: prior.map((c) => c.prompt),
      ...(check.fileTask && { files: fileExamples(prior) }),
      ...(requirements && { requirements }),
      kind,
    })
    signal.throwIfAborted()
    const result: Comparison = {
      check,
      source,
      kind,
      review: {
        status: review.status,
        reason: review.reason,
        ...(requirements && { covers: requirements.filter((r) => review.covers?.includes(r)) }),
      },
    }
    // An explicit public example can be tried even when its coverage is in
    // dispute. Keep its warning visible and prevent automatic endorsement.
    if (
      validation &&
      userProvided &&
      (review.status === 'overlap' || (check.fileTask && review.status !== 'accept'))
    ) {
      report(review.reason)
      return result
    }
    if (kind === 'development' && userProvided && review.status !== 'accept') {
      report('按用户给出的案例试用，验题意见待核对。' + review.reason)
      return result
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
    return result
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
  const generateCheck = async (purpose: string, prior: Check[], feedback?: string) => {
    if (run.fileTask && prior.some((c) => binary(c.fileTask)))
      throw new CheckIssue('二进制文件不自动出题，请给出独立的验收输入和期望文件。')
    return engines.createTask({
      ...inputs(),
      purpose,
      previous: prior.map((c) => c.prompt),
      ...(run.fileTask && { files: fileExamples(prior) }),
      ...(feedback && { feedback }),
    })
  }
  const probe = async (purpose: string, prior: Check[]) => {
    // This is a public, unscored draft. Re-run the review with the current
    // reference and history. A transport or submission failure is not a verdict.
    const draft = run.probeDraft
    const check = draft?.purpose === purpose ? draft.check : await generateCheck(purpose, prior)
    if (
      reserved.some((c) => key(c) === key(check)) ||
      records.previouslyChecked(run.projectId!, check.prompt, check.fileTask)
    ) {
      if (draft?.check === check) delete run.probeDraft
      throw new CheckIssue('请改用其他任务场景。')
    }
    run.probeDraft = { purpose, check }
    report(draft?.check === check ? '继续核对已保存的补测题稿' : '补测题稿已保存，等待验题')
    try {
      const accepted = await inspect(check, 'agent', prior, 'development')
      delete run.probeDraft
      return accepted
    } catch (error) {
      if (error instanceof CheckIssue || error instanceof NeedsClarification) delete run.probeDraft
      if (error instanceof SubmissionIssue)
        throw new SubmissionIssue('验题未提交有效结论。保留了未计分的题稿，沿用同一目的可以只重试验题。')
      throw error
    }
  }
  const validation = async (publicChecks: Check[], candidate = 0): Promise<Comparison[]> => {
    if (run.policy === 'trial') return []
    // Keep the same public order as the final comparison list, which appends
    // prior regressions only if they are not already present in development.
    const unique = new Map<string, Check>()
    for (const c of publicChecks) if (!unique.has(key(c))) unique.set(key(c), c)
    publicChecks = [...unique.values()]
    // A decision exposed to the author, even just "did not pass", retires the
    // corresponding evidence. Keep it as a private regression check.
    const retired = new Map<string, Comparison>()
    for (const round of run.rounds ?? []) {
      const locked = round.comparisons.filter((c) => c.kind === 'validation')
      if (round.candidate === candidate) {
        // The writer may have added public probes before returning to the
        // earlier candidate. Match the old evidence by content, not position.
        if (round.evaluationPlan) {
          const old = round.comparisons.filter((c) => c.kind !== 'validation').map((c) => key(c.check))
          const current = publicChecks.map(key)
          const plan = structuredClone(round.evaluationPlan)
          for (const requirement of plan.requirements) {
            requirement.publicChecks = requirement.publicChecks
              .map((id) => current.indexOf(old[id - 1]) + 1)
              .filter((id) => id > 0)
          }
          run.evaluationPlan = plan
        } else delete run.evaluationPlan
        return locked
      }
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
    const supplied = reserved.length > 0 && !retired.size
    const independent = (run.policy ?? 'independent') === 'independent'
    const noInput = run.fileTask && !Object.keys(run.fileTask.inputs).length
    const noAutomaticFiles = noInput || publicChecks.some((c) => binary(c.fileTask))
    if (independent && engines.planEvidence && !noAutomaticFiles) {
      const assessment = { ...inputs(), publicChecks, generate: !supplied }
      const contextDigest = createHash('sha256')
        .update(JSON.stringify([run.goal, assessment.reference, publicChecks, assessment.generate]))
        .digest('hex')
      if (contextDigest !== run.evaluationPlan?.contextDigest) {
        try {
          const plan = await engines.planEvidence(assessment)
          signal.throwIfAborted()
          run.evaluationPlan = { ...plan, contextDigest }
          report('已按需求和公开案例整理验收要求。')
        } catch (e) {
          signal.throwIfAborted()
          if (!(e instanceof SubmissionIssue)) throw e
          run.evaluationPlan = {
            contextDigest,
            unavailable: true,
            requirements: [{ source: 'goal', requirement: run.goal, publicChecks: [] }],
            targets: [],
          }
          report('未能核实需求与案例的对应关系。会继续检查已指定的用例，不据此推断独立改善。')
        }
      }
    }
    const rows: Comparison[] = (run.reservedChecks ??= [])
    const add = async (check: Check, userProvided: boolean, target?: EvaluationPlan['targets'][number]) => {
      const duplicate =
        publicChecks.some((c) => key(c) === key(check)) ||
        rows.some((c) => key(c.check) === key(check)) ||
        records.usedForDevelopment(run.projectId!, check.prompt, check.fileTask)
      if (duplicate) throw new CheckIssue('验证场景与已用于改进的案例重合，需要另一条独立任务。')
      const c = await inspect(
        check,
        userProvided ? 'user' : 'agent',
        [...publicChecks, ...rows.map((c) => c.check)],
        'validation',
      )
      if (records.previouslyChecked(run.projectId!, check.prompt, check.fileTask)) c.source = 'history'
      if (target) {
        target.status =
          c.source !== 'history' && target.requirements.every((r) => c.review?.covers?.includes(r))
            ? 'verified'
            : 'unverified'
      }
      rows.push(c)
      report('已保存独立验题结果')
    }
    if (supplied) {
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
    } else if (noAutomaticFiles) {
      report(
        noInput
          ? '没有可变的输入文件，请另提供一组验收输入及期望。'
          : '二进制文件不自动出题，请提供不同情形的验收输入及期望。',
      )
    } else {
      publicChecks = [...publicChecks, ...Array.from(retired.values(), (c) => c.check)]
      // Older embedders may supply task creation without a planning engine.
      // In that case use their own criteria, never a fixed-size suite.
      const targets: EvaluationPlan['targets'] =
        run.evaluationPlan?.targets ??
        [...new Set(run.criteria)].map((purpose) => ({ purpose, requirements: [] })).slice(rows.length)
      if (!targets.length && !rows.length) report('没有找到可独立判定的新情形，请核对验收覆盖范围。')
      for (const target of targets) {
        if (target.status) continue
        report('独立会话依据尚需检验的业务条件设计新任务。')
        try {
          const check = await generateCheck(
            target.purpose,
            [...publicChecks, ...rows.map((c) => c.check)],
            feedback,
          )
          await add(check, false, target)
          feedback = undefined
        } catch (e) {
          signal.throwIfAborted()
          if (e instanceof NeedsClarification)
            throw new NeedsClarification('请确认验收所依据的规则、例外及优先级，现有材料不足以确定结果。')
          if (!(e instanceof CheckIssue || e instanceof SubmissionIssue)) throw e
          if (!run.evaluationPlan) {
            feedback = e.message
            throw e
          }
          // Invalid generated cases are not evidence. Preserve already locked
          // tasks and expose only the unmet public requirement to the user.
          target.status = 'unverified'
          report('有一项独立验收未通过验题，已标为未核实。')
        }
      }
    }
    return [...retired.values(), ...rows]
  }
  return { trial, probe, validation, history }
}
