import { trialReceipts } from '../trial-execution.ts'
import { prepareProbe } from '../prepare-probe.ts'
import { comparisonCaseId } from '../opinions.ts'
import { publicCase } from '../public-cases.ts'
import { verifiedPublicObservation } from '../public-execution-evidence.ts'
import { isUngradedTrial } from '../assessment-score.ts'
import { acceptedProbe, publicOrigin, readyProbe } from './probe-target.ts'
import { confirmed, outcome, withToolValidation, startEffect, validationFailure } from '../tool-operations.ts'
import type { Comparison, Run, Skill } from '../../contract.ts'
import { appendEvaluation, evaluationFields, evaluationInstructions } from '../supplemental-evaluation.ts'
import { conditionTitle, type AcceptanceSpace, type Runner } from '../acceptance-contract.ts'
import { comparisonGroupId, developmentFilesRevoked } from '../controls.ts'
import { evaluationFile } from '../acceptance-resources.ts'
import { withActivity, type Progress } from '../activity.ts'
import { browserAuthoring } from '../checks.ts'
import { AuthoringQuestion, authoringFeedback } from '../review-session.ts'
import { taskBrowserStatus } from '../environments/task-browser.ts'
import { prepareGrading } from '../evaluation/engine.ts'
import { checkReferenceFiles, resolveEvaluationScripts } from '../evaluation/library.ts'
import { scoringInstructions } from '../evaluation/authoring.ts'
import { digest } from '../execution.ts'
import { gradingMaterials, trialFileSelection } from '../trial-materials.ts'
import { evidenceSelection } from '../research-review.ts'
import { privateContent } from '../planner-data.ts'
import { SubmissionIssue, type AgentTool } from '../planner.ts'
import { caseKey, type Records } from '../records.ts'
import { rowRevoked } from './observations.ts'
import { pendingRepeats, requestRepeats } from '../repeat-plan.ts'
import { researchSecret } from '../research-privacy.ts'
import { needsDeliveryReview } from '../review-policy.ts'
import { bindComparisonSample, summarizeSampleStatus } from '../sample-operations.ts'
import { probeFilesSchema, probeInstructions } from '../probe-request.ts'
import { taskServiceSchema } from '../service-contract.ts'
import {
  CheckIssue,
  createDirectComparison,
  hasObservedSide,
  parseDirectStringArray,
  runBatchTrials,
  trialSpecificationDifferences,
  type DirectTrialSpec,
} from '../trials.ts'
import { checkProbeInput } from './probes-privacy.ts'

type Args = Record<string, unknown>
const text = { type: 'string', minLength: 1 }
const files = { type: 'object', additionalProperties: { type: 'string' } }
const index = { type: 'integer', minimum: 1 }
const writes = new WeakMap<AcceptanceSpace, Promise<void>>()

function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0
}

function label(value: unknown, fallback?: string) {
  if (value === undefined && fallback) return fallback
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed())
    throw new CheckIssue('请说明试用目的或复答理由。')
  return value.trim()
}

function summary(run: Run, comparison: number, row: Comparison, selected: 'candidate' | 'original') {
  const covers = row.review?.covers
  const conditions = run.acceptance?.conditions ?? []
  const boundConditionIds = conditions.filter(c => c.kind === 'behavior' && covers?.includes(conditionTitle(c))).map(c => c.id)
  const status = summarizeSampleStatus(run, comparison, row, selected)
  const prior = publicOrigin(run, row)
  const originalComparison = prior && run.comparisons!.indexOf(prior) + 1
  if (prior && originalComparison) {
    const saved = summarizeSampleStatus(run, originalComparison, prior, selected)
    if (prior.original) status.original = saved.original
    if (prior.candidate) status.candidate = saved.candidate
  }
  return {
    ...status,
    ...trialReceipts(row),
    ...(originalComparison && { originalComparison, historyOf: row.historyOf,
      inspect: '原答卷查 originalComparison，补测及复答查 comparison。两者使用同一公开输入。' }),
    ...(conditions.length && { boundConditionIds }),
  }
}

function parseScoring(raw: unknown, space: AcceptanceSpace) {
  if (raw === undefined) return undefined
  try {
    const normalized = structuredClone(resolveEvaluationScripts(space, raw)) as {
      criteria?: { requirement?: string }[]
    }
    if (Array.isArray(normalized?.criteria) && space.conditions.length) {
      for (const item of normalized.criteria) {
        if (typeof item?.requirement === 'string') {
          const registered = space.conditions.find((c) => c.id === item.requirement)
          if (registered && registered.kind !== 'behavior') {
            throw new CheckIssue('评分方案 criteria.requirement 只能引用已登记的 behavior 条件编号。')
          }
          if (registered) item.requirement = conditionTitle(registered)
        }
      }
    }
    return normalized as DirectTrialSpec['scoring']
  } catch (error) {
    if (error instanceof SubmissionIssue) throw new CheckIssue(error.message)
    throw error
  }
}

function caseProperties(browserAvailable: boolean) {
  return {
    purpose: text,
    label: text,
    prompt: text,
    expected: text,
    ...trialFileSelection,
    evidenceIds: evidenceSelection,
    reviewDraft: { type: 'boolean', description: '委托生成题目时可另请独立会话核查题稿，默认直接执行。' },
    exact: { type: 'boolean' },
    match: { type: 'string', enum: ['rubric', 'exact'] },
    scoring: { description: '可选评分方案对象，含 criteria 和可选 scripts、tests。' },
    ...probeFilesSchema({
      inputs: files,
      outputs: files,
      deliverables: { type: 'array', items: text },
      reply: { type: 'string', enum: ['optional', 'required', 'forbidden'] },
      evaluators: { type: 'object', description: '可选文件比较规则映射（路径 -> FileEvaluator）。' },
      service: taskServiceSchema(true, browserAvailable),
    }),
    provenance: {
      type: 'object',
      additionalProperties: false,
      properties: { source: text, url: text, materialId: text, note: text },
    },
    conditions: { type: 'array', items: text, description: '适用条件说明。' },
    conditionIds: { type: 'array', items: text, uniqueItems: true, description: '关联的已登记 behavior 条件编号。直接核对时在 scoring.criteria 的 requirement 填实际核对的条件编号。' },
    doubts: { type: 'array', items: text, description: '当前存在的疑点或待确认事项。' },
    baseline: { type: 'boolean', description: '是否同时运行起始版做同题对照。' },
    paired: { type: 'boolean', description: 'baseline 的同义选项，true 表示同题对照双方。' },
    repeats: { type: 'integer', minimum: 1, description: '可选，追加同题复答次数（不含首答）。' },
    observeOnly: {
      type: 'boolean',
      description: 'true 时仅观察实际答卷与操作轨迹，不要求 expected 或 scoring。',
    },
  }
}

export function probes(
  run: Run,
  runner: Runner & { environmentRoot?: string; baseline?: Skill[] },
  log: Progress,
  _signal = runner.grading?.signal,
  options?: { reviewerKey?: string; environmentRoot?: string; baseline?: Skill[]; records?: Pick<Records, 'get'> },
): AgentTool[] {
  if (!run.acceptance || !run.comparisons) return []
  const { acceptance: space, comparisons: rows } = run
  const { candidate } = space
  const selected = candidate ? 'candidate' : 'original'
  const verdict = candidate ? 'candidateVerdict' : 'originalVerdict'
  const { available } = taskBrowserStatus()
  const reviewerKey = options?.reviewerKey ?? runner.grading?.model.apiKey
  const secret = (data: unknown) => privateContent(data, reviewerKey) || researchSecret(data)
  const authorize = () => {
    runner.grading?.signal.throwIfAborted()
    if (
      run.acceptance !== space ||
      space.status !== 'running' ||
      candidate !== space.candidate ||
      candidate !== (run.selectedAttempt ?? 0) ||
      !needsDeliveryReview(run) ||
      rows !== run.comparisons
    ) {
      throw new CheckIssue('只能试用当前验收会话锁定的版本。')
    }
  }

  function tool(
    name: string,
    description: string,
    required: string[],
    properties: Args,
    act: AgentTool['execute'],
  ): AgentTool {
    return {
      name,
      description,
      parameters: { type: 'object', additionalProperties: false, required, properties },
      execute(args) {
        const reply = (writes.get(space) ?? Promise.resolve()).then(() => withToolValidation(async () => {
          try {
            authorize()
            if (Object.keys(args).some((key) => !Object.hasOwn(properties, key)) || secret(args)) {
              throw new CheckIssue('请只提交本工具允许的参数，勿提供凭据、环境配置或私密资料。')
            }
            return await act(args)
          } catch (error) {
            runner.grading?.signal.throwIfAborted()
            if (!(error instanceof CheckIssue || error instanceof SubmissionIssue))
              throw error
            return validationFailure({
              error: secret(error.message)
                ? '请核对本次试用材料。'
                : error.message
                    .replaceAll('inputFiles', 'inputs')
                    .replaceAll('outputFiles', 'outputs')
                    .replaceAll('无附件时填 []', '无附件时填 {}')
                    .replaceAll('outputs=[]', 'outputs={}'),
            }, name, error instanceof CheckIssue ? error.gap : undefined)
          }
        }))
        writes.set(space, reply.then(() => {}, () => {}))
        return reply
      },
    }
  }

  function current(comparison: unknown, completed: boolean | 'saved' = true) {
    if (!positive(comparison)) throw new CheckIssue('请指定试用记录序号。')
    const row = rows[comparison - 1]
    const prior = row && publicOrigin(run, row)
    const measured = prior?.[selected] ? prior : row
    if (
      !row ||
      (row.kind !== 'validation' && !publicCase(row)) ||
      rowRevoked(run, row, options?.records) ||
      (prior && rowRevoked(run, prior, options?.records)) ||
      row.repetitions?.some(rep => rowRevoked(run, rep, options?.records)) ||
      !readyProbe(run, row) ||
      (row.kind === 'validation' && (row.observeOnly || row.historyOf) && !acceptedProbe(run, row)) ||
      (completed !== 'saved' && (completed || publicCase(row)) && (!measured[selected] || !hasObservedSide(measured, selected))) ||
      (publicCase(row) && (!comparisonCaseId(row) || (completed !== 'saved' && !row.executionIds?.[selected])))
    ) {
      throw new CheckIssue('请选择本轮已核实的探测记录，不能重发有争议或损坏的任务。')
    }
    return { comparison, row, prior }
  }

  async function measure(
    trial: ReturnType<typeof current>, baseline: boolean,
    repeats?: { total: number; reason: string; paired: unknown },
  ) {
    const base = trial.row
    if (publicCase(base)) {
      const historyOf = comparisonCaseId(base)!
      const index = rows.findIndex(r => r.historyOf === historyOf)
      if (index >= 0) trial = current(index + 1)
      else if (!repeats && (!baseline || hasObservedSide(base, 'original')))
        return summary(run, trial.comparison, base, selected)
      else {
        const id = 'P-' + digest([space.id, candidate, 'history', historyOf])
        const row: Comparison = {
          kind: 'validation', source: 'history', historyOf,
          check: structuredClone(base.check), grading: structuredClone(base.grading),
          review: structuredClone(base.review), materialGroupId: comparisonGroupId(base),
          sourceRunId: base.sourceRunId,
          ...(base.observeOnly && { observeOnly: true }),
          ...(candidate && !baseline && { candidateOnly: true }),
        }
        if (repeats) requestRepeats(row, repeats.total, repeats.reason, repeats.paired, candidate)
        bindComparisonSample(row, { id, committedAt: Date.now(), scored: !isUngradedTrial(base) })
        if (rowRevoked(run, row, options?.records)) throw new CheckIssue('该题的输入已经不可用。')
        startEffect()
        const comparison = rows.push(row)
        space.cases.push({ id, purpose: repeats?.reason ?? '补测公开题', conditionIds: [], draft: {}, comparison })
        trial = { comparison, row, prior: base }
        log('保留公开题原答卷，另记补测和同题复答。')
      }
    }
    const { comparison, row, prior } = trial
    if (repeats) {
      requestRepeats(row, repeats.total, repeats.reason, repeats.paired, candidate)
      startEffect()
    }
    if (baseline && candidate && row.candidateOnly) {
      startEffect()
      delete row.candidateOnly
      log('按原输入和初态补测起始版，保留选定版本的答卷。')
    }
    if (
      (!hasObservedSide(row, selected) && !(prior && hasObservedSide(prior, selected))) ||
      (!row.candidateOnly && !hasObservedSide(row, 'original') && !(prior && hasObservedSide(prior, 'original'))) ||
      pendingRepeats(row, candidate)
    ) {
      startEffect()
      await runner.execute(row)
      authorize()
    }
    return summary(run, comparison, row, selected)
  }

  const verifyPlan = async (row: Comparison) => {
    if (!row.check.scoring || !runner.grading) return row
    const record = await withActivity({ work: 'grading' }, () =>
      prepareGrading(row, runner.gradingFor?.(row) ?? runner.grading!))
    if (record.status !== 'validated') {
      throw new CheckIssue(record.reason ?? '评分方案未通过检查。')
    }
    return row
  }

  async function runOne(raw: Args): Promise<Record<string, unknown>> {
    const props = caseProperties(available)
    if (Object.keys(raw).some((k) => !Object.hasOwn(props, k))) {
      throw new CheckIssue('请核对用例参数，移除了不支持的字段。')
    }
    const observeOnly = raw.observeOnly === true
    if (raw.baseline !== undefined && raw.paired !== undefined && raw.baseline !== raw.paired)
      throw new CheckIssue('paired 与 baseline 的取值矛盾，请明确是否需要对照。')
    const pairedFlag = raw.paired ?? raw.baseline
    if (pairedFlag !== undefined && typeof pairedFlag !== 'boolean') {
      throw new CheckIssue('baseline/paired 请填写布尔值。')
    }
    const baseline = pairedFlag ?? false
    let repeats: number | undefined
    if (raw.repeats !== undefined) {
      if (!positive(raw.repeats)) {
        throw new CheckIssue('repeats 请填写正整数。')
      }
      repeats = raw.repeats
    }
    const purpose = label(raw.purpose, observeOnly ? '观察实际作答' : '独立核验')
    const conditionIds = parseDirectStringArray(raw.conditionIds, 'conditionIds') ?? []
    const behavior = space.conditions.filter((c) => c.kind === 'behavior')
    if (conditionIds.some((id) => !behavior.some((c) => c.id === id))) {
      throw new CheckIssue('conditionIds 只能引用已登记的 behavior 条件编号。')
    }
    const requirements = behavior.filter((c) => conditionIds.includes(c.id)).map(conditionTitle)

    const prepared = await prepareProbe(run, raw, {
      fallback: runner.checkIndependent ? 'delegate' : 'reject',
      read: id => evaluationFile(space, id, file => !developmentFilesRevoked(run, file.developmentFiles, options?.records)),
      acceptance: { space, scoring: value => parseScoring(value, space) },
      signal: _signal, records: options?.records, authorize, apiKey: reviewerKey,
      task: {
        purpose,
        label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : purpose,
        requirements: requirements.length ? requirements : undefined,
        candidateOnly: Boolean(candidate && !baseline),
      },
    })
    const { mode, fields, context } = prepared
    // Canonicalize file envelopes and no-op references *before* looking up a
    // saved draft. Retrying a delegated request must resume the same work.
    const request = { ...prepared.raw, ...fields, outputs: fields.outputs }
    const id = 'P-' + digest([space.id, candidate, mode, request])
    const desiredRepeats = repeats
    if (desiredRepeats && baseline && !candidate)
      throw new CheckIssue('当前只有起始版本，无法进行双侧复测。')
    function execute(comparison: number) {
      return measure(current(comparison, false), baseline, desiredRepeats
        ? { total: desiredRepeats, reason: purpose, paired: baseline } : undefined)
    }
    function existingTrial(row: Comparison) {
      const key = caseKey(row.check.prompt, row.check.fileTask)
      const live = options?.records?.get(run.id) ?? run
      const index = rows.findIndex(c => !rowRevoked(run, c, options?.records, live) &&
        key === caseKey(c.check.prompt, c.check.fileTask))
      if (index < 0) return
      const existing = rows[index]
      if (existing.kind !== 'validation' && !publicCase(existing))
        throw new CheckIssue('已有相同输入的试用记录（comparison=' + (index + 1) + '），请直接核对原记录。')
      const diffs = trialSpecificationDifferences(existing, row)
      // A request to inspect a public answer can use its current result,
      // without discarding a score or commissioning a different grader.
      if (publicCase(existing) && observeOnly && !desiredRepeats &&
          (!baseline || hasObservedSide(existing, 'original')) && diffs.every(d => d === 'observeOnly'))
        return index + 1
      if (diffs.length) {
        throw new CheckIssue('已有相同输入的试验（comparison=' + (index + 1) + '），以下字段存在差异：' +
          diffs.join('、') + '。查原卷用 inspect_records，补测起始版用 compare_probe，复答用 repeat_probe，原卷追加评价用 attach_criterion，判分分歧可另行记录。')
      }
      return index + 1
    }
    let task = space.cases.find((c) => c.id === id)
    if (!task?.comparison) {
      const live = options?.records?.get(run.id) ?? run
      const prior = [...rows, ...(run.unmeasuredProbes ?? [])]
        .filter((c) => !rowRevoked(run, c, options?.records, live))
        .map((c) => c.check)
      let row: Comparison
      if (mode !== 'delegated') {
        const { preview } = prepared
        const spec = { ...prepared.spec, prior, checkRoster: true }
        const existing = existingTrial(preview)
        if (existing) return execute(existing)
        startEffect()
        if (runner.directProbe) {
          row = await runner.directProbe(spec, preview)
        } else if (runner.checkIndependent) {
          row = await runner.checkIndependent(
            observeOnly
              ? {
                  purpose,
                  prior,
                  requirements: behavior.map(conditionTitle),
                  observeOnly: true,
                  context,
                  input: {
                    prompt: spec.prompt,
                    ...(spec.encodings && { encodings: spec.encodings }),
                    ...(spec.inputs && { inputs: spec.inputs }),
                    ...(spec.outputMode && { outputMode: spec.outputMode }),
                    ...(spec.deliverables && { deliverables: spec.deliverables }),
                    ...(spec.reply && { reply: spec.reply }),
                    ...(spec.service && { service: spec.service }),
                  },
                  draft: task?.draft ?? {},
                }
              : {
                  purpose,
                  prior,
                  requirements: behavior.map(conditionTitle),
                  focus: requirements.length ? requirements : undefined,
                  check: preview.check,
                  draft: task?.draft ?? {},
                },
          )
          if (observeOnly) {
            const { provenance, conditions, doubts } = preview.check
            if (provenance) row.check.provenance = provenance
            if (conditions) row.check.conditions = conditions
            if (doubts) row.check.doubts = doubts
          }
        } else {
          row = await createDirectComparison(run, spec, verifyPlan, preview)
        }
      } else {
        if (!runner.checkIndependent) {
          throw new CheckIssue('请直接提供 prompt（以及 expected/scoring 或 observeOnly=true）。')
        }
        startEffect()
        if (!task) {
          task = { id, purpose, conditionIds, draft: {} }
          space.cases.push(task)
        }
        const delegatedInput = prepared.input
        task.draft.evidenceIds = context.trialMaterials?.evidenceIds
        const rejected = task.draft.rejected?.length ?? 0
        try {
          row = await runner.checkIndependent({
            purpose,
            prior,
            requirements: behavior.map(conditionTitle),
            focus: requirements.length ? requirements : undefined,
            ...(delegatedInput && { input: delegatedInput }),
            reviewDraft: raw.reviewDraft === true,
            context,
            draft: task.draft,
          })
        } catch (error) {
          // A draft can be revised after the checker recorded a rejection.
          // An exception without that record may have happened after dispatch.
          const last = task.draft.rejected?.at(-1)
          if (!task.comparison && (error instanceof CheckIssue || error instanceof SubmissionIssue) &&
              (outcome(error)?.confirmed || last && task.draft.rejected!.length > rejected && last.reason === error.message)) {
            const message = secret(error.message) ? '请核对本次试用材料。' : error.message
            return confirmed({ error: message, draftId: task.id,
              ...(error instanceof AuthoringQuestion && !secret(error.message) && { authoring: authoringFeedback(error) }) }, { target: task.id, missing: [message] })
          }
          throw error
        }
      }
      authorize()
      if (!observeOnly && row.review && !['accept', 'overlap'].includes(row.review.status)) {
        if (row.review?.status === 'revise' && !row.executionIds && !row.original && !row.candidate) {
          const error = secret(row.review.reason) ? '该试验题稿未通过核验，未派发作答。' : row.review.reason
          return confirmed({ error }, { target: id, missing: [error] })
        }
        throw new CheckIssue(row.review?.reason ?? '该试验题稿未通过核验，未派发作答。')
      }
      checkProbeInput(row.check)
      const existing = existingTrial(row)
      if (existing) return execute(existing)
      if (row.kind !== 'validation' || !readyProbe(run, row) || rowRevoked(run, row, options?.records))
        return confirmed({ error: '该试用记录未获准执行。' }, { target: id, missing: ['请核对题稿和输入授权。'] })
      if (candidate && !baseline) row.candidateOnly = true
      if (desiredRepeats) requestRepeats(row, desiredRepeats, purpose, baseline, candidate)
      bindComparisonSample(row, {
        id,
        scored: !observeOnly,
      })
      if (mode === 'delegated') row.sample!.delegated = true
      if (!task) {
        task = { id, purpose, conditionIds, draft: {} }
        space.cases.push(task)
      }
      row.caseId = task.id
      row.sample!.committedAt = Date.now()
      row.sample!.source = row.source
      task.comparison = rows.push(row)
      log(observeOnly ? '试用输入并记录作答与轨迹（纯观察，未判分）。' : '已校验新试验，开始在锁定版本上执行。')
    }
    return execute(task.comparison)
  }

  const singleProps = caseProperties(available)
  const runProbe = tool(
    'run_probe',
    '统一试验执行工具。支持单题或批量（传 cases 数组）直接编写题面与判据并执行，支持单侧（baseline=false）、双侧对照（baseline=true 或 paired=true）、同题复答（repeats）和仅观察（observeOnly=true）。' +
      '有 prompt 和正文、文件、服务或环境检查时直接执行。没有检查依据时委托设计。' + probeInstructions +
      '可在 scoring.scripts 用 {别名:{id,version}} 引用本验收工作区已登记的 grader。' +
      '委托生成时如需独立验题可设 reviewDraft=true。题稿未完成时可用 acceptance_state 的 pending 和 draftId 查看未计分的原稿与依据。' +
      '可附 provenance（来源出处）、conditions（适用条件）、doubts（疑点）、conditionIds（关联已登记条件）。' +
      'conditionIds 只关联题目。直接核对 C1 可用 conditionIds=["C1"]、scoring={"criteria":[{"id":"number","kind":"text","requirement":"C1","expected":"0042"}]}，不要再填顶层 expected 或 match。' +
      'boundConditionIds 是已绑定的条件，实测结论查 acceptance_state。' +
      browserAuthoring(available) +
      '\n' +
      scoringInstructions,
    [],
    {
      ...singleProps,
      cases: {
        type: 'array',
        minItems: 1,
        description: '可选，一次批量提交并执行多道试验用例，每项结构与单题参数相同。',
        items: { type: 'object', additionalProperties: false, properties: singleProps },
      },
    },
    async (args) => {
      if (args.cases !== undefined) {
        if (!Array.isArray(args.cases) || !args.cases.length || Object.keys(args).some((k) => k !== 'cases')) {
          throw new CheckIssue('批量执行时请仅传非空数组 cases。')
        }
        return runBatchTrials(args.cases, (item) => runOne(item), {
          signal: runner.grading?.signal,
          verified({ comparison }) {
            const row = typeof comparison === 'number' && rows[comparison - 1]
            const prior = row && publicOrigin(run, row)
            return !!row && (hasObservedSide(row, selected) || (!!prior && hasObservedSide(prior, selected)))
          },
          formatError(error) {
            if (!(error instanceof CheckIssue || error instanceof SubmissionIssue)) {
              return undefined
            }
            return secret(error.message) ? '请核对本次试用材料。' : error.message
          },
        })
      }
      if (!args.purpose && !args.prompt) {
        throw new CheckIssue('请提供 prompt（直接编写试验）、cases（批量试验），或 purpose。')
      }
      return runOne(args)
    },
  )

  const compare = tool(
    'compare_probe',
    '用同一输入和初态补测起始版，保留已测候选。comparison 可指公开或复核试验。公开题补测另记历史，不计独立覆盖。',
    ['comparison'],
    { comparison: index },
    async ({ comparison }) => {
      if (!candidate) throw new CheckIssue('本轮只选择了起始版。')
      return measure(current(comparison), true)
    },
  )

  const repeat = tool(
    'repeat_probe',
    '同题复答。total 为累计额外次数，不含首答。默认只测选定版，paired=true 补齐起始版首答并交替复测双方，比较耗时或波动。reason 说明要核实的疑问。',
    ['comparison', 'total', 'reason'],
    { comparison: index, total: index, reason: text, paired: { type: 'boolean' } },
    async ({ comparison, total, reason, paired }) => {
      const trial = current(comparison)
      const why = label(reason)
      if (!positive(total)) throw new CheckIssue('请给出正整数，不能减少已申请的复答次数。')
      return measure(trial, paired === true, { total, reason: why, paired })
    },
  )

  const attachCriterion = tool(
    'attach_criterion',
    evaluationInstructions + '用 comparison 核对该行两侧首答及复答，或传 execution 只核对一次作答。' +
      '沿用 run_probe 的脚本引用。查看原判与各次追加评价用 inspect_records 的 check.assessments。',
    ['reason'],
    { comparison: index, ...evaluationFields },
    async (args) => {
      const { comparison, reason, execution, exact, match, scoring, presenceOnly, serviceChecks } = args
      if (!runner.grading) throw new CheckIssue('当前会话缺少评分上下文，无法追加评价。')
      if (execution !== undefined && (typeof execution !== 'string' || !execution.trim()))
        throw new CheckIssue('请按执行编号 execution 核对原卷。')
      const locate = () => {
        authorize()
        if (comparison !== undefined || !execution) return current(comparison, 'saved')
        const index = rows.findIndex(r => [r, ...r.repetitions ?? []].some(slot =>
          Object.values(slot.executionIds ?? {}).includes(execution)))
        if (index >= 0) return current(index + 1, 'saved')
        const row = verifiedPublicObservation(run, {
          get: options?.records?.get.bind(options.records), environmentRoot: options?.environmentRoot ?? runner.environmentRoot,
        }, execution)?.diagnostic
        if (!row || (row.candidateNo && row.candidateNo !== candidate) || rowRevoked(run, row, options?.records))
          throw new CheckIssue('请指定锁定版或起始版可核实的执行编号。')
        return { row, comparison: undefined, ordinal: row.repeatOf?.ordinal }
      }
      const trial = locate()
      const priorInspectedAt = space.field?.access?.findLast(a =>
        a.links.some(l => l.comparison === trial.comparison && (!execution || l.executionId === execution)))?.at
      const materials = await gradingMaterials(run, runner.grading.signal, options?.records, true, args,
        id => evaluationFile(space, id, file => !developmentFilesRevoked(run, file.developmentFiles, options?.records)))
      checkReferenceFiles(space, args.outputFileIds, trial.row.check.prompt, trial.row.check.fileTask?.inputs ?? {})
      const result = await withActivity({ work: 'grading' }, () => appendEvaluation({
        run, space, row: trial.row, reason: label(reason), execution, ...materials, exact, match,
        scoring: parseScoring(scoring, space), presenceOnly, serviceChecks,
        grading: runner.gradingFor?.(trial.row) ?? runner.grading!,
        ordinal: 'ordinal' in trial ? trial.ordinal : undefined,
        environmentRoot: options?.environmentRoot ?? runner.environmentRoot, baseline: options?.baseline ?? runner.baseline,
        records: options?.records, priorInspectedAt,
        verify() {
          if (locate().row !== trial.row) throw new CheckIssue('追加评价期间原卷发生变化，已保留原记录。')
        },
      }))
      if (!result.cached) log('已按原执行记录追加评价，保留原判，不计入事前成绩。')
      return { comparison: trial.comparison, ...result }
    },
  )

  return [runProbe, compare, repeat, attachCriterion]
}
