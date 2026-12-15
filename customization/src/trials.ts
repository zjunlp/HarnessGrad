import type { Check, Comparison, Run } from '../contract.ts'
import { conditionTitle } from './acceptance-contract.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { checkFileContract, fileExamples, InvalidTaskInput } from './file-probes.ts'
import { binary, relabeled } from './evidence-overlap.ts'
import { caseKey, type Records } from './records.ts'
import { inspectPrompt, NeedsClarification, normalizePrompt, readCheck } from './checks.ts'
import { SubmissionIssue, type DecisionInput } from './planner.ts'
import type { Engines } from './experiment.ts'
import type { EvaluationPlan } from './evaluation-contract.ts'
import type { GenerationProgress, IndependentDraft } from './task-draft.ts'

export type { IndependentDraft } from './task-draft.ts'

export type Request = Pick<DecisionInput, 'model' | 'signal' | 'onUsage'>

export class CheckIssue extends Error {}
class IncorrectAnswer extends CheckIssue {}

const clarifyValidation = '请确认验收所依据的规则、例外及优先级，现有材料不足以确定结果。'

type IndependentRequest = {
  purpose: string
  prior: Check[]
  draft: IndependentDraft
  requirements: string[]
  check?: Check
  input?: IndependentDraft['input']
}

function key(c: Pick<Check, 'prompt' | 'fileTask'>) {
  return caseKey(c.prompt, c.fileTask)
}

// Recheck full submissions, including those loaded from a previous process.
function validateDraft(check: Check, prior: Check[], run: Run, validation: boolean): Check {
  const { fileTask } = check
  if (!!fileTask !== !!run.fileTask) throw new CheckIssue('请沿用原始任务的输入和交付类型。')
  try {
    const fields = readCheck(check)
    if (!fileTask) {
      if (validation) inspectPrompt(fields, run.goal, run.reference)
      return fields
    }
    const examples = fileExamples(prior)
    if (!examples.length) throw new CheckIssue('请先提供一份含输入文件的试用任务。')
    checkFileContract(check, examples)
    return { ...fields, fileTask }
  } catch (error) {
    if (error instanceof SubmissionIssue) throw new CheckIssue(error.message)
    throw error
  }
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
  // Development analyses may contain worked solutions. The evaluator derives
  // its answer independently from the user's reference and source documents.
  const reference = (validation = false) =>
    [
      run.reference,
      ...(run.sources ?? []).map((s) => JSON.stringify(s)),
      ...(validation ? [] : (run.evidence ?? []))
        .filter((e) => e.kind === 'passage' || e.kind === 'analysis')
        .map(({ code: _, receipt: _receipt, ...entry }) => JSON.stringify(entry)),
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  const inputs = (validation = false) => ({ ...request, goal: run.goal, reference: reference(validation) })
  const reserved = run.validation ? [run.validation, ...(run.additionalValidations ?? [])] : []
  const history = previousExamples(run, previous)
  let feedback: string | undefined
  let trialFeedback: string | undefined
  const inspect = async (
    check: Check,
    source: Comparison['source'],
    prior: Check[],
    kind: Comparison['kind'],
    requested?: string[],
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
      requested ??
      (validation && !run.evaluationPlan?.unavailable
        ? run.evaluationPlan?.requirements.map((r) => r.requirement)
        : undefined)
    const review = await engines.reviewTask({
      ...inputs(validation),
      check,
      userProvided,
      previous: prior.map((c) => c.prompt),
      ...(check.fileTask && { files: fileExamples(prior) }),
      ...(requirements && { requirements }),
      kind,
    })
    signal.throwIfAborted()
    if (
      requested?.length &&
      review.status === 'accept' &&
      (!Array.isArray(review.covers) || review.covers.some((r) => !requested.includes(r)))
    )
      throw new SubmissionIssue('验题未提交有效的要求覆盖范围。')
    const result: Comparison = {
      check,
      source,
      kind,
      review: {
        status: review.status,
        ...(userProvided && review.inputDomain && { inputDomain: review.inputDomain }),
        reason: review.reason,
        ...(requirements && { covers: requirements.filter((r) => review.covers?.includes(r)) }),
        ...(requirements && review.independentCoverage && {
          independentCoverage: requirements.filter(
            (r) => review.covers?.includes(r) && review.independentCoverage?.includes(r),
          ),
        }),
      },
    }
    // An explicit public example can be tried even when its coverage is in
    // dispute. Keep its warning visible and prevent automatic endorsement.
    if (
      validation &&
      userProvided &&
      (review.status === 'overlap' || (check.fileTask && review.status !== 'accept'))
    ) {
      report(
        review.status === 'overlap'
          ? '指定验收与已有任务重合，仍会核对结果，不计作独立证据。'
          : '指定文件的验收依据或预期尚未确认，仍会按指定文件核对。',
      )
      return result
    }
    if (kind === 'development' && userProvided && review.status !== 'accept') {
      report('按用户给出的案例试用，验题意见待核对。' + review.reason)
      return result
    }
    if (review.status === 'clarify' || (userProvided && review.status !== 'accept')) {
      // Never copy a hidden case or a generated answer into the next public goal.
      throw new NeedsClarification(validation ? clarifyValidation : (review.question ?? review.reason))
    }
    if (review.status === 'revise' && review.revise === 'answer') throw new IncorrectAnswer(review.reason)
    if (review.status !== 'accept') throw new CheckIssue(review.reason)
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
  const generateCheck = async (
    purpose: string,
    prior: Check[],
    { validation = true, ...progress }: GenerationProgress & { validation?: boolean; feedback?: string } = {},
  ) => {
    if (run.fileTask && prior.some((c) => binary(c.fileTask)))
      throw new CheckIssue('二进制文件不自动出题，请给出独立的验收输入和期望文件。')
    return engines.createTask({
      ...inputs(validation),
      ...progress,
      purpose,
      previous: prior.map((c) => c.prompt),
      ...(run.fileTask && { files: fileExamples(prior) }),
    })
  }
  const prepare = async (
    { purpose, prior, draft, check: submitted, input, requirements }: IndependentRequest,
    kind: 'validation' | 'development',
  ): Promise<Comparison> => {
    signal.throwIfAborted()
    const validation = kind === 'validation'
    const label = validation ? '独立验收' : '补测'
    const contextDigest = createHash('sha256')
      .update(JSON.stringify([run.goal, reference(validation), purpose, run.fileTask]))
      .digest('hex')
    if (draft.contextDigest && draft.contextDigest !== contextDigest) {
      delete draft.input
      delete draft.check
      delete draft.issue
    }
    draft.contextDigest = contextDigest
    const newInput = input && !isDeepStrictEqual(input, draft.input)
    if (newInput) {
      draft.input = input
      delete draft.check
      delete draft.issue
    }
    if (submitted) {
      draft.check = submitted
      delete draft.input
      delete draft.issue
    }
    draft.stage = draft.check ? 'review' : draft.input ? 'answer' : 'input'
    try {
      if (!draft.check) {
        const progress = newInput
          ? '已收到指定输入，正在独立推导答案'
          : draft.input
            ? '沿用已保存的输入，继续推导答案'
            : '正在设计新输入'
        report(label + progress)
        const check = await generateCheck(purpose, prior, {
          validation,
          feedback: draft.input ? undefined : draft.issue,
          resumeInput: draft.input,
          answerFeedback: draft.input && draft.issue,
          onInput(input) {
            signal.throwIfAborted()
            draft.input = input
            draft.stage = 'answer'
            delete draft.issue
            report(label + '输入已保存，等待独立推导答案')
          },
        })
        signal.throwIfAborted()
        draft.check = check
        draft.stage = 'review'
        delete draft.issue
      }
      const check = validateDraft(draft.check, prior, run, validation)
      draft.check = check
      const repeats = (other: Pick<Check, 'prompt' | 'fileTask'>) =>
        check.fileTask
          ? key(check) === key(other)
          : !other.fileTask && normalizePrompt(check.prompt) === normalizePrompt(other.prompt)
      const duplicate =
        prior.some(repeats) ||
        reserved.some(repeats) ||
        records.previouslyChecked(run.projectId ?? run.id, check.prompt, check.fileTask) ||
        (validation && records.usedForDevelopment(run.projectId ?? run.id, check.prompt, check.fileTask))
      if (duplicate) throw new CheckIssue('与已有任务重复，请改用其他场景。')
      report(label + '题稿已保存，等待验题')
      const result = await inspect(check, 'agent', prior, kind, validation ? requirements : undefined)
      if (requirements.length && !result.review?.covers?.length)
        throw new CheckIssue('验题未确认此题检验了列出的要求，请调整输入条件。')
      if (requirements.length && result.review?.independentCoverage?.length === 0)
        throw new CheckIssue('这道题对所选要求只重复了已有场景。请换用新的条件组合或边界。')
      delete draft.issue
      return result
    } catch (error) {
      signal.throwIfAborted()
      // Infrastructure failures propagate unchanged. A malformed submission
      // is retryable at this step. Only an actual rejection retires the draft.
      if (error instanceof SubmissionIssue && !(error instanceof InvalidTaskInput)) {
        draft.issue = error.message
        report(label + '提交未完成，已保留可继续的步骤')
        if (!validation && draft.stage === 'review')
          throw new SubmissionIssue('验题未提交有效结论。保留了未计分的题稿，沿用同一目的可以只重试验题。')
        if (!validation && draft.stage === 'answer')
          throw new SubmissionIssue('未收到有效的参考答案。沿用同一目的可以从已保存的输入继续推导。')
      } else if (
        error instanceof CheckIssue ||
        error instanceof InvalidTaskInput ||
        error instanceof NeedsClarification
      ) {
        const clarify = validation && error instanceof NeedsClarification
        draft.issue = clarify ? clarifyValidation : error.message
        const input = draft.input ?? (error instanceof InvalidTaskInput ? error.input : undefined)
        ;(draft.rejected ??= []).push({
          stage: draft.stage,
          reason: draft.issue,
          ...(draft.check ? { check: draft.check } : { input }),
        })
        if (error instanceof IncorrectAnswer && draft.check) {
          const { prompt, fileTask } = draft.check
          draft.input = { prompt, ...(fileTask && { inputs: fileTask.inputs }) }
        } else delete draft.input
        delete draft.check
        report(label + '题稿未通过，已保留未计分的记录')
        if (clarify) throw new NeedsClarification(clarifyValidation)
      }
      throw error
    }
  }
  const checkIndependent = (args: IndependentRequest) => prepare(args, 'validation')
  const probe = async (purpose: string, prior: Check[], input?: IndependentDraft['input']) => {
    if (run.probeDraft?.purpose !== purpose) run.probeDraft = { purpose }
    const row = await prepare(
      { purpose, prior, draft: run.probeDraft, input, requirements: [] },
      'development',
    )
    delete run.probeDraft
    return row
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
    if (engines.acceptanceSession && independent && !supplied)
      return [...retired.values(), ...(run.reservedChecks ?? [])]
    const noInput = run.fileTask && !Object.keys(run.fileTask.inputs).length
    const noAutomaticFiles = noInput || publicChecks.some((c) => binary(c.fileTask))
    if (independent && engines.planEvidence && !noAutomaticFiles) {
      const assessment = { ...inputs(true), publicChecks, generate: !supplied }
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
        engines.acceptanceSession && independent && userProvided
          ? run.acceptance?.conditions.filter((c) => c.kind === 'behavior').map(conditionTitle)
          : undefined,
      )
      if (records.previouslyChecked(run.projectId!, check.prompt, check.fileTask)) c.source = 'history'
      if (target) {
        target.status =
          c.source !== 'history' && target.requirements.every((r) =>
            (c.review?.independentCoverage ?? c.review?.covers)?.includes(r))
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
          const check = await generateCheck(target.purpose, [...publicChecks, ...rows.map((c) => c.check)], {
            feedback,
          })
          await add(check, false, target)
          feedback = undefined
        } catch (e) {
          signal.throwIfAborted()
          if (e instanceof NeedsClarification) throw new NeedsClarification(clarifyValidation)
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
  return { trial, probe, validation, checkIndependent, history }
}
