import { trialSignal } from './trial-control.ts'
import { digest } from './execution.ts'
import { currentGrading, prepareGrading } from './evaluation/engine.ts'
import { environmentMethod } from './evaluation/environment.ts'
import { bindScoring, reviewedEnvironmentRequirements } from './evaluation/plan.ts'
import { remainingComparison } from './evaluation/remaining.ts'
import { observe, type Progress } from './activity.ts'
import { researchReference, reviewLibrary } from './research-review.ts'
import type { Check, Comparison, Run } from '../contract.ts'
import { conditionTitle } from './acceptance-contract.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { checkFileContract, fileExamples, InvalidTaskInput } from './file-probes.ts'
import { deliveryPaths, hasFileReference } from './file-contract.ts'
import { serviceInput } from './service-contract.ts'
import { binary } from './evidence-overlap.ts'
import { sameRules } from './knowledge-state.ts'
import { caseKey, type Records } from './records.ts'
import { checkBrowserMode, NeedsClarification, readBoundCheck, readCheck } from './checks.ts'
import { reviewedCheck } from './protocol.ts'
import { SubmissionIssue, type DecisionInput } from './planner.ts'
import type { Engines } from './experiment.ts'
import type { EvaluationPlan } from './evaluation-contract.ts'
import type { GenerationProgress, IndependentDraft, ReviewFocus } from './task-draft.ts'

export type { IndependentDraft } from './task-draft.ts'

export type Request = Pick<DecisionInput, 'model' | 'signal' | 'onUsage' | 'onMetrics'>

export class CheckIssue extends Error {}
class RejectedTask extends CheckIssue {
  counterexample?: import('./evidence.ts').Counterexample
}
class IncorrectAnswer extends RejectedTask {}
class ScoringIssue extends CheckIssue {
  grading?: Comparison['grading']
}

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
function validateDraft(check: Check, prior: Check[], environment?: string): Check {
  const { fileTask } = check
  try {
    if (fileTask?.environment !== environment) throw new CheckIssue('请保留用户指定的任务环境，不能新增、更换或移除。')
    if (!fileTask) {
      checkBrowserMode(undefined, prior.some(example => !!example.fileTask?.service?.browser))
      if (prior[0]?.fileTask?.service) throw new CheckIssue('请保留任务服务，给出本次独立输入。')
      return readCheck(check)
    }
    const examples = fileExamples(prior)
    return readBoundCheck({ ...check, fileTask: checkFileContract(check, examples) }, { environment })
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
  // Legacy stored file cases used expected as a description. New requests
  // with a written reference explicitly carry a reply contract.
  if (fileTask && expected && (fileTask.reply || !deliveryPaths(fileTask).length))
    return {
      label,
      prompt,
      fileTask,
      expected,
      match: exact ? 'exact' : 'rubric',
      purpose: '按给定期望核对正文及交付文件',
      scoring: { criteria: [{ id: 'Q1', kind: exact ? 'text' : 'model', requirement: '回答正文', expected }] },
    }
  if (fileTask)
    return {
      label,
      prompt,
      fileTask,
      expected: Object.keys(fileTask.outputs).length ? '交付 ' + deliveryPaths(fileTask).join('、') : '',
      match: 'exact',
      purpose: fileTask.environment ? '核对环境执行结果与交付要求'
        : fileTask.service ? '核对服务操作和交付要求' : '按文件类型逐项核对交付内容',
    }
  return { label, prompt, expected, match: exact ? 'exact' : 'rubric', purpose: '按用户指定的期望结果核对' }
}

// Replay only assertions still supported by the review. A structured
// plan can retain independent criteria when one assertion is withdrawn.
export function replayable(row: Comparison): Comparison | undefined {
  // A sealed submission belongs to its original blind review. Copying its
  // check without the seal would silently dispatch both actors again.
  if (row.seal) return
  return remainingComparison(row)
}

function historicalRows(run: Run, previous?: Run): Comparison[] {
  if (!previous || !sameRules(previous, run, previous.selectedAttempt ?? 0)) return []
  return (previous.comparisons ?? []).flatMap((c) => {
    if (c.review && c.review.status !== 'accept') return []
    if (c.kind !== 'regression' && !(c.kind === 'development' && c.source === 'user')) return []
    const row = replayable(c)
    return row ? [row] : []
  })
}

// Verification prompts are owned by the evaluator. The coordinator can request
// new coverage but cannot inspect, replace or grade individual reserved tasks.
export function trials(
  run: Run,
  previous: Run | undefined,
  records: Records,
  engines: Engines,
  source: Request,
  report: Progress,
) {
  // One factory serves both authoring and independent review. Resolve the
  // signal inside the operation rather than when the session was created.
  const request = { ...source, get signal() { return trialSignal(source.signal) } }
  const projectId = run.projectId ?? run.id
  // Development analyses may contain worked solutions. The evaluator derives
  // its answer independently from the user's reference and source documents.
  const inputs = async (validation: boolean, ids?: string[], review = false) => {
    const library = review ? reviewLibrary(request.signal) : undefined
    const research = await researchReference(run, request.signal, validation, ids, library)
    const reference = [run.reference, research].filter(Boolean).join('\n\n') || undefined
    return { ...request, goal: run.goal, reference, ...(library?.size && { reviewLibrary: library }) }
  }
  const reserved = run.validation ? [run.validation, ...(run.additionalValidations ?? [])] : []
  // A private check or historical regression can use another profile. It
  // participates in replay detection, but cannot authorize a generated case.
  const sameEnvironment = (check: Check) => check.fileTask?.environment === run.fileTask?.environment
  let feedback: string | undefined
  let trialFeedback: string | undefined
  const verifyPlan = async (row: Comparison, prior?: Comparison['grading']) => {
    const { check, review } = row
    if (!check.scoring && !review?.controls?.length && !review?.pendingEvidence?.length &&
        !review?.origins?.some(origin => origin.delivery === environmentMethod.id)) return row
    try {
      const aliases = new Map(run.acceptance?.conditions.map((c) => [c.id, conditionTitle(c)]))
      if (check.scoring) check.scoring = bindScoring(check, review, aliases)
    } catch (error) {
      if (error instanceof SubmissionIssue) throw new ScoringIssue(error.message)
      throw error
    }
    const record = await observe(report, { work: 'grading' }, '用检查样例验证评分方案', () =>
      prepareGrading(row, { ...request, grade: engines.grade }, prior),
    )
    if (record.status !== 'validated') {
      const reason = record.reason ?? '评分方案未通过检查。'
      report('评分方案核对未通过，已停止该项试用。')
      // The writer cannot repair a user-owned evaluator. Returning this as
      // a tool argument error would keep resubmitting the same program.
      if (row.source === 'user' && check.scoring) {
        if (row.kind === 'development') run.rejectedGrading = record
        throw new Error(
          row.kind === 'validation' ? '用户提供的验收评分方案未能通过检查，请核对方案和运行环境。' : reason,
        )
      }
      const error = new ScoringIssue(reason)
      error.grading = record
      throw error
    }
    if (row.kind === 'development' && row.source === 'user') delete run.rejectedGrading
    return row
  }
  const inspect = async (
    check: Check,
    source: Comparison['source'],
    prior: Check[],
    kind: Comparison['kind'],
    requested?: string[],
    draft?: IndependentDraft,
  ): Promise<Comparison> => {
    request.signal.throwIfAborted()
    const userProvided = source === 'user'
    const validation = kind === 'validation'
    if (run.protocol) check = { ...check, protocol: run.protocol }
    // A fixed, user-owned acceptance contract needs no interpretation. Keep
    // semantic review for generated checks, rubrics and independent claims.
    const fixed = userProvided && run.policy === 'specified' && (check.match === 'exact' || !!check.scoring)
    if (fixed || (check.fileTask && userProvided && !validation)) {
      report(
        check.fileTask?.environment ? '核对指定环境中的执行结果与交付要求'
          : check.fileTask?.service ? '核对指定的服务操作与交付要求' : check.scoring
          ? '核对用户指定的评分方案'
          : check.fileTask
            ? '按用户指定的文件和期望内容核对交付'
            : '按用户指定答案逐字核对，不推断新场景表现',
      )
      return verifyPlan({ check, source, kind })
    }
    if (binary(check.fileTask) || (check.fileTask && prior.some((p) => binary(p.fileTask)))) {
      const reason = '二进制文件不交给验题模型。仍按指定文件核对，未确认独立性。'
      if (!userProvided) throw new CheckIssue(reason)
      report(reason)
      return verifyPlan({ check, source, kind, review: { status: 'overlap', reason } })
    }
    const label = validation
      ? '独立验题，核对验收题的依据、答案和输入是否复用'
      : '独立验题，核对试用案例与业务要求'
    const requirements =
      requested ??
      (!validation
        ? check.protocol?.requirements
            .filter((r) => r.source === 'goal' || r.authorityQuote)
            .map((r) => r.quote + '（' + r.comparison + '）')
        : undefined) ??
      (validation && !run.evaluationPlan?.unavailable
        ? run.evaluationPlan?.requirements.map((r) => r.requirement)
        : undefined) ??
      (validation && userProvided && check.scoring ? [] : undefined)
    // The input writer and answer derivation never see the private hypotheses.
    const space = validation ? run.acceptance : undefined
    const scope = space?.conditions.flatMap((condition) => {
      const requirement = (requirements?.indexOf(conditionTitle(condition)) ?? -1) + 1
      return requirement ? [{ condition, requirement }] : []
    }) ?? []
    const risks = space?.risks?.flatMap(({ id, conditionId, hypothesis, purpose, scope: level, criterion, targetFiles }) => {
      const requirement = scope.find(({ condition }) => condition.id === conditionId)?.requirement
      return requirement ? [{
        id, requirement, hypothesis, purpose, scope: level, ...(criterion && { criterion }), ...(targetFiles && { targetFiles }),
      }] : []
    })
    const fixedRequirements = scope.filter(({ condition }) => condition.verification === 'fixed').map((s) => s.requirement)
    const reviewScope = {
      ...(risks?.length && { risks }),
      ...(fixedRequirements.length && { fixedRequirements }),
    }
    const inspectDraft = (focus?: ReviewFocus) =>
      observe(
        report,
        { work: 'review' },
        focus ? '独立复核拟退回题稿的依据和原文' : label,
        async () =>
          engines.reviewTask({
            ...await inputs(validation, draft?.evidenceIds, true),
            userReference: run.reference ?? '',
            ...(focus && { focus, verification: draft?.review?.verification, log: report }),
            ...(check.protocol && { protocol: check.protocol }),
            check,
            userProvided,
            previous: prior.map((c) => c.prompt),
            ...(check.fileTask && { files: fileExamples(userProvided ? prior : prior.filter(sameEnvironment)) }),
            ...(requirements && { requirements }),
            ...reviewScope,
            ...(validation && draft && {
              repair: {
                scope: digest([projectId, run.id, run.conversation?.revision, run.acceptance?.id,
                  run.rounds?.length ?? 0, run.selectedAttempt ?? 0, userProvided, draft.contextDigest]),
                saved: draft.reviewAttempt,
                save(attempt) {
                  if (!attempt) {
                    delete draft.reviewAttempt
                    return
                  }
                  draft.reviewAttempt = attempt
                  report(attempt.stopped
                    ? '独立验题仍有相同问题，已停止重复提交。'
                    : '已在独立验题会话内保留提交，等待修正。')
                },
              },
            }),
            kind,
          }),
        (review) => review.status === 'revise' || review.status === 'clarify',
      )
    // The author's scoring tests stay out of the independent review. Changing
    // only those tests must still revalidate the evaluator, without asking the
    // reviewer to derive the reference again or invent a fresh set of controls.
    const reviewDigest = draft && createHash('sha256').update(JSON.stringify([
      draft.contextDigest, prior.map((item) => key(item)), requirements,
      ...(Object.keys(reviewScope).length ? [reviewScope] : []),
      request.model.model, request.model.baseUrl, request.model.wireApi, request.model.thinkingLevel,
      { ...check, scoring: check.scoring && { ...check.scoring, tests: undefined } },
    ])).digest('hex')
    const cached = draft?.reviewed && draft.reviewed.digest === reviewDigest &&
      (!draft.scoringFailure || validation) ? draft.reviewed : undefined
    let review: Awaited<ReturnType<Engines['reviewTask']>> =
      cached ? structuredClone(cached.review) : await inspectDraft(draft?.review?.focus)
    request.signal.throwIfAborted()
    // A matching quote identifies the location, not whether it is wrong.
    // Recheck the untouched draft without the first reviewer's conclusion.
    if (!draft?.review && !userProvided && review.status === 'revise' && review.counterexample) {
      const { dimension, basis, excerpt } = review.counterexample
      const focus = { dimension, basis, excerpt }
      if (draft) draft.review = { focus, verification: {} }
      review = await inspectDraft(focus)
    }
    request.signal.throwIfAborted()
    if (
      requested?.length &&
      !(userProvided && check.scoring) &&
      review.status === 'accept' &&
      (!Array.isArray(review.covers) || review.covers.some((r) => !requested.includes(r)))
    )
      throw new SubmissionIssue('验题未提交有效的要求覆盖范围。')
    const literalBasis = review.literalBasis?.trim()
    if (literalBasis && !run.goal.includes(literalBasis) && !run.reference?.includes(literalBasis))
      throw new SubmissionIssue('逐字要求缺少原始需求或所附资料的依据。')
    if (userProvided && check.scoring && requirements) {
      // Bind by reviewer-selected IDs, never by criterion order. A partial or
      // contradictory association must not change the user's executable plan.
      const { criteria } = check.scoring
      const covered = new Set(Array.isArray(review.covers) ? review.covers : [])
      const aliases = new Map(run.acceptance?.conditions.map((c) => [c.id, conditionTitle(c)]))
      for (const rule of check.protocol?.requirements ?? [])
        aliases.set(rule.id, rule.quote + '（' + rule.comparison + '）')
      const bindings =
        review.criterionBindings ??
        criteria.map(({ id, requirement }) => ({
          id,
          requirement: requirements.indexOf(requirement) + 1,
        }))
      const titles = new Map<string, string>()
      for (const { id, requirement } of bindings) {
        const title = Number.isSafeInteger(requirement) && requirements[requirement - 1]
        if (title && covered.has(title)) titles.set(id, title)
      }
      const complete =
        review.status === 'accept' &&
        bindings.length === criteria.length &&
        new Set([...titles.values(), ...reviewedEnvironmentRequirements(check, review)]).size === covered.size &&
        criteria.every(({ id, requirement, kind }) => {
          const title = titles.get(id)
          const registered = requirements.includes(requirement) ? requirement : aliases.get(requirement)
          if (!title || (registered && registered !== title)) return false
          return (
            kind !== 'python' ||
            ['pass', 'fail'].every((status) => review.controls?.some((test) => test.expected[id] === status))
          )
        })
      if (complete) {
        check = {
          ...check,
          originalRequirements: Object.fromEntries(criteria.map((c) => [c.id, c.requirement])),
          scoring: {
            ...check.scoring,
            criteria: criteria.map((c) => ({ ...c, requirement: titles.get(c.id)! })),
          },
        }
      } else {
        const reason = '用户判项与验收要求的对应关系或独立检查未确认，保留原评分方案，不计独立证据。'
        report(reason)
        review = {
          ...review,
          reason: review.reason + reason,
          covers: [],
          independentCoverage: [],
          novelCoverage: [],
        }
      }
    }
    const result: Comparison = {
      check: reviewedCheck(check, review, userProvided),
      source,
      kind,
      review: {
        status: review.status,
        reason: review.reason,
        ...(review.origins && { origins: review.origins }),
        ...(review.pendingEvidence?.length && { pendingEvidence: review.pendingEvidence }),
        ...(draft?.evidenceIds?.length && { sourceEvidenceIds: [...draft.evidenceIds] }),
        ...(review.controls?.length && { controls: review.controls }),
        ...(literalBasis && { literalBasis }),
        ...(requirements && { covers: requirements.filter((r) => review.covers?.includes(r)) }),
        ...(requirements &&
          review.independentCoverage && {
            independentCoverage: requirements.filter(
              (r) => review.covers?.includes(r) && review.independentCoverage?.includes(r),
            ),
          }),
        ...(requirements &&
          review.novelCoverage && {
            novelCoverage: requirements.filter(
              (r) => review.covers?.includes(r) && review.novelCoverage?.includes(r),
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
      return verifyPlan(result)
    }
    if (kind === 'development' && userProvided && review.status !== 'accept') {
      report('按用户给出的案例试用，验题意见待核对。' + review.reason)
      return verifyPlan(result)
    }
    if (review.status === 'clarify' || (userProvided && review.status !== 'accept')) {
      // Never copy a hidden case or a generated answer into the next public goal.
      throw new NeedsClarification(validation ? clarifyValidation : (review.question ?? review.reason))
    }
    if (review.status !== 'accept') {
      const error =
        review.revise === 'answer' ? new IncorrectAnswer(review.reason) : new RejectedTask(review.reason)
      error.counterexample = review.counterexample
      throw error
    }
    if (!draft || !reviewDigest) return verifyPlan(result)
    draft.reviewed = { digest: reviewDigest, review: structuredClone(review) }
    if (cached?.grading && currentGrading({ ...result, grading: cached.grading }, request))
      result.grading = cached.grading
    const verified = await verifyPlan(result, draft.scoringFailure?.grading ?? cached?.grading)
    draft.reviewed.grading = verified.grading
    delete draft.scoringFailure
    return verified
  }
  const makeTrial = async (evidenceIds?: string[], purpose?: string): Promise<Comparison> => {
    const { trial, expected } = run
    if (run.policy === 'trial' && trial && !expected && !hasFileReference(run.fileTask) && !run.scoring) {
      run.criteria = ['只展示两版实际输出，未指定评分依据']
      return {
        kind: 'development',
        source: 'user',
        check: {
          label: '用户试用', purpose: '查看输出', prompt: trial, expected: '', match: 'rubric',
          ...(run.fileTask && { fileTask: run.fileTask }),
        },
      }
    }
    const result =
      trial && (expected || run.fileTask || run.scoring)
        ? {
            development: specified(trial, expected ?? '', run.exact, undefined, run.fileTask, run.scoring),
            criteria: run.scoring
              ? [...new Set(run.scoring.criteria.map((c) => c.requirement))]
              : run.fileTask
                ? [
                    ...(expected ? ['核对回答正文'] : []),
                    ...(run.fileTask.environment ? ['按指定任务环境中各组件的实际执行结果核对'] : []),
                    ...(run.fileTask.service?.routes.some(r => r.expect) ? ['按完整记录核对要求和禁止的服务操作'] : []),
                    ...(Object.keys(run.fileTask.outputs).length
                      ? ['核对参考文件 ' + Object.keys(run.fileTask.outputs).join('、')]
                      : expected || hasFileReference(run.fileTask) ? [] : ['未提供内容判据，仅核对交付形式']),
                  ]
                : ['按给定期望检查试用结果'],
          }
        : await observe(report, { work: 'authoring' }, '设计公开试用及核对方法', async () =>
            engines.designChecks({
              ...request,
              goal: run.goal,
              reference: run.reference,
              research: await researchReference(run, request.signal, false, evidenceIds),
              trial,
              expected,
              exact: run.exact,
              developmentOnly: true,
              ...(purpose && { purpose }),
              ...(trialFeedback && { feedback: trialFeedback }),
            }),
          )
    if (result.development.fileTask?.environment !== run.fileTask?.environment)
      throw new CheckIssue('公开试用只能使用用户指定的任务环境。')
    const check: Check = {
      ...result.development,
      inputSource: trial ? 'user' : 'agent',
      ...(result.development.fileTask?.service && { serviceSource: run.fileTask?.service ? 'user' : 'agent' }),
      ...('protocol' in result && result.protocol && { protocol: result.protocol }),
    }
    if (reserved.some((c) => key(c) === key(check)))
      throw new CheckIssue('试用与保留案例重合，请用另一条试用案例。')
    const c = await inspect(
      check,
      expected || run.fileTask || run.scoring ? 'user' : 'agent',
      [],
      'development',
      undefined,
      evidenceIds && { evidenceIds },
    )
    if (check.protocol) run.protocol = check.protocol
    run.trial = check.prompt
    if (check.fileTask) run.fileTask = check.fileTask
    run.criteria = result.criteria
    return c
  }
  const trial = async (evidenceIds?: string[], purpose?: string) => {
    try {
      return await makeTrial(evidenceIds, purpose)
    } catch (error) {
      if (error instanceof CheckIssue || error instanceof SubmissionIssue) trialFeedback = error.message
      throw error
    }
  }
  const generateCheck = async (
    purpose: string,
    prior: Check[],
    { validation = true, evidenceIds, ...progress }: GenerationProgress & { validation?: boolean; feedback?: string; evidenceIds?: string[] } = {},
  ) => {
    if (run.fileTask && prior.some((c) => binary(c.fileTask)))
      throw new CheckIssue('二进制文件不自动出题，请给出独立的验收输入和期望文件。')
    const examples = prior.filter(sameEnvironment)
    const browserRequired = !!run.fileTask?.service?.browser || examples.some(c => c.fileTask?.service?.browser)
    const environment = run.fileTask?.environment
    if (progress.resumeInput?.environment !== undefined && progress.resumeInput.environment !== environment)
      throw new InvalidTaskInput('已保存的输入与用户指定的任务环境不符。')
    const check = await observe(report, { work: 'authoring' }, validation ? '生成独立验收任务' : '生成补充试用', async () =>
      engines.createTask({
        ...await inputs(validation, evidenceIds),
        ...(run.protocol && { protocol: run.protocol }),
        // Public and private authoring never borrow one another's evaluator code.
        reusableScoring: (run.comparisons ?? []).findLast(
          (c) =>
            c.kind === (validation ? 'validation' : 'development') &&
            c.source === 'agent' &&
            c.grading?.status === 'validated' &&
            !!c.check.scoring &&
            !c.reassessment,
        )?.check.scoring,
        ...progress,
        purpose,
        previous: examples.map((c) => c.prompt),
        ...((run.fileTask || browserRequired) && { files: fileExamples(examples) }),
      }),
    )
    // Older embedders may provide their own task author and bypass file probes.
    checkBrowserMode(check.fileTask?.service, browserRequired || !!progress.resumeInput?.service?.browser)
    if (check.fileTask?.environment !== environment)
      throw new InvalidTaskInput('请保留用户指定的任务环境，不能新增、更换或移除。')
    return check
  }
  const prepare = async (
    { purpose, prior, draft, check: submitted, input, requirements }: IndependentRequest,
    kind: 'validation' | 'development',
  ): Promise<Comparison> => {
    request.signal.throwIfAborted()
    const validation = kind === 'validation'
    const label = validation ? '独立验收' : '补测'
    const contextDigest = createHash('sha256')
      .update(
        JSON.stringify([run.goal, (await inputs(validation, draft.evidenceIds)).reference, purpose, run.fileTask, run.protocol, requirements]),
      )
      .digest('hex')
    if (draft.contextDigest && draft.contextDigest !== contextDigest) {
      delete draft.input
      delete draft.check
      delete draft.issue
      delete draft.reviewed
      delete draft.reviewAttempt
      delete draft.scoringFailure
    }
    draft.contextDigest = contextDigest
    const newInput = input && !isDeepStrictEqual(input, draft.input)
    if (newInput) {
      draft.input = input
      delete draft.check
      delete draft.issue
      delete draft.reviewed
      delete draft.reviewAttempt
      delete draft.scoringFailure
    }
    const previousCheck = draft.check
    if (submitted) {
      draft.check = submitted
      delete draft.input
      delete draft.issue
    }
    if (!draft.check) delete draft.review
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
          evidenceIds: draft.evidenceIds,
          requirements,
          feedback: draft.input ? undefined : draft.issue,
          resumeInput: draft.input,
          answerFeedback: draft.input && draft.issue,
          onInput(input) {
            request.signal.throwIfAborted()
            draft.input = input
            draft.stage = 'answer'
            delete draft.issue
            report(label + '输入已保存，等待独立推导答案')
          },
        })
        request.signal.throwIfAborted()
        draft.check = check
        draft.stage = 'review'
        delete draft.issue
      }
      const check = validateDraft(draft.check, prior.filter(sameEnvironment), run.fileTask?.environment)
      // Compare the two canonical drafts. Unset optional fields do not
      // survive persistence and must not discard an unfinished review.
      if (submitted && !isDeepStrictEqual(previousCheck, check)) delete draft.review
      draft.check = check
      const identity = key(check)
      const repeats = (other: Pick<Check, 'prompt' | 'fileTask'>) => identity === key(other)
      const duplicate =
        prior.some(repeats) ||
        reserved.some(repeats) ||
        records.previouslyChecked(projectId, check.prompt, check.fileTask) ||
        (validation && records.usedForDevelopment(projectId, check.prompt, check.fileTask))
      if (duplicate) throw new CheckIssue('与已有任务重复，请改用独立输入。')
      report(label + '题稿已保存，等待验题')
      const result = await inspect(check, 'agent', prior, kind, validation ? requirements : undefined, draft)
      if (requirements.length && !result.review?.covers?.length)
        throw new CheckIssue('验题未确认此题检验了列出的要求，请调整输入条件。')
      delete draft.issue
      return result
    } catch (error) {
      request.signal.throwIfAborted()
      // Infrastructure failures propagate unchanged. A malformed submission
      // is retryable at this step. Only an actual rejection retires the draft.
      if (error instanceof ScoringIssue && draft.check) {
        // An evaluator defect says nothing about the input or answer key.
        // Retain both, even after a failed control on a complete first draft.
        draft.issue = error.message
        draft.scoringFailure = { reason: error.message, grading: error.grading }
        report(label + '评分方案待修正，已保留输入、参考和审核依据。')
      } else if (error instanceof SubmissionIssue && !(error instanceof InvalidTaskInput)) {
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
          ...(validation &&
            error instanceof RejectedTask &&
            error.counterexample && {
              counterexample: error.counterexample,
            }),
          ...(draft.check ? { check: draft.check } : { input }),
        })
        if (error instanceof IncorrectAnswer && draft.check) {
          const { prompt, fileTask } = draft.check
          draft.input = {
            prompt,
            ...(fileTask && { inputs: fileTask.inputs }),
            ...(fileTask?.environment && { environment: fileTask.environment }),
            ...(fileTask?.service && { service: serviceInput(fileTask.service) }),
            ...(fileTask?.deliverables && { deliverables: fileTask.deliverables }),
            ...(fileTask?.reply && { reply: fileTask.reply }),
          }
        } else delete draft.input
        delete draft.check
        delete draft.review
        delete draft.reviewed
        delete draft.reviewAttempt
        delete draft.scoringFailure
        report(label + '题稿未通过，已保留未计分的记录')
        if (clarify) throw new NeedsClarification(clarifyValidation)
      }
      throw error
    }
  }
  // A historical copy can predate a ruling on the same input. Keep that
  // input in private duplicate review even after it leaves the replay set.
  function withdrawnChecks() {
    const withdrawn = new Map<string, Check>()
    for (const round of run.rounds ?? [])
      for (const row of round.comparisons)
        if (row.kind === 'validation' && !replayable(row)) withdrawn.set(key(row.check), row.check)
    return withdrawn
  }
  const checkIndependent = (args: IndependentRequest) => {
    const withdrawn = withdrawnChecks()
    for (const check of args.prior) withdrawn.delete(key(check))
    return prepare({ ...args, prior: [...args.prior, ...withdrawn.values()] }, 'validation')
  }
  const probe = async (purpose: string, prior: Check[], input?: IndependentDraft['input'], evidenceIds?: string[]) => {
    if (run.probeDraft?.purpose !== purpose) run.probeDraft = { purpose }
    if (evidenceIds) run.probeDraft.evidenceIds = evidenceIds
    const row = await prepare(
      { purpose, prior, draft: run.probeDraft, input, requirements: [] },
      'development',
    )
    delete run.probeDraft
    return row
  }
  const privateReview = !!engines.acceptanceSession && (run.policy ?? 'independent') === 'independent'
  function requireFresh(check: Check, prior: Check[]) {
    if (prior.some((c) => key(c) === key(check)) ||
        records.usedForDevelopment(projectId, check.prompt, check.fileTask))
      throw new CheckIssue('验证输入与已有任务重复，需要另一条独立任务。')
  }
  // A pending slot is always identified by its position in the user's set,
  // even if an earlier slot had no valid review when the run was paused.
  const inspectReserved = async (index: number, prior: Check[]) => {
    request.signal.throwIfAborted()
    const c = reserved[index - 1]
    if (!Number.isSafeInteger(index) || !c) throw new CheckIssue('请指定已有的预留输入编号。')
    const check = specified(c.prompt, c.expected ?? '', c.exact,
      '用户指定验证' + (reserved.length > 1 ? ' ' + index : ''), c.fileTask, c.scoring)
    let draft: IndependentDraft | undefined
    if (privateReview) {
      const drafts = (run.reservedDrafts ??= reserved.map(() => ({})))
      draft = (drafts[index - 1] ??= {})
      draft.stage = 'review'
      draft.check = check
      draft.contextDigest = digest([run.id, run.conversation?.revision, run.acceptance?.id, run.goal,
        (await inputs(true)).reference, run.protocol, index])
    }
    requireFresh(check, prior)
    const requirements = privateReview
      ? run.acceptance?.conditions.filter((c) => c.kind === 'behavior').map(conditionTitle)
      : undefined
    const row = await inspect(check, 'user', prior, 'validation', requirements, draft)
    if (records.previouslyChecked(projectId, check.prompt, check.fileTask)) row.source = 'history'
    if (privateReview) row.reservedIndex = index
    const group = run.acceptance?.casePlan?.items.find(item => item.reservedInputs?.includes(index))
    if (group) {
      row.planId = group.id
      row.planSample = group.reservedInputs!.indexOf(index) + 1
      if (group.method === 'selected') row.candidateOnly = true
    }
    return row
  }
  const reviewReserved = async (index: number) => {
    if (!privateReview || !run.pendingReviews?.includes(index))
      throw new CheckIssue('请指定本轮待核对的预留输入。')
    if (reserved[index - 1] && withdrawnChecks().has(key(reserved[index - 1])))
      throw new CheckIssue('这份预留输入在先前验收中仍密封或已撤回。不能重新派发，请保留未核实状态。')
    const prior = [...(run.comparisons ?? []), ...(run.unmeasuredProbes ?? []), ...historicalRows(run, previous)]
    const unique = new Map(prior.map(({ check }) => [key(check), check]))
    try {
      return await inspectReserved(index, [...unique.values()])
    } catch (error) {
      request.signal.throwIfAborted()
      if (!(error instanceof SubmissionIssue)) throw error
      throw new CheckIssue('预留题未取得有效验题结论，已保留进度。相同材料反复提交无效时请保留此项缺口。')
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
    const rounds = run.rounds ?? []
    const prior = rounds.findLast((r) => r.candidate === candidate)
    const locked = prior?.comparisons.filter((c) => c.kind === 'validation' && !c.seal) ?? []
    const known = new Set(locked.map((c) => key(c.check)))
    const withdrawn = withdrawnChecks()
    // Returning to an older candidate also needs regressions discovered
    // since its last submission. Never replace its own sealed measurements.
    for (const round of rounds.slice(prior ? rounds.indexOf(prior) + 1 : 0)) {
      for (const old of round.comparisons) {
        if (old.kind !== 'validation') continue
        const id = key(old.check)
        if (known.has(id) || withdrawn.has(id)) continue
        const active = replayable(old)
        if (!active) continue
        retired.set(id, {
          kind: 'validation',
          source: 'history',
          check: active.check,
          review: active.review,
          original: active.original,
          ...(active.executionIds?.original && {executionIds:{original:active.executionIds.original}}),
          ...(active.grading && { grading: active.grading }),
          originalVerdict: active.originalVerdict,
        })
      }
    }
    // Feedback retires measured cases, not all user inputs in their batch.
    // Rebuild outstanding slots from the actual comparisons, even on reselect.
    // A fresh private review binds them to the active plan after its restoration.
    if (privateReview && rounds.length) {
      const held = new Set([...known, ...retired.keys()])
      const pending = reserved.flatMap((c, i) => held.has(key(c)) ? [] : [i + 1])
      if (pending.length) run.pendingReviews = pending
      else delete run.pendingReviews
    }
    if (prior) {
      // Newly added public probes can change the comparison numbers.
      if (prior.evaluationPlan) {
        const old = prior.comparisons.filter((c) => c.kind !== 'validation').map((c) => key(c.check))
        const current = publicChecks.map(key)
        const plan = structuredClone(prior.evaluationPlan)
        for (const requirement of plan.requirements) {
          requirement.publicChecks = requirement.publicChecks
            .map((id) => current.indexOf(old[id - 1]) + 1)
            .filter((id) => id > 0)
        }
        run.evaluationPlan = plan
      } else delete run.evaluationPlan
      return [...structuredClone(locked), ...retired.values()]
    }
    if (privateReview && rounds.length) return [...retired.values()]
    const supplied = reserved.length > 0 && !retired.size
    const independent = (run.policy ?? 'independent') === 'independent'
    if (engines.acceptanceSession && independent && !supplied)
      return [...retired.values(), ...(run.reservedChecks ?? [])]
    const noAutomaticFiles = publicChecks.some((c) => binary(c.fileTask))
    if (independent && engines.planEvidence && !noAutomaticFiles) {
      const assessment = { ...await inputs(true), publicChecks, generate: !supplied }
      const contextDigest = createHash('sha256')
        .update(JSON.stringify([run.goal, assessment.reference, publicChecks, assessment.generate]))
        .digest('hex')
      if (contextDigest !== run.evaluationPlan?.contextDigest) {
        try {
          const plan = await observe(report, { work: 'acceptance' }, '规划独立验收', () =>
            engines.planEvidence!(assessment),
          )
          request.signal.throwIfAborted()
          run.evaluationPlan = { ...plan, contextDigest }
          report('已按需求和公开案例整理验收要求。')
        } catch (e) {
          request.signal.throwIfAborted()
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
    if (supplied) {
      for (const [i, c] of reserved.entries()) {
        const index = i + 1
        if (rows.some(row => row.reservedIndex === index ||
          (row.reservedIndex === undefined && key(row.check) === key(c)))) continue
        if (privateReview && run.pendingReviews?.includes(index)) continue
        try {
          rows.push(await inspectReserved(index, [...publicChecks, ...rows.map(row => row.check)]))
        } catch (error) {
          request.signal.throwIfAborted()
          if (!privateReview || !(error instanceof CheckIssue || error instanceof SubmissionIssue)) throw error
          ;(run.pendingReviews ??= []).push(index)
          report('一份预留输入的验题尚未完成，已保留进度，继续核对其余任务。')
          continue
        }
        report('已保存独立验题结果')
      }
    } else if (run.policy === 'repair' || run.policy === 'specified') {
      return [...retired.values()]
    } else if (noAutomaticFiles) {
      report('二进制文件不自动出题，请提供独立的验收输入及期望。')
    } else {
      publicChecks = [...publicChecks, ...Array.from(retired.values(), (c) => c.check), ...withdrawn.values()]
      // Older embedders may supply task creation without a planning engine.
      // In that case use their own criteria, never a fixed-size suite.
      const targets: EvaluationPlan['targets'] =
        run.evaluationPlan?.targets ??
        [...new Set(run.criteria)].map((purpose) => ({ purpose, requirements: [] })).slice(rows.length)
      if (!targets.length && !rows.length) report('没有找到可独立判定的输入，请核对验收覆盖范围。')
      for (const target of targets) {
        if (target.status) continue
        report('独立会话依据尚需检验的业务条件设计新任务。')
        try {
          const check = await generateCheck(target.purpose, [...publicChecks, ...rows.map((c) => c.check)], {
            feedback,
          })
          const prior = [...publicChecks, ...rows.map(row => row.check)]
          requireFresh(check, prior)
          const row = await inspect(check, 'agent', prior, 'validation')
          if (records.previouslyChecked(projectId, check.prompt, check.fileTask)) row.source = 'history'
          target.status = row.source !== 'history' && target.requirements.every((r) => row.review?.covers?.includes(r))
            ? 'verified' : 'unverified'
          rows.push(row)
          report('已保存独立验题结果')
          feedback = undefined
        } catch (e) {
          request.signal.throwIfAborted()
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
  return {
    trial,
    probe,
    validation,
    reviewReserved,
    checkIndependent,
    // Selection can change between development, validation and another revision.
    get history() {
      return historicalRows(run, previous).map((row) => row.check)
    },
    get regressions() {
      return historicalRows(run, previous)
    },
  }
}
