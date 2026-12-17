import { currentActivity } from './activity.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Check, Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceSpace } from './acceptance-contract.ts'
import { members, proofIndex, recordResults, text } from './acceptance-evidence.ts'
import { evaluationFile } from './acceptance-resources.ts'
import { binary } from './evidence-overlap.ts'
import { deliveryPaths, retainedEvaluators } from './file-contract.ts'
import type { IndependentDraft } from './task-draft.ts'
import { scoringInstructions, scoringSchema } from './evaluation/authoring.ts'
import { readScoring } from './evaluation/plan.ts'
import { researchSecret } from './research-privacy.ts'
import { evidenceIds, evidenceSelection } from './research-review.ts'
import { privateContent } from './planner-data.ts'
import { awaitingPlan, plannedCase, privateProgress } from './private-plan.ts'
import { NeedsClarification } from './checks.ts'
import { SubmissionIssue, type AgentTool } from './planner.ts'
import { CheckIssue, type trials } from './trials.ts'

export interface Runner {
  checkIndependent: ReturnType<typeof trials>['checkIndependent']
  execute: (row: Comparison) => Promise<void>
}
type Args = Record<string, unknown>
const str = { type: 'string', minLength: 1 }
const ids = { type: 'array', items: str, minItems: 1, uniqueItems: true }

type Input = NonNullable<IndependentDraft['input']>
function submitted(run: Run, space: AcceptanceSpace, purpose: string, a: Args): Check | Input | undefined {
  const lookup = (id: unknown) => {
    const f = evaluationFile(space, text(id))
    if (!f || f.encoding) throw new CheckIssue('请使用本验收工作区内已保存的文本文件。')
    return f
  }
  if (
    !['prompt', 'expected', 'expectedFile', 'inputFiles', 'outputFiles', 'match', 'deliverables', 'reply'].some(
      (k) => a[k] !== undefined,
    )
  )
    return
  // Whitespace can itself be part of a task. Validate without rewriting it.
  const prompt = run.fileTask && a.prompt === undefined ? run.trial : a.prompt
  if (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed() || prompt.includes('\0'))
    throw new CheckIssue('请提供完整题面。')
  const base = { purpose, prompt, label: purpose }
  if (run.fileTask || a.inputFiles !== undefined || a.outputFiles !== undefined ||
      a.deliverables !== undefined || a.reply !== undefined) {
    if (binary(run.fileTask)) throw new CheckIssue('二进制文件须由用户指定验收输入和期望。')
    if (a.deliverables !== undefined &&
        (!Array.isArray(a.deliverables) || a.deliverables.some(name => typeof name !== 'string')))
      throw new CheckIssue('请提供交付文件路径数组。')
    const reply = a.reply ?? run.fileTask?.reply
    if (reply !== undefined && reply !== 'optional' && reply !== 'required' && reply !== 'forbidden')
      throw new CheckIssue('请明确正文交付要求。')
    const files = (ids: unknown) => {
      if (!Array.isArray(ids)) throw new CheckIssue('请提交验收工作区文件编号数组。')
      const entries = ids.map(lookup)
      if (new Set(entries.map((f) => f.name)).size !== entries.length)
        throw new CheckIssue('同名文件只能选择一个版本。')
      return Object.fromEntries(entries.map((f) => [f.name, f.content]))
    }
    const inputs = a.inputFiles === undefined ? { ...run.fileTask?.inputs } : files(a.inputFiles)
    const outputs = a.outputFiles === undefined ? {} : files(a.outputFiles)
    const declared = a.deliverables as string[] | undefined
    const paths = declared ?? (run.fileTask ? deliveryPaths(run.fileTask) : Object.keys(outputs))
    const evaluators = retainedEvaluators(run.fileTask?.evaluators, paths)
    const delivery: Pick<Input, 'deliverables' | 'reply'> = {
      ...(declared || !run.fileTask || run.fileTask.deliverables ||
        (a.scoring && paths.some(path => !Object.hasOwn(outputs, path))) ? { deliverables: paths } : {}),
      ...(reply && { reply }),
    }
    const written = a.expected !== undefined || a.expectedFile !== undefined
    if (written && (reply === 'forbidden' || a.expected !== undefined && a.expectedFile !== undefined))
      throw new CheckIssue('请核对正文要求并只提供一份正文预期。')
    const expected = a.expectedFile === undefined ? a.expected : lookup(a.expectedFile).content
    if (written && (typeof expected !== 'string' || !expected.trim()))
      throw new CheckIssue('请提供有效的正文预期。')
    if (!written && a.outputFiles === undefined && a.scoring === undefined)
      return { prompt, inputs, ...delivery }
    if (written && paths.length && !a.scoring)
      throw new CheckIssue('同时核对正文和文件时请提供正文评分判项。')
    if (!paths.length && !Object.keys(inputs).length && typeof expected === 'string')
      return { ...base, match: a.match === 'exact' ? 'exact' : 'rubric', expected }
    return {
      ...base,
      match: paths.length ? 'exact' : 'rubric',
      expected: typeof expected === 'string' ? expected : '逐项核对交付文件。',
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

export function caseTool(
  run: Run,
  space: AcceptanceSpace,
  runner: Runner,
  signal: AbortSignal,
  log: (s: string) => void,
  modelKey: string,
): AgentTool {
  return {
    name: 'run_case',
    description:
      '已登记计划时须给 planId，同组多个独立输入用 sample 指定序号。重试同一序号沿用原目的、条件和任务。已执行但未覆盖计划条件时可写 replacementReason 换题，旧结果仍保留。' +
      '在锁定的版本上执行独立任务。只给 purpose、conditionIds 时委托独立会话设计输入并推导答案。也可自己给输入，由看不到候选和答卷的独立会话推导结果，或连同独立核算的期望一起提交。文本题给 prompt，自拟期望时另给 match 和原样 expected 或 expectedFile（文件编号）。自拟 exact 仅作建议，事前依据未明确要求逐字匹配时改用 rubric。文件题可给新题面 prompt 或同名 inputFiles（文件编号数组），省略的部分沿用首例。没有输入文件时给新题面。自拟交付时另给 outputFiles，沿用既有路径及判据。独立验题通过才执行。沿用同一目的和条件重试只补未完成的步骤。已执行结果不可覆盖。自行提交完整题面及预期时可附 scoring，requirement 填已登记的 behavior 条件编号。\n' +
      '可用 deliverables 指定本题交付路径，reply 说明是否提交正文。只读附件后回答时 deliverables 填 []，expected 为正文判据。仅交付路径也可按 path 设计评分方案。\n' + scoringInstructions,
    parameters: {
      type: 'object',
      required: ['purpose', 'conditionIds', ...(space.casePlan || awaitingPlan(run, space) ? ['planId'] : [])],
      additionalProperties: false,
      properties: {
        planId: { ...str, description: 'plan_cases 返回的验收组编号。' },
        sample: { type: 'integer', minimum: 1, description: '本组第几个不同输入，从 1 开始。count 大于 1 时必填。' },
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
        deliverables: { type: 'array', items: str },
        reply: { type: 'string', enum: ['required', 'forbidden', 'optional'] },
        outputFiles: ids,
        scoring: scoringSchema,
      },
    },
    async execute(a) {
      const purpose = text(a.purpose)
      const citations = evidenceIds(a.evidenceIds)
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
      const submission = submitted(run, space, purpose, a)
      const check = submission && 'expected' in submission ? submission : undefined
      const input = submission && !('expected' in submission) ? submission : undefined
      if (a.scoring !== undefined) {
        if (!check) throw new CheckIssue('请将 scoring 与本题输入、预期结果一起提交。')
        try {
          const plan = readScoring(a.scoring)
          // C numbers include non-behavior conditions. Resolve against the
          // actual registry before the independent review chooses coverage.
          for (const item of plan.criteria) {
            const c = behavior.find(
              (c) => item.requirement === c.id || item.requirement === conditionTitle(c),
            )
            if (!c) throw new CheckIssue('评分判项须关联已登记的 behavior 条件。')
            item.requirement = conditionTitle(c)
          }
          check.scoring = plan
        } catch (error) {
          if (error instanceof SubmissionIssue) throw new CheckIssue(error.message)
          throw error
        }
      }
      if (task?.comparison && citations && !isDeepStrictEqual(task.draft.evidenceIds, citations))
        throw new CheckIssue('本题已经执行，更换依据请另行验题。')
      if (task?.comparison && submission) {
        const prior = rows[task.comparison - 1].check
        if (
          prior.prompt !== submission.prompt ||
          (check &&
            (check.match !== (prior.requestedMatch ?? prior.match) ||
              check.expected !== prior.expected ||
              (check.scoring &&
                !isDeepStrictEqual(check.scoring, task.draft.check?.scoring ?? prior.scoring)) ||
              !isDeepStrictEqual(check.fileTask, prior.fileTask))) ||
          (input && (!isDeepStrictEqual(input.inputs, prior.fileTask?.inputs) ||
            input.reply !== prior.fileTask?.reply ||
            !isDeepStrictEqual(input.deliverables, prior.fileTask?.deliverables)))
        )
          throw new CheckIssue('此目的下的任务已执行。修改了输入、期望或评分方案时，请另选未测样本并重新验题。')
      }
      if (!task) {
        task = { id: 'T' + (space.cases.length + 1), ...planned?.binding, purpose, conditionIds, draft: {} }
        space.cases.push(task)
      }
      if (!task.comparison) {
        if (citations) task.draft.evidenceIds = citations
        delete task.error
        log('正在独立核对输入、预期结果及实际覆盖的条件。')
        let row: Comparison
        try {
          // Only input characteristics go to the task writer, never the
          // expected observation or the reason for adding a private group.
          row = await runner.checkIndependent({
            purpose: planned && planned.group.purpose !== purpose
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
          return {
            error: task.error,
            ...privateProgress(run, space),
            stage: task.draft.stage,
            task: task.id,
            input: task.draft.input,
            rejected: task.draft.rejected?.at(-1),
            needsClarification: e instanceof NeedsClarification,
          }
        }
        signal.throwIfAborted()
        if (planned) {
          row.planId = planned.binding.planId
          row.planSample = planned.binding.planSample
          if (planned.group.method === 'selected') row.candidateOnly = true
        }
        task.comparison = rows.push(row)
        log('新任务已通过独立验题，开始执行。')
      }
      const row = rows[task.comparison - 1]
      if (!row) throw new Error('验收任务与执行记录不一致。')
      if (!(space.candidate ? row.candidateVerdict : row.originalVerdict)) await runner.execute(row)
      signal.throwIfAborted()
      recordResults(run, space, { comparison: task.comparison, operationId: currentActivity()?.operationId })
      const index = proofIndex(run, space)
      const proof = index.find((p) => p.kind === 'comparison' && p.comparison === task.comparison)
      const feedback = privateProgress(run, space)
      if (!proof) return { error: '该样本尚无实测判定，请继续原任务。', task: task.id, ...feedback }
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
      return {
        proof,
        ...feedback,
        task: task.id,
        check: row.check,
        ...(row.grading && { grading: row.grading }),
        original: row.originalVerdict,
        candidate: row.candidateVerdict,
        ...(showFailure && { selectedOutput: output }),
        remainingConditions: controls.filter((c) => !c.stopReason && !settled.has(c.id)).map((c) => c.id),
      }
    },
  }
}
