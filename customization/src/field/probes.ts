import type { Comparison, FileEvaluator, FileTask, Run, Skill, TaskService } from '../../contract.ts'
import { componentDigest } from '../components.ts'
import { conditionTitle, type AcceptanceSpace, type Runner } from '../acceptance-contract.ts'
import { evaluationFile } from '../acceptance-resources.ts'
import type { Progress } from '../activity.ts'
import { browserAuthoring, NeedsClarification } from '../checks.ts'
import { taskBrowserStatus } from '../environments/task-browser.ts'
import { prepareGrading } from '../evaluation/engine.ts'
import { checkReferenceFiles, resolveEvaluationScripts } from '../evaluation/library.ts'
import { normalizeSubmittedScoring, scoringInstructions } from '../evaluation/authoring.ts'
import { digest } from '../execution.ts'
import { submittedFiles } from '../file-probes.ts'
import { privateContent } from '../planner-data.ts'
import { SubmissionIssue, type AgentTool } from '../planner.ts'
import { caseKey } from '../records.ts'
import { pendingRepeats, requestRepeats } from '../repeat-plan.ts'
import { researchSecret } from '../research-privacy.ts'
import { needsDeliveryReview } from '../review-policy.ts'
import { attachCriterionToObservation, bindComparisonSample, summarizeSampleStatus } from '../sample-operations.ts'
import { hasServiceChecks, taskServiceSchema } from '../service-contract.ts'
import {
  CheckIssue,
  createDirectComparison,
  hasObservedSide,
  parseDirectProvenance,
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
  return summarizeSampleStatus(run, comparison, row, selected)
}

function reviewed(row: Comparison) {
  if (row.review) return row.review.status === 'accept'
  return true
}

function resolveWorkspaceFile(space: AcceptanceSpace, id: unknown, output = false) {
  if (typeof id !== 'string' || !id.trim()) {
    throw new CheckIssue('文件编号须为非空字符串。')
  }
  const f = evaluationFile(space, id.trim())
  if (!f || f.encoding) {
    throw new CheckIssue('请使用本验收工作区内已保存的文本文件。')
  }
  if (f.referenceId && !output) {
    throw new CheckIssue('参考实现的结果只能作为本题的 outputFileIds。')
  }
  return f
}

function resolveWorkspaceFiles(space: AcceptanceSpace, ids: unknown, field: string, output = false): Record<string, string> {
  if (!Array.isArray(ids)) {
    throw new CheckIssue(field + ' 请提交验收工作区文件编号数组。')
  }
  const entries = ids.map((id) => resolveWorkspaceFile(space, id, output))
  if (new Set(entries.map((f) => f.name)).size !== entries.length) {
    throw new CheckIssue('同名文件只能选择一个版本。')
  }
  return Object.fromEntries(entries.map((f) => [f.name, f.content]))
}

function mergeFileMaps(
  inline: Record<string, string> | undefined,
  fromIds: Record<string, string> | undefined,
  labelName: string,
): Record<string, string> | undefined {
  if (inline === undefined && fromIds === undefined) return undefined
  const merged: Record<string, string> = { ...(inline ?? {}) }
  for (const [name, content] of Object.entries(fromIds ?? {})) {
    if (Object.hasOwn(merged, name)) {
      throw new CheckIssue(`${labelName} 中文件名 ${name} 与内联文件重复，请只提供一份。`)
    }
    merged[name] = content
  }
  return merged
}

function parseScoring(raw: unknown, space: AcceptanceSpace) {
  if (raw === undefined) return undefined
  try {
    const normalized = structuredClone(
      resolveEvaluationScripts(space, normalizeSubmittedScoring(raw)),
    ) as {
      criteria?: { requirement?: string }[]
    }
    const behavior = space.conditions.filter((c) => c.kind === 'behavior')
    if (Array.isArray(normalized?.criteria) && space.conditions.length) {
      for (const item of normalized.criteria) {
        if (typeof item?.requirement === 'string') {
          const registered = space.conditions.find((c) => c.id === item.requirement)
          if (registered && registered.kind !== 'behavior') {
            throw new CheckIssue('评分方案 criteria.requirement 只能引用已登记的 behavior 条件编号。')
          }
          const found = behavior.find((c) => c.id === item.requirement)
          if (found) item.requirement = conditionTitle(found)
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
    expectedFileId: { ...text, description: '可选，引用本验收工作区已保存文本文件编号作为 expected，不能与 expected 同时提供。' },
    exact: { type: 'boolean' },
    match: { type: 'string', enum: ['rubric', 'exact'] },
    scoring: { description: '可选评分方案对象，含 criteria 和可选 scripts、tests。' },
    inputs: files,
    inputFileIds: { type: 'array', items: text, description: '可选，引用本验收工作区已保存文本文件编号作为输入文件。' },
    outputs: files,
    outputFileIds: { type: 'array', items: text, description: '可选，引用本验收工作区已保存文本文件或参考实现输出编号作为参考文件。' },
    deliverables: { type: 'array', items: text },
    reply: { type: 'string', enum: ['optional', 'required', 'forbidden'] },
    evaluators: { type: 'object', description: '可选文件比较规则映射（路径 -> FileEvaluator）。' },
    service: taskServiceSchema(true, browserAvailable),
    ruleApplications: { type: 'array', description: '可选，适用或不适用的跨题规则声明。' },
    provenance: {
      type: 'object',
      additionalProperties: false,
      properties: { source: text, url: text, materialId: text, note: text },
    },
    conditions: { type: 'array', items: text, description: '适用条件说明。' },
    conditionIds: { type: 'array', items: text, uniqueItems: true, description: '关联的已登记 behavior 条件编号。' },
    doubts: { type: 'array', items: text, description: '当前存在的疑点或待确认事项。' },
    baseline: { type: 'boolean', description: '是否同时运行起始版做同题对照。' },
    paired: { type: 'boolean', description: 'baseline 的同义选项，true 表示同题对照双方。' },
    repeats: { type: 'integer', minimum: 1, description: '可选，追加同题复答次数（不含首答）。' },
    planId: { ...text, description: '可选，关联验收计划中的组编号。' },
    sample: { type: 'integer', minimum: 1, description: '可选，指定计划组内的样本位置。' },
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
  options?: { environmentRoot?: string; baseline?: Skill[] },
): AgentTool[] {
  if (!run.acceptance || !run.comparisons) return []
  const { acceptance: space, comparisons: rows } = run
  const { candidate } = space
  const selected = candidate ? 'candidate' : 'original'
  const verdict = candidate ? 'candidateVerdict' : 'originalVerdict'
  const { available } = taskBrowserStatus()
  const secret = (data: unknown) => privateContent(data, runner.grading?.model.apiKey) || researchSecret(data)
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
        const reply = (writes.get(space) ?? Promise.resolve()).then(async () => {
          try {
            authorize()
            if (Object.keys(args).some((key) => !Object.hasOwn(properties, key)) || secret(args)) {
              throw new CheckIssue('请只提交本工具允许的参数，勿提供凭据、环境配置或私密资料。')
            }
            return await act(args)
          } catch (error) {
            runner.grading?.signal.throwIfAborted()
            if (!(error instanceof CheckIssue || error instanceof SubmissionIssue || error instanceof NeedsClarification))
              throw error
            return {
              error: secret(error.message)
                ? '请核对本次试用材料。'
                : error.message
                    .replaceAll('inputFiles', 'inputs')
                    .replaceAll('outputFiles', 'outputs')
                    .replaceAll('无附件时填 []', '无附件时填 {}')
                    .replaceAll('outputs=[]', 'outputs={}'),
            }
          }
        })
        writes.set(space, reply.then(() => {}, () => {}))
        return reply
      },
    }
  }

  function current(comparison: unknown, completed = true) {
    if (!positive(comparison)) throw new CheckIssue('请指定试用记录序号。')
    const row = rows[comparison - 1]
    if (
      !row ||
      row.kind !== 'validation' ||
      row.error ||
      (row.observeOnly
        ? row.source === 'history' || !space.cases.some((task) => task.comparison === comparison)
        : !reviewed(row)) ||
      (completed && (!row[selected] || !hasObservedSide(row, selected))) ||
      (row.reassessment &&
        (row.reassessment.outcome !== 'confirmed' ||
          row.reassessment.pendingGrade ||
          row.reassessment.pendingRuling)) ||
      ['reviewing', 'approved', 'unresolved'].includes(row.revisions?.at(-1)?.status ?? '')
    ) {
      throw new CheckIssue('请选择本轮已核实的探测记录，不能重发有争议或损坏的任务。')
    }
    return { comparison, row }
  }

  async function measure({ comparison, row }: ReturnType<typeof current>, baseline: boolean) {
    if (baseline && candidate && row.candidateOnly) {
      delete row.candidateOnly
      log('按原输入和初态补测起始版，保留选定版本的答卷。')
    }
    if (
      !hasObservedSide(row, selected) ||
      (!row.candidateOnly && !hasObservedSide(row, 'original')) ||
      pendingRepeats(row, candidate)
    ) {
      await runner.execute(row)
      authorize()
    }
    return summary(run, comparison, row, selected)
  }

  const verifyPlan = async (row: Comparison) => {
    if (!row.check.scoring || !runner.grading) return row
    const record = await prepareGrading(row, runner.grading)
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
    const planId = raw.planId === undefined ? undefined : String(raw.planId)
    const group = planId ? space.casePlan?.items.find((i) => i.id === planId) : undefined
    if (planId !== undefined && !group) {
      throw new CheckIssue('planId 须指向当前验收计划中的有效组编号。')
    }
    let sample: number | undefined
    if (raw.sample !== undefined) {
      if (!group) throw new CheckIssue('sample 请与 planId 一起提供。')
      if (!positive(raw.sample) || (group && raw.sample > group.count)) {
        throw new CheckIssue('sample 须为正整数且在所选计划组范围内。')
      }
      sample = raw.sample
    }
    if (group && sample === undefined) {
      const used = new Set(
        rows
          .filter((r) => r.planId === group.id && typeof r.planSample === 'number')
          .map((r) => r.planSample!),
      )
      for (let slot = 1; slot <= group.count; slot++) {
        if (!used.has(slot)) {
          sample = slot
          break
        }
      }
      sample ??= 1
    }
    const observeOnly = raw.observeOnly === true
    if (raw.observeOnly !== undefined && typeof raw.observeOnly !== 'boolean') {
      throw new CheckIssue('observeOnly 请填写布尔值。')
    }
    if (
      observeOnly &&
      (!raw.prompt ||
        raw.expected !== undefined ||
        raw.expectedFileId !== undefined ||
        raw.match !== undefined ||
        raw.exact !== undefined ||
        raw.outputs !== undefined ||
        raw.outputFileIds !== undefined ||
        raw.evaluators !== undefined ||
        raw.scoring !== undefined)
    ) {
      throw new CheckIssue('observeOnly=true 时请提供 prompt 与可选输入材料，省略 expected、expectedFileId、match、exact、outputs、outputFileIds、evaluators 和 scoring。')
    }
    if (observeOnly && run.fileTask?.environment) {
      throw new CheckIssue('指定任务环境时请按常规方式核验，不能使用 observeOnly。')
    }
    if (raw.expected !== undefined && raw.expectedFileId !== undefined) {
      throw new CheckIssue('expected 与 expectedFileId 不能同时提供。')
    }
    if (raw.baseline !== undefined && raw.paired !== undefined && raw.baseline !== raw.paired)
      throw new CheckIssue('paired 与 baseline 的取值矛盾，请明确是否需要对照。')
    const pairedFlag = raw.paired ?? raw.baseline
    if (pairedFlag !== undefined && typeof pairedFlag !== 'boolean') {
      throw new CheckIssue('baseline/paired 请填写布尔值。')
    }
    const baseline = pairedFlag ?? (group ? group.method === 'paired' : false)
    let repeats: number | undefined
    if (raw.repeats !== undefined) {
      if (!positive(raw.repeats)) {
        throw new CheckIssue('repeats 请填写正整数。')
      }
      repeats = raw.repeats
    }
    const purpose = label(raw.purpose, group?.purpose ?? (observeOnly ? '观察实际作答' : '独立核验'))
    const conditionIds = parseDirectStringArray(raw.conditionIds, 'conditionIds') ?? group?.conditionIds ?? []
    const behavior = space.conditions.filter((c) => c.kind === 'behavior')
    if (conditionIds.some((id) => !behavior.some((c) => c.id === id))) {
      throw new CheckIssue('conditionIds 只能引用已登记的 behavior 条件编号。')
    }
    if (group?.together && group.conditionIds?.some((id) => !conditionIds.includes(id))) {
      throw new CheckIssue('conditionIds 须包含本组计划核对的全部行为条件。')
    }
    const requirements = behavior.filter((c) => conditionIds.includes(c.id)).map(conditionTitle)

    const resolvedInputFiles =
      raw.inputFileIds === undefined ? undefined : resolveWorkspaceFiles(space, raw.inputFileIds, 'inputFileIds', false)
    const resolvedOutputFiles =
      raw.outputFileIds === undefined ? undefined : resolveWorkspaceFiles(space, raw.outputFileIds, 'outputFileIds', true)
    const resolvedExpected =
      raw.expectedFileId !== undefined
        ? resolveWorkspaceFile(space, raw.expectedFileId, false).content
        : typeof raw.expected === 'string'
          ? raw.expected
          : undefined

    const id = 'P-' + digest([space.id, candidate, planId, observeOnly, raw])
    const desiredRepeats = repeats ?? group?.repeats
    function execute(comparison: number) {
      const trial = current(comparison, false)
      if (desiredRepeats) requestRepeats(trial.row, desiredRepeats, purpose, baseline, candidate)
      return measure(trial, baseline)
    }
    function existingTrial(row: Comparison) {
      const key = caseKey(row.check.prompt, row.check.fileTask)
      const index = rows.findIndex(c => key === caseKey(c.check.prompt, c.check.fileTask))
      if (index < 0) return
      const existing = rows[index]
      if (existing.kind !== 'validation')
        throw new CheckIssue('已有相同输入的公开试用记录（comparison=' + (index + 1) + '），请直接核对原记录。')
      const diffs = trialSpecificationDifferences(existing, row)
      if (planId && existing.planId !== planId) diffs.push('planId')
      if (raw.sample !== undefined && existing.planSample !== sample) diffs.push('sample')
      if (diffs.length) {
        throw new CheckIssue('已有相同输入的独立试验（comparison=' + (index + 1) + '），以下字段存在差异：' +
          diffs.join('、') + '。复答请用 repeat_probe，为纯观察补判据请用 attach_criterion。已评分答卷请保留原判并记录分歧，结案后可重判。')
      }
      return index + 1
    }
    let task = space.cases.find((c) => c.id === id)
    if (!task?.comparison) {
      const prior = [...rows, ...(run.unmeasuredProbes ?? [])]
        .filter((c) => c.reservedIndex === undefined)
        .map((c) => c.check)
      let row: Comparison
      const hasDirectCriteria =
        observeOnly ||
        resolvedExpected !== undefined ||
        raw.outputs !== undefined ||
        raw.outputFileIds !== undefined ||
        raw.scoring !== undefined ||
        (raw.evaluators !== undefined &&
          typeof raw.evaluators === 'object' &&
          !Array.isArray(raw.evaluators) &&
          Object.keys(raw.evaluators as object).length > 0) ||
        hasServiceChecks(raw.service as TaskService | undefined)
      if (raw.prompt !== undefined && (typeof raw.prompt !== 'string' || !raw.prompt.trim()))
        throw new CheckIssue('prompt 应为非空字符串。')
      if (raw.match !== undefined && raw.match !== 'exact' && raw.match !== 'rubric')
        throw new CheckIssue('match 仅支持 exact 或 rubric。')
      if (raw.exact !== undefined && typeof raw.exact !== 'boolean')
        throw new CheckIssue('exact 请填写布尔值。')
      if (!raw.prompt && (hasDirectCriteria || raw.inputs !== undefined || raw.inputFileIds !== undefined ||
          raw.service !== undefined || raw.deliverables !== undefined || raw.reply !== undefined))
        throw new CheckIssue('提供输入文件、服务、交付约定或判据时请同时提供 prompt。')
      if (typeof raw.prompt === 'string' && (hasDirectCriteria || !runner.checkIndependent)) {
        // Direct trial authoring (Plan §5.1): validate format, files, service & scoring directly
        // without forcing a multi-model task-writer → answer-deriver → blind-reviewer chain.
        const inlineInputs = raw.inputs === undefined ? undefined : submittedFiles(raw.inputs, Object.keys(raw.inputs ?? {}))
        const inlineOutputs = raw.outputs === undefined ? undefined : submittedFiles(raw.outputs, Object.keys(raw.outputs ?? {}))
        const inputs = mergeFileMaps(inlineInputs, resolvedInputFiles, 'inputFileIds')
        const outputs = mergeFileMaps(inlineOutputs, resolvedOutputFiles, 'outputFileIds')
        if (raw.outputFileIds !== undefined) {
          checkReferenceFiles(space, raw.outputFileIds, raw.prompt, inputs ?? {})
        }
        const deliverables = parseDirectStringArray(raw.deliverables, 'deliverables')
        const scoring = parseScoring(raw.scoring, space)
        const ruleApplications = raw.ruleApplications as DirectTrialSpec['ruleApplications']
        const spec: DirectTrialSpec = {
          prompt: raw.prompt,
          purpose,
          label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : purpose,
          expected: resolvedExpected,
          exact: typeof raw.exact === 'boolean' ? raw.exact : undefined,
          match: raw.match === 'exact' || raw.match === 'rubric' ? raw.match : undefined,
          scoring,
          inputs,
          outputs,
          deliverables,
          reply: raw.reply as FileTask['reply'],
          evaluators: raw.evaluators as Record<string, FileEvaluator> | undefined,
          service: raw.service as TaskService | undefined,
          ruleApplications,
          provenance: parseDirectProvenance(raw.provenance),
          conditions: parseDirectStringArray(raw.conditions, 'conditions'),
          doubts: parseDirectStringArray(raw.doubts, 'doubts'),
          requirements: requirements.length ? requirements : undefined,
          observeOnly,
          kind: 'validation',
          source: 'agent',
          candidateOnly: Boolean(candidate && !baseline),
          planId,
          planSample: sample,
          prior,
          checkRoster: true,
        }
        checkProbeInput(run, {
          prompt: spec.prompt,
          ...(spec.inputs && { inputs: spec.inputs }),
          ...(spec.deliverables && { deliverables: spec.deliverables }),
          ...(spec.reply && { reply: spec.reply }),
          ...(spec.service && { service: spec.service }),
        })
        const preview = await createDirectComparison(run, { ...spec, checkRoster: false })
        const existing = existingTrial(preview)
        if (existing) return execute(existing)
        if (runner.directProbe) {
          row = await runner.directProbe(spec)
        } else if (runner.checkIndependent) {
          row = await runner.checkIndependent(
            observeOnly
              ? {
                  purpose,
                  prior,
                  requirements: behavior.map(conditionTitle),
                  observeOnly: true,
                  input: {
                    prompt: spec.prompt,
                    ...(spec.inputs && { inputs: spec.inputs }),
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
        } else {
          row = await createDirectComparison(run, spec, verifyPlan)
        }
      } else {
        if (raw.exact !== undefined || raw.match !== undefined || raw.ruleApplications !== undefined)
          throw new CheckIssue('指定匹配模式或规则时请同时提供试验判据。')
        const provenance = parseDirectProvenance(raw.provenance)
        const conditions = parseDirectStringArray(raw.conditions, 'conditions')
        const doubts = parseDirectStringArray(raw.doubts, 'doubts')
        if (!runner.checkIndependent) {
          throw new CheckIssue('请直接提供 prompt（以及 expected/scoring 或 observeOnly=true）。')
        }
        if (!task) {
          task = { id, purpose, conditionIds, ...(planId && { planId }), ...(sample && { planSample: sample }), draft: {} }
          space.cases.push(task)
        }
        const inlineInputs = raw.inputs === undefined ? undefined : submittedFiles(raw.inputs, Object.keys(raw.inputs ?? {}))
        const inputs = mergeFileMaps(inlineInputs, resolvedInputFiles, 'inputFileIds')
        const deliverables = parseDirectStringArray(raw.deliverables, 'deliverables')
        const delegatedInput =
          typeof raw.prompt === 'string' && raw.prompt.trim()
            ? {
                prompt: raw.prompt,
                ...(inputs && { inputs }),
                ...(deliverables && { deliverables }),
                ...(raw.reply ? { reply: raw.reply as FileTask['reply'] } : {}),
                ...(raw.service ? { service: raw.service as TaskService } : {}),
              }
            : undefined
        if (delegatedInput) checkProbeInput(run, delegatedInput)
        row = await runner.checkIndependent({
          purpose,
          prior,
          requirements: behavior.map(conditionTitle),
          focus: requirements.length ? requirements : undefined,
          ...(delegatedInput && { input: delegatedInput }),
          draft: task.draft,
        })
        if (provenance) row.check.provenance = provenance
        if (conditions) row.check.conditions = conditions
        if (doubts) row.check.doubts = doubts
      }
      authorize()
      if (!observeOnly && !reviewed(row)) {
        throw new CheckIssue(row.review?.reason ?? '该试验题稿未通过核验，未派发作答。')
      }
      checkProbeInput(run, row.check)
      const existing = existingTrial(row)
      if (existing) return execute(existing)
      if (candidate && !baseline) row.candidateOnly = true
      if (planId) row.planId = planId
      if (sample !== undefined) row.planSample = sample
      bindComparisonSample(row, {
        id,
        planId,
        planVersion: planId ? space.casePlan?.version : undefined,
        scored: !observeOnly,
      })
      if (!task) {
        task = { id, purpose, conditionIds, ...(planId && { planId }), ...(sample && { planSample: sample }), draft: {} }
        space.cases.push(task)
      }
      row.caseId = task.id
      task.comparison = rows.push(row)
      log(observeOnly ? '试用输入并记录作答与轨迹（纯观察，未判分）。' : '已校验新试验，开始在锁定版本上执行。')
    }
    return execute(task.comparison)
  }

  const singleProps = caseProperties(available)
  const runProbe = tool(
    'run_probe',
    '统一试验执行工具。支持单题或批量（传 cases 数组）直接编写题面与判据并执行，支持单侧（baseline=false）、双侧对照（baseline=true 或 paired=true）、同题复答（repeats）和仅观察（observeOnly=true）。' +
      '直接提供 prompt + expected/scoring/outputs 时直接校验格式、权限与评分脚本并执行，无需强制多模型盲审链。' +
      '可附 provenance（来源出处）、conditions（适用条件）、doubts（疑点）、conditionIds（关联已登记条件）和 planId。' +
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
          formatError(error) {
            if (!(error instanceof CheckIssue || error instanceof SubmissionIssue || error instanceof NeedsClarification)) {
              return undefined
            }
            return secret(error.message) ? '请核对本次试用材料。' : error.message
          },
        })
      }
      if (!args.purpose && !args.prompt && !args.planId) {
        throw new CheckIssue('请提供 prompt（直接编写试验）、cases（批量试验），或 purpose/planId。')
      }
      return runOne(args)
    },
  )

  const compare = tool(
    'compare_probe',
    '用同一输入和初态补测起始版，保留已测候选。comparison 为试验记录序号。',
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
      const { row } = trial
      const why = label(reason)
      if (!positive(total)) throw new CheckIssue('请给出正整数，不能减少已申请的复答次数。')
      requestRepeats(row, total, why, paired, candidate)
      return measure(trial, paired === true)
    },
  )

  const attachCriterion = tool(
    'attach_criterion',
    '为先前的纯观察（observeOnly）记录事后补充判据并核对已有答卷是否可复用。注明事后评价及此前查阅情况，不追认为事前盲评。',
    ['comparison', 'reason'],
    {
      comparison: index,
      reason: text,
      expected: text,
      match: { type: 'string', enum: ['rubric', 'exact'] },
      scoring: { description: '可选评分方案对象，含 criteria 和可选 scripts、tests。' },
    },
    async ({ comparison, reason, expected, match, scoring }) => {
      if (!runner.grading) throw new CheckIssue('当前会话缺少评分上下文，无法事后补充判据。')
      const trial = current(comparison, false)
      const priorAccess = space.field?.access?.findLast((a) =>
        a.links.some((l) => l.comparison === trial.comparison),
      )?.at
      const parsedScoring = parseScoring(scoring, space)
      const environmentRoot = options?.environmentRoot ?? runner.environmentRoot
      const baselineSkills = options?.baseline ?? runner.baseline
      const expectedComponents: Partial<Record<'original' | 'candidate', string>> = {
        ...(baselineSkills !== undefined && { original: digest(baselineSkills.map(componentDigest)) }),
        ...(run.skills !== undefined && { candidate: digest(run.skills.map(componentDigest)) }),
      }
      const result = await attachCriterionToObservation({
        run,
        space,
        row: trial.row,
        reason: label(reason),
        expected: typeof expected === 'string' ? expected : undefined,
        match: match === 'exact' || match === 'rubric' ? match : undefined,
        scoring: parsedScoring,
        grading: runner.grading,
        ...(environmentRoot && { environmentRoot }),
        ...(Object.keys(expectedComponents).length && { expectedComponents }),
        priorInspectedAt: priorAccess,
      })
      log('已为先前纯观察记录事后补充判据（标注事后评价，不追认为事前盲评）。')
      return { ...summary(run, trial.comparison, trial.row, selected), ...result }
    },
  )

  return [runProbe, compare, repeat, attachCriterion]
}
