import { checkReferenceFiles } from './evaluation/library.ts'
import { plannedRepeats } from './case-plan.ts'
import { blindControlsSchema, blindControls } from './evaluation/blind-controls.ts'
import { blindWork, outstandingControls, prepareSeal } from './acceptance-seal.ts'
import { controlProgress } from './evaluation/control-progress.ts'
import { currentGrading, type GradingContext } from './evaluation/engine.ts'
import { currentActivity } from './activity.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Check, Comparison, Run, TaskService } from '../contract.ts'
import { conditionTitle, type AcceptanceSpace } from './acceptance-contract.ts'
import { members, proofIndex, recordResults, text } from './acceptance-evidence.ts'
import { evaluationFile } from './acceptance-resources.ts'
import { binary, independentCases, independentRequirements } from './evidence-overlap.ts'
import { deliveryPaths, retainedEvaluators } from './file-contract.ts'
import {
  inheritServiceChecks, readServiceInput, serviceChecks, serviceInput, taskServiceSchema, validateTaskService,
} from './service-contract.ts'
import type { IndependentDraft } from './task-draft.ts'
import { scoringInstructions } from './evaluation/authoring.ts'
import { scoringInputs } from './evaluation/plan.ts'
import { digest } from './execution.ts'
import {
  attachScoring,
  changes,
  currentRevision,
  describeCase,
  editable,
  patched,
  proposal,
  saveRevision,
  stamp,
} from './case-revisions.ts'
import { researchSecret } from './research-privacy.ts'
import { evidenceIds, evidenceSelection, researchReference } from './research-review.ts'
import { privateContent } from './planner-data.ts'
import { awaitingPlan, plannedCase, privateProgress, requirePlan } from './private-plan.ts'
import { browserAuthoring, checkBrowserMode, NeedsClarification } from './checks.ts'
import { taskBrowserStatus } from './environments/task-browser.ts'
import { environmentInstructions } from './task-environment-context.ts'
import { SubmissionIssue, type AgentTool } from './planner.ts'
import { CheckIssue, type trials } from './trials.ts'

export interface Runner {
  reviewReserved?: ReturnType<typeof trials>['reviewReserved']
  grading?: GradingContext
  checkIndependent: ReturnType<typeof trials>['checkIndependent']
  execute: (row: Comparison) => Promise<void>
}
type Args = Record<string, unknown>
const str = { type: 'string', minLength: 1 }
const ids = { type: 'array', items: str, minItems: 1, uniqueItems: true }
const writes = new WeakMap<AcceptanceSpace, Promise<void>>()

type Input = NonNullable<IndependentDraft['input']>

function submittedService(run: Run, value: unknown, complete: boolean) {
  try {
    const service = complete ? structuredClone(value) as TaskService : readServiceInput(value)
    if (complete) validateTaskService(service)
    const required = !!run.fileTask?.service?.browser || !!run.comparisons?.some(c => c.check.fileTask?.service?.browser)
    checkBrowserMode(service, required, taskBrowserStatus().available)
    if (!complete) return service
    // Bind the same user constraints before stamping a draft and on review.
    const first = run.comparisons?.[0]?.check
    const original = (first?.serviceSource ?? first?.inputSource) === 'user' && run.fileTask?.service
    return original ? inheritServiceChecks(service, serviceChecks(original)) : service
  } catch (e) {
    throw new CheckIssue(e instanceof Error ? e.message : '请核对本题的任务服务。')
  }
}

function submitted(run: Run, space: AcceptanceSpace, purpose: string, a: Args): Check | Input | undefined {
  const lookup = (id: unknown, output = false) => {
    const f = evaluationFile(space, text(id))
    if (!f || f.encoding) throw new CheckIssue('请使用本验收工作区内已保存的文本文件。')
    if (f.referenceId && !output) throw new CheckIssue('参考实现的结果只能作为本题的 outputFiles。')
    return f
  }
  if (
    ![
      'prompt',
      'expected',
      'expectedFile',
      'inputFiles',
      'service',
      'outputFiles',
      'match',
      'deliverables',
      'reply',
    ].some((k) => a[k] !== undefined)
  )
    return
  // Whitespace can itself be part of a task. Validate without rewriting it.
  const prompt = a.prompt
  if (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed() || prompt.includes('\0'))
    throw new CheckIssue('自拟输入请提供完整题面 prompt。')
  const base = { purpose, prompt, label: purpose }
  if (
    run.fileTask ||
    a.service !== undefined ||
    a.inputFiles !== undefined ||
    a.outputFiles !== undefined ||
    a.deliverables !== undefined ||
    a.reply !== undefined
  ) {
    if (binary(run.fileTask)) throw new CheckIssue('二进制文件须由用户指定验收输入和期望。')
    if (
      a.deliverables !== undefined &&
      (!Array.isArray(a.deliverables) || a.deliverables.some((name) => typeof name !== 'string'))
    )
      throw new CheckIssue('请提供交付文件路径数组。')
    const reply = a.reply ?? run.fileTask?.reply
    if (reply !== undefined && reply !== 'optional' && reply !== 'required' && reply !== 'forbidden')
      throw new CheckIssue('请明确正文交付要求。')
    const files = (ids: unknown, output = false) => {
      if (!Array.isArray(ids)) throw new CheckIssue('请提交验收工作区文件编号数组。')
      const entries = ids.map((id) => lookup(id, output))
      if (new Set(entries.map((f) => f.name)).size !== entries.length)
        throw new CheckIssue('同名文件只能选择一个版本。')
      return Object.fromEntries(entries.map((f) => [f.name, f.content]))
    }
    const environment = run.fileTask?.environment
    const noAttachments = environment && !Object.keys(run.fileTask?.inputs ?? {}).length
    if (a.inputFiles === undefined && !noAttachments)
      throw new CheckIssue('请明确选择 inputFiles，无附件时填 []。不会沿用首例文件。')
    if (run.fileTask?.service && a.service === undefined)
      throw new CheckIssue('请用 service 明确提供本题的任务服务，不会沿用首例服务。')
    const written = a.expected !== undefined || a.expectedFile !== undefined
    const complete = written || a.outputFiles !== undefined || a.scoring !== undefined
    const service = a.service === undefined ? undefined : submittedService(run, a.service, complete)
    const inputs = files(a.inputFiles === undefined ? [] : a.inputFiles)
    const outputs = a.outputFiles === undefined ? {} : files(a.outputFiles, true)
    checkReferenceFiles(space, a.outputFiles, prompt, inputs)
    const declared = a.deliverables as string[] | undefined
    const paths = declared ?? (run.fileTask ? deliveryPaths(run.fileTask) : Object.keys(outputs))
    const emptyOutputs = a.outputFiles !== undefined && !Object.keys(outputs).length
    if (emptyOutputs && !service && !environment) throw new CheckIssue('没有参考文件时请省略 outputFiles。')
    const operationsOnly = emptyOutputs && !written && a.scoring === undefined
    if (operationsOnly && paths.length) throw new CheckIssue('只核对操作时请用 deliverables=[]，不要声明未核对的交付文件。')
    if (operationsOnly && !environment && !service?.routes.some(r => r.expect))
      throw new CheckIssue('仅核对服务操作时请用 deliverables=[]、outputFiles=[]，并在 service 中声明 expect。')
    const evaluators = retainedEvaluators(run.fileTask?.evaluators, paths)
    const delivery: Pick<Input, 'deliverables' | 'reply' | 'service' | 'environment'> = {
      ...(declared ||
      !run.fileTask ||
      run.fileTask.deliverables ||
      (a.scoring !== undefined && paths.some((path) => !Object.hasOwn(outputs, path)))
        ? { deliverables: paths }
        : {}),
      ...(reply && { reply }),
      ...(environment && { environment }),
      ...(service && { service }),
    }
    if (written && (reply === 'forbidden' || (a.expected !== undefined && a.expectedFile !== undefined)))
      throw new CheckIssue('请核对正文要求并只提供一份正文预期。')
    const expected = a.expectedFile === undefined ? a.expected : lookup(a.expectedFile).content
    if (written && (typeof expected !== 'string' || !expected.trim()))
      throw new CheckIssue('请提供有效的正文预期。')
    if (!complete) return { prompt, inputs, ...delivery }
    if (!environment && !service && !paths.length && !Object.keys(inputs).length && typeof expected === 'string')
      return { ...base, match: a.match === 'exact' ? 'exact' : 'rubric', expected }
    const reference = !paths.length ? '按评分方案逐项核对。' : '逐项核对交付文件。'
    return {
      ...base,
      match: paths.length ? 'exact' : 'rubric',
      expected: typeof expected === 'string' ? expected : operationsOnly ? '' : reference,
      fileTask: {
        inputs,
        outputs,
        ...delivery,
        ...(evaluators && { evaluators }),
      },
    }
  }
  if (
    a.inputFiles === undefined &&
    a.outputFiles === undefined &&
    a.expected === undefined &&
    a.expectedFile === undefined &&
    a.match === undefined
  )
    return { prompt }
  if (
    a.inputFiles !== undefined ||
    a.outputFiles !== undefined ||
    (a.expected === undefined) === (a.expectedFile === undefined) ||
    (a.match !== 'exact' && a.match !== 'rubric')
  )
    throw new CheckIssue('文本题需要 prompt、match，以及 expected 或 expectedFile 其中一项。')
  const expected = a.expectedFile === undefined ? a.expected : lookup(a.expectedFile).content
  if (typeof expected !== 'string' || !expected.trim()) throw new CheckIssue('请先独立确定预期结果。')
  return { ...base, match: a.match, expected }
}

export function caseTools(
  run: Run,
  space: AcceptanceSpace,
  runner: Runner,
  signal: AbortSignal,
  log: (s: string) => void,
  modelKey: string,
): AgentTool[] {
  const { available: browserAvailable } = taskBrowserStatus()
  const options = {
    requestId: { ...str, description: '可选，重复请求沿用同一编号，修订请换新编号。' },
    executeWhenReady: { type: 'boolean', description: '默认在可补充独立证据时执行，同题验证须覆盖整组。false 只验题。true 允许部分覆盖时仍执行，不补记缺失的证据。' },
  }
  const runCase: AgentTool = {
    name: 'run_case',
    description:
      '已登记计划时须给 planId，同组多个独立输入用 sample 指定序号。重试同一序号沿用原目的、条件和任务。已执行但未覆盖计划条件时可写 replacementReason 换题，旧结果仍保留。' +
      '在锁定的版本上执行独立任务。只给 purpose、conditionIds 时委托独立会话设计输入并推导答案。也可自己给输入，由看不到候选和答卷的独立会话推导结果，或连同独立核算的期望一起提交。文本题给 prompt，自拟期望时另给 match 和原样 expected 或 expectedFile（文件编号）。自拟 exact 仅作建议，事前依据未明确要求逐字匹配时改用 rubric。自拟文件题须给完整 prompt 和 inputFiles（文件编号数组，无附件填 []）。不会沿用首例输入。自拟交付时另给 outputFiles，沿用既有路径及判据。独立验题通过才执行。沿用同一目的和条件重试只补未完成的步骤。已执行结果不可覆盖。自行提交完整题面及预期时可附 scoring，requirement 填已登记的 behavior 条件编号。\n' +
      '可用 deliverables 指定本题交付路径，reply 说明是否提交正文。只读附件后回答时 deliverables 填 []，expected 为正文判据。仅交付路径也可按 path 设计评分方案。\n' +
      '自拟交互题须给 service、prompt 和 inputFiles（无附件填 []）。service.routes 声明每个操作的 method、path、response 和可选状态变化 from、to。原任务含服务时请提供新场景，不沿用首例数据。只提交输入交给独立会话推导时禁止填 expect。自行提交完整题时可用 expect 指定必须成功的操作 required 或禁止成功的操作 forbidden。只核对操作时填 deliverables=[]、outputFiles=[] 并声明 expect，正文可省略时填 reply=optional。正文和文件内容须另给判据。\n' +
      (run.fileTask?.environment ? environmentInstructions +
        '仅核对环境结果时给 prompt、inputFiles、deliverables=[] 和 outputFiles=[]，无附件时 inputFiles=[]。\n' : '') +
      browserAuthoring(browserAvailable) + '\n' + scoringInstructions,
    parameters: {
      type: 'object',
      required: [
        'purpose',
        'conditionIds',
        ...(space.casePlan || awaitingPlan(run, space) ? ['planId'] : []),
      ],
      additionalProperties: false,
      properties: {
        planId: { ...str, description: 'plan_cases 返回的验收组编号。' },
        sample: {
          type: 'integer',
          minimum: 1,
          description: '本组第几个不同输入，从 1 开始。count 大于 1 时必填。',
        },
        replacementReason: { ...str, description: '仅在该序号已执行但覆盖不足时，说明应另出新题的依据。' },
        purpose: str,
        conditionIds: {
          ...ids,
          description: '填写本题要检查的所有 behavior 条件编号，含每次都要满足的格式等要求。',
        },
        prompt: str,
        expected: str,
        expectedFile: str,
        evidenceIds: evidenceSelection,
        match: { type: 'string', enum: ['exact', 'rubric'] },
        inputFiles: { type: 'array', items: str },
        service: taskServiceSchema(true, browserAvailable),
        deliverables: { type: 'array', items: str },
        reply: { type: 'string', enum: ['required', 'forbidden', 'optional'] },
        outputFiles: { type: 'array', items: str, uniqueItems: true },
        // Pi validates the outer envelope before dispatch. Validate the nested
        // scorer on the host, after saving the independent inputs and reference.
        scoring: { description: '评分方案对象，含 criteria 和可选 scripts、tests。由服务逐项校验。' },
        ...options,
      },
    },
    execute: (a) => write(a, false),
  }
  const update: AgentTool = {
    name: 'update_case',
    description:
      '按 case 任务编号与 baseRevision 修订或继续未执行的题稿，免重传其他字段。set 替换字段，unset 明确删除。' +
      '用 set 中的 scoring.criteria.0.kind 修正首个判项类型，scoring.tests 替换检查样例，unset 中的 scoring.criteria.0 删除首项。序号从 0 开始。不传改动时继续验题及执行。已测题请用 challenge_criterion 复核。',
    parameters: {
      type: 'object',
      required: ['case', 'baseRevision'],
      additionalProperties: false,
      properties: {
        case: str,
        baseRevision: { type: 'integer', minimum: 0 },
        set: { type: 'object', description: '可修改 ' + editable.join('、') + ' 或指定判项属性。' },
        unset: ids,
        ...options,
      },
    },
    execute: (a) => write(a, true),
  }
  const inspect: AgentTool = {
    name: 'inspect_case',
    description:
      '只读查看本轮题稿、修订差异与错误。需要核对原始提交时设 includeFields=true。不会启动验题或答题。',
    parameters: {
      type: 'object',
      required: ['case'],
      additionalProperties: false,
      properties: {
        case: str,
        revision: { type: 'integer', minimum: 1 },
        includeFields: { type: 'boolean' },
      },
    },
    async execute(args) {
      authorize(args)
      const task = find(args.case)
      const revision =
        args.revision === undefined
          ? currentRevision(task)
          : task.draft.revisions?.find((item) => item.revision === args.revision)
      if (args.revision !== undefined && !revision) throw new CheckIssue('未找到该题稿修订。')
      const checked = task.comparison ? run.comparisons?.[task.comparison - 1]?.check : task.draft.check
      return {
        ...describeCase(task, revision),
        currentRevision: currentRevision(task)?.revision ?? 0,
        history: task.draft.revisions?.map(({ revision, changed }) => ({ revision, changed })),
        ...(args.includeFields === true && { fields: structuredClone(revision?.fields) }),
        ...(revision?.failedGrading && { grading: revision.failedGrading }),
        ...(revision?.earlierFailures && {
          earlierIssues: revision.earlierFailures.map(({ issue }) => structuredClone(issue)),
        }),
        ...(revision === currentRevision(task) && {
          stage: task.draft.stage,
          error: task.error,
          ...(checked && !revision?.issue && { scoringInputs: scoringInputs(checked) }),
          actions: task.comparison ? ['challenge_criterion'] : ['update_case'],
        }),
      }
    },
  }
  function find(id: unknown) {
    const task = space.cases.find((entry) => entry.id === id)
    if (!task) throw new CheckIssue('请指定本轮验收任务号。')
    return task
  }
  // A planning turn may submit multiple tool calls. Resolve the version and
  // plan slot only after the preceding write has published its result.
  function write(args: Args, edit: boolean) {
    return enqueue(() => perform(args, edit))
  }
  function enqueue<T>(action: () => Promise<T>) {
    const reply = (writes.get(space) ?? Promise.resolve()).then(action)
    writes.set(
      space,
      reply.then(
        () => {},
        () => {},
      ),
    )
    return reply
  }
  function authorize(args: Args) {
    signal.throwIfAborted()
    requirePlan(run, space)
    const owner = space.resources
    if (
      run.acceptance !== space ||
      (owner &&
        (owner.runId !== run.id ||
          owner.spaceId !== space.id ||
          owner.projectId !== (run.projectId ?? run.id))) ||
      privateContent(args, modelKey) ||
      researchSecret(args)
    )
      throw new CheckIssue('请核对本轮验收授权与工具参数。')
  }
  async function perform(args: Args, edit: boolean) {
    authorize(args)
    if ('environment' in args || 'fileTask' in args)
      throw new CheckIssue('任务环境由用户指定，系统自动沿用。')
    const id = args.requestId === undefined ? undefined : text(args.requestId)
    const fingerprint = id && digest({ edit, args })
    const existing = id
      ? space.cases.find((task) => task.draft.requests?.some((r) => r.id === id))
      : undefined
    const saved = existing?.draft.requests?.find((r) => r.id === id)
    if (saved && fingerprint !== saved.digest)
      throw new CheckIssue('requestId 已用于其他请求，请使用新编号。')
    if (saved?.result) return structuredClone(saved.result)
    if (args.executeWhenReady !== undefined && typeof args.executeWhenReady !== 'boolean')
      throw new CheckIssue('executeWhenReady 须为布尔值。')
    const target = edit ? find(args.case) : undefined
    const a: Args = target
      ? {
          purpose: target.purpose,
          conditionIds: target.conditionIds,
          planId: target.planId,
          sample: target.planSample,
          replacementReason: target.replacementReason,
        }
      : args
    const purpose = text(a.purpose)
    const behavior = space.conditions.filter((c) => c.kind === 'behavior')
    const conditionIds = members(
      a.conditionIds,
      behavior,
      behavior.length
        ? 'run_case 只验证答题行为，可选条件为 ' + behavior.map((c) => c.id).join('、') + '。'
        : '请先登记需要答题验证的 behavior 条件。',
    )
    const controls = space.conditions.filter((c) => conditionIds.includes(c.id))
    const rows = run.comparisons!
    const planned = plannedCase(run, space, a, conditionIds)
    const sameTask = (t: AcceptanceSpace['cases'][number]) =>
      t.purpose === purpose &&
      t.conditionIds.length === controls.length &&
      t.conditionIds.every((id) => conditionIds.includes(id))
    let task = planned ? planned.task : space.cases.find(sameTask)
    if (task && !sameTask(task))
      throw new CheckIssue('该样本已有任务，请沿用原目的和条件。补测新场景请先用 addition 追加。')

    if (target && target !== task) throw new CheckIssue('该任务已有替代记录，请查看当前计划样本。')
    const previous = task && currentRevision(task)
    const current = previous?.revision ?? 0
    if (saved && existing !== task) throw new CheckIssue('原请求所属任务已更换，请核对计划。')
    if (target && (saved?.revision ?? args.baseRevision) !== current) {
      const base = target.draft.revisions?.find((item) => item.revision === args.baseRevision)
      return {
        ...describeCase(target),
        error: '修订冲突，请核对最新稿的变化后再修改。',
        conflict: true,
        changed: changes(base?.fields ?? {}, previous?.fields ?? {}),
      }
    }
    const supplied = proposal(a)
    const fields = target
      ? saved
        ? previous!.fields
        : patched(previous?.fields ?? {}, args)
      : !Object.keys(supplied).length && previous
        ? previous.fields
        : supplied
    if (task && previous && !target && changes(previous.fields, fields).length)
      return {
        ...describeCase(task),
        error: task.comparison
          ? '本题已执行，修改输入、期望或评分方案请另行验题。'
          : '题稿已保存，请用 update_case 和当前修订号修改。',
        actions: task.comparison ? ['challenge_criterion'] : ['inspect_case', 'update_case'],
      }
    if (target?.comparison && changes(previous?.fields ?? {}, fields).length)
      throw new CheckIssue('该任务已执行。请通过 challenge_criterion 复核评分，或按计划另出任务。')
    let citations: string[] | undefined
    try {
      citations = evidenceIds(fields.evidenceIds)
      if (citations?.length) await researchReference(run, signal, true, citations)
    } catch (e) {
      if (e instanceof SubmissionIssue) throw new CheckIssue(e.message)
      throw e
    }
    const submission = submitted(run, space, purpose, fields)
    let check = submission && 'expected' in submission ? submission : undefined
    let input = submission && !('expected' in submission) ? submission : undefined
    if (submission && (task?.draft.check?.fileTask?.service?.browser || task?.draft.input?.service?.browser) &&
        !(check?.fileTask?.service?.browser || input?.service?.browser))
      throw new CheckIssue('修订本题时请保留 service.browser 网页交互方式。')
    // Generated answers are private objects in this task, not files from
    // the public example. A scorer patch can reuse a derived reference.
    if (
      task?.draft.check &&
      previous &&
      fields.outputFiles === undefined &&
      fields.expected === undefined &&
      fields.expectedFile === undefined &&
      changes(previous.fields, fields).every((key) => key === 'scoring')
    ) {
      check = structuredClone(task.draft.check)
      if (fields.scoring === undefined && previous.fields.scoring !== undefined) delete check.scoring
      input = undefined
    }
    if (!task) {
      task = { id: 'T' + (space.cases.length + 1), ...planned?.binding, purpose, conditionIds, draft: {} }
      space.cases.push(task)
    }
    const draft = task.draft
    if (task.comparison && !previous && submission) {
      const prior = rows[task.comparison - 1].check
      if (
        prior.prompt !== submission.prompt ||
        (input?.environment ?? check?.fileTask?.environment) !== prior.fileTask?.environment ||
        !isDeepStrictEqual(input?.inputs ?? check?.fileTask?.inputs, prior.fileTask?.inputs) ||
        (input && !isDeepStrictEqual(input.service, prior.fileTask?.service && serviceInput(prior.fileTask.service))) ||
        (check &&
          (check.expected !== prior.expected || !isDeepStrictEqual(check.fileTask, prior.fileTask))) ||
        fields.scoring !== undefined ||
        citations
      )
        throw new CheckIssue('该历史任务已执行，不能替换已封存的记录。')
    }
    const revision = task.comparison ? previous : saveRevision(task, fields, check ?? input)
    const receipt: NonNullable<IndependentDraft['requests']>[number] | undefined =
      saved ??
      (id && fingerprint && revision ? { id, digest: fingerprint, revision: revision.revision } : undefined)
    if (receipt && !saved) (draft.requests ??= []).push(receipt)
    const finish = (result: Args) => {
      if (receipt) {
        receipt.result = structuredClone(result)
        log('已登记本次验收任务请求的结果。')
      }
      return result
    }
    if (!task.comparison && revision) {
      if (citations) draft.evidenceIds = citations
      else if (previous?.fields.evidenceIds !== undefined) delete draft.evidenceIds
      delete task.error
      delete revision.missingIndependentFor
      if (revision.issue) {
        revision.earlierFailures ??= []
        revision.earlierFailures.push({
          issue: revision.issue,
          ...(revision.failedGrading && { grading: revision.failedGrading }),
        })
        delete revision.issue
        delete revision.failedGrading
      }
      log('独立题稿已保存，正在核对评分参数。')
      const issue =
        attachScoring(check, fields.scoring, space) ??
        (check?.fileTask &&
        deliveryPaths(check.fileTask).length &&
        (fields.expected !== undefined || fields.expectedFile !== undefined) &&
        !check.scoring
          ? { path: 'scoring', error: '同时核对正文和文件时请提供正文评分判项。' }
          : undefined)
      if (issue) {
        delete draft.scoringFailure
        if (check) {
          delete check.scoring
          draft.check = check
          delete draft.input
        } else if (input) {
          draft.input = input
          delete draft.check
        }
        revision.issue = issue
        task.error = issue.error
        draft.stage = check ? 'review' : 'answer'
        log('评分参数待修正，已保留题稿，尚未执行。')
        return finish({
          ...describeCase(task),
          error: issue.error,
          stage: draft.stage,
          actions: ['inspect_case', 'update_case'],
          ...privateProgress(run, space),
        })
      }
      log('正在独立核对输入、预期结果及实际覆盖的条件。')
      let row: Comparison
      try {
        // Only input characteristics go to the task writer, never the
        // expected observation or the reason for adding a private group.
        row = await runner.checkIndependent({
          purpose:
            planned && planned.group.purpose !== purpose
              ? planned.group.purpose + '\n本次输入还需满足' + purpose
              : purpose,
          prior: rows.map((c) => c.check),
          draft: task.draft,
          // The author names the focus. Review all applicable constraints
          // so a narrow probe cannot silently bypass a standing requirement.
          requirements: behavior.map(conditionTitle),
          check,
          input,
        })
      } catch (e) {
        signal.throwIfAborted()
        if (!(e instanceof CheckIssue || e instanceof SubmissionIssue || e instanceof NeedsClarification))
          throw e
        task.error = e.message
        log('独立任务仍待核对，已保留其他验收结果。')
        const retained = draft.check ?? draft.input
        if (retained) stamp(revision, retained)
        if (draft.scoringFailure?.grading) revision.failedGrading = draft.scoringFailure.grading
        revision.issue = {
          path: draft.scoringFailure ? 'scoring' : (draft.stage ?? 'review'),
          error: task.error,
        }
        return finish({
          ...describeCase(task),
          error: task.error,
          actions: ['inspect_case', 'update_case'],
          ...(draft.scoringFailure?.grading && { grading: draft.scoringFailure.grading }),
          ...privateProgress(run, space),
          stage: task.draft.stage,
          input: task.draft.input,
          rejected: task.draft.rejected?.at(-1),
          needsClarification: e instanceof NeedsClarification,
        })
      }
      signal.throwIfAborted()
      stamp(revision, row.check)
      // The review can rule out a planned measurement before either side runs.
      // A positive review alone can never establish a pass or fill a plan slot.
      if (planned) {
        const independent = independentCases([...rows, row]).has(row) ? independentRequirements(row, space.conditions, 'preflight') : []
        const missing = controls
          .filter((c) => planned.group.conditionIds?.includes(c.id) && !independent?.includes(conditionTitle(c)))
          .map((c) => c.id)
        if (missing.length) revision.missingIndependentFor = missing
      }
      const partial = planned && !planned.group.together && controls.some(c =>
        planned.group.conditionIds?.includes(c.id) && !revision.missingIndependentFor?.includes(c.id))
      if (args.executeWhenReady === false ||
          (revision.missingIndependentFor && !partial && args.executeWhenReady !== true)) {
        log('验题完成，已保留评分检查，尚未执行。')
        return finish({
          ...describeCase(task),
          validated: true,
          executed: false,
          ...(revision.missingIndependentFor && {
            guidance: '此稿无法独立核实全部计划项。可用 update_case 修订，仍有测量价值时传 executeWhenReady=true。继续操作请换新 requestId。无法补足时可提交 stopReason。',
          }),
          actions: ['update_case'],
          grading: row.grading,
          scoringInputs: scoringInputs(row.check),
        })
      }
      if (planned) {
        row.planId = planned.binding.planId
        row.planSample = planned.binding.planSample
        if (planned.group.method === 'selected') row.candidateOnly = true
      }
      task.comparison = rows.push(row)
      log('新任务已通过独立验题，开始执行。')
    }
    if (!task.comparison) throw new CheckIssue('本题尚未通过独立核对。')
    const row = rows[task.comparison - 1]
    if (!row) throw new Error('验收任务与执行记录不一致。')
    if (!(space.candidate ? row.candidateVerdict : row.originalVerdict)) await runner.execute(row)
    signal.throwIfAborted()
    if (row.seal) return finish({
      ...describeCase(task), ...blindWork(run), ...privateProgress(run, space),
      executed: true, graded: false, actions: ['inspect_sealed', 'complete_controls'],
    })
    recordResults(run, space, { comparison: task.comparison, operationId: currentActivity()?.operationId })
    const index = proofIndex(run, space)
    const proof = index.find((p) => p.kind === 'comparison' && p.comparison === task.comparison)
    const feedback = privateProgress(run, space)
    if (!proof)
      return finish({ error: '该样本尚无实测判定，请继续原任务。', ...describeCase(task), ...feedback })
    const unresolved = new Set(
      index.flatMap((p) => [...(p.unresolvedFor ?? []), ...(p.replacementFor ?? [])]),
    )
    const settled = new Set(
      index.flatMap((p) => [
        ...(p.passedFor ?? []).filter((id) => !unresolved.has(id)),
        ...(p.failedFor ?? []),
      ]),
    )
    // A first pass can settle the opinion on a condition while the group
    // still needs additional distinct inputs or an explicit stability check.
    for (const id of feedback.remainingPlanConditions ?? []) settled.delete(id)
    for (const id of feedback.unstableConditions ?? []) settled.delete(id)
    // Let the private evaluator localize a failed text check in the same
    // turn. File contents and execution details stay behind inspect_execution.
    const output = (space.candidate ? row.candidate : row.original)?.output
    const showFailure =
      proof.status === 'fail' &&
      !row.check.fileTask &&
      output !== undefined &&
      !researchSecret(output) &&
      !privateContent(output, modelKey)
    log('独立任务已完成，返回实际覆盖情况。')
    return finish({
      proof,
      ...feedback,
      ...describeCase(task),
      check: row.check,
      ...(row.grading && { grading: row.grading }),
      original: row.originalVerdict,
      candidate: row.candidateVerdict,
      ...(showFailure && { selectedOutput: output }),
      remainingConditions: controls.filter((c) => !c.stopReason && !settled.has(c.id)).map((c) => c.id),
    })
  }
  const repeat: AgentTool = {
    name: 'repeat_case',
    description: '对已验收计划内的输入，按原评分规则追加选定版本的同题复答。total 是累计额外次数，不含首答。说明担心的波动及对结论的影响。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['comparison', 'total', 'reason'],
      properties: {
        comparison: { type: 'integer', minimum: 1 },
        total: { type: 'integer', minimum: 1 }, reason: str,
      },
    },
    execute: args => enqueue(async () => {
      authorize(args)
      const { comparison, total } = args
      const reason = text(args.reason)
      if (typeof comparison !== 'number' || !Number.isSafeInteger(comparison) || comparison < 1 ||
          typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1)
        throw new CheckIssue('请指定已有题号和正整数累计复答次数。')
      const row = run.comparisons?.[comparison - 1]
      const group = space.casePlan?.items.find(item => item.id === row?.planId)
      const verdict = space.candidate ? 'candidateVerdict' : 'originalVerdict'
      if (!group || !row || row.kind !== 'validation' || row.source === 'history' || row.error ||
          row.review?.status !== 'accept' || !row[verdict] ||
          (row.reassessment && (row.reassessment.outcome !== 'confirmed' ||
            row.reassessment.pendingGrade || row.reassessment.pendingRuling)) ||
          ['reviewing', 'approved', 'unresolved'].includes(row.revisions?.at(-1)?.status ?? '') ||
          (run.selectedAttempt ?? 0) !== space.candidate)
        throw new CheckIssue('只能复答本轮已核实、已有首答的验收任务。')
      const requested = row.repeatRequests?.at(-1)?.total ?? plannedRepeats(group, row, space)
      if (total < requested) throw new CheckIssue('不能减少已申请的复答次数。')
      if (total > requested) (row.repeatRequests ??= []).push({ total, reason })
      if ((row.repetitions?.length ?? 0) < total || row.repetitions?.some(r => !r[verdict])) {
        log('验收 Agent 正在核对选定版本的同题稳定性。')
        await runner.execute(row)
      }
      signal.throwIfAborted()
      const proof = proofIndex(run, space).find(p => p.kind === 'comparison' && p.comparison === comparison)
      return { ...privateProgress(run, space), proof }
    }),
  }
  const tools = [runCase, update, inspect, repeat]
  const indexSchema = { type: 'integer', minimum: 1 }
  async function report(index: number, row: Comparison) {
    await runner.execute(row)
    signal.throwIfAborted()
    if (!row.seal) recordResults(run, space, { comparison: index, operationId: currentActivity()?.operationId })
    return {
      comparison: index, graded: !row.seal,
      ...blindWork(run), ...privateProgress(run, space),
      proof: proofIndex(run, space).find(p => p.kind === 'comparison' && p.comparison === index),
    }
  }
  if (runner.reviewReserved && run.pendingReviews?.length) tools.push({
    name: 'review_reserved',
    description: '继续私有验题尚未完成的用户预留输入。index 取自 pendingReviews，不改变输入或评分规则。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['index'], properties: { index: indexSchema },
    },
    execute: args => enqueue(async () => {
      authorize(args)
      const index = Number(args.index)
      if (!Number.isSafeInteger(index) || !run.pendingReviews?.includes(index))
        throw new CheckIssue('请指定尚未核实的预留输入编号。')
      const row = await runner.reviewReserved!(index)
      signal.throwIfAborted()
      authorize(args)
      const position = run.comparisons!.push(row)
      run.pendingReviews = run.pendingReviews.filter(n => n !== index)
      if (!run.pendingReviews.length) {
        delete run.pendingReviews
        delete run.reservedDrafts
      }
      log('已补齐一份预留输入的独立审核，沿用本次选版。')
      return report(position, row)
    }),
  })
  function sealed(args: Args) {
    authorize(args)
    const index = Number(args.comparison)
    const row = run.comparisons?.[index - 1]
    if (!Number.isSafeInteger(index) || !row?.seal || !runner.grading || !currentGrading(row, runner.grading) ||
        (run.selectedAttempt ?? 0) !== space.candidate || space.status !== 'running' || row.kind !== 'validation')
      throw new CheckIssue('仅可为当前版本仍处于密封状态的独立任务补对照。')
    prepareSeal(run, row)
    return { row, index, pending: outstandingControls(row, space) }
  }
  if (runner.grading && space.risks?.length) tools.push({
    name: 'inspect_sealed',
    description: '只查密封题的原题、参考答案、判项和待补风险，不会返回底座答卷或分数。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['comparison'], properties: { comparison: indexSchema },
    },
    execute: args => enqueue(async () => {
      const { row, index, pending } = sealed(args)
      return {
        comparison: index, pending, version: row.grading!.version, check: row.check,
        methods: row.grading!.methods, issues: row.review?.pendingEvidence,
      }
    }),
  }, {
    name: 'complete_controls',
    description: '在未见答卷时为已锁定的风险补充一组核验。填 inspect_sealed 的 comparison、version、riskId 和推导 derivation。内置文件任务用 changes，其他任务用 criterion 与正反对照 tests、positive、negative。全部补齐后按原规则拆封评分。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['comparison', 'version', 'riskId', 'derivation'],
      properties: { ...blindControlsSchema, comparison: indexSchema, version: str },
    },
    execute: args => enqueue(async () => {
      const { row, index, pending } = sealed(args)
      if (args.version !== row.grading!.version || !pending.includes(String(args.riskId)))
        throw new CheckIssue('只能补齐本题锁定版本中尚未验证的风险。')
      const seal = row.seal!
      const verify = () => {
        const current = sealed(args)
        if (current.row !== row || row.seal !== seal || !current.pending.includes(String(args.riskId)) ||
            row.grading!.version !== args.version)
          throw new CheckIssue('题目或评分版本已变化，不能沿用原答卷。')
      }
      const progress = controlProgress(seal, {
        seal: seal.binding, index, version: args.version, riskId: args.riskId,
      }, verify, log)
      const result = await blindControls(structuredClone(row), space, args, runner.grading!, progress)
      verify()
      if (result.grading.version !== args.version ||
          !currentGrading({ ...row, ...result }, runner.grading!))
        throw new CheckIssue('题目或评分版本已变化，不能沿用原答卷。')
      const remaining = outstandingControls({ ...row, ...result }, space)
      if (remaining.includes(String(args.riskId))) throw new CheckIssue('本次对照仍不能区分该错误。')
      row.review = result.review
      row.grading = result.grading
      progress.clear()
      log('已按原评分版本验证补充对照。')
      if (remaining.length) return { comparison: index, ...blindWork(run) }
      return report(index, row)
    }),
  })
  return tools
}

export function caseTool(...args: Parameters<typeof caseTools>): AgentTool {
  return caseTools(...args)[0]
}
