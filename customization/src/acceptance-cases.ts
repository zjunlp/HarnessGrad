import { inputDomain } from './input-domain.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Check, Comparison, Run } from '../contract.ts'
import { conditionTitle, type AcceptanceSpace } from './acceptance-contract.ts'
import { members, proofIndex, recordResults, text } from './acceptance-evidence.ts'
import { evaluationFile } from './acceptance-resources.ts'
import { researchSecret } from './research-privacy.ts'
import { privateContent } from './planner-data.ts'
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

type Input = { prompt: string; inputs?: Record<string, string> }
function submitted(run: Run, space: AcceptanceSpace, purpose: string, a: Args): Check | Input | undefined {
  const lookup = (id: unknown) => {
    const f = evaluationFile(space, text(id))
    if (!f || f.encoding) throw new CheckIssue('请使用本验收工作区内已保存的文本文件。')
    return f
  }
  if (
    !['prompt', 'expected', 'expectedFile', 'inputFiles', 'outputFiles', 'match'].some(
      (k) => a[k] !== undefined,
    )
  )
    return
  const prompt = text(a.prompt)
  const base = { purpose, prompt, label: purpose }
  if (run.fileTask) {
    if (a.expected !== undefined || a.expectedFile !== undefined || a.match !== undefined)
      throw new CheckIssue('文件任务请使用 inputFiles、outputFiles。')
    const files = (ids: unknown) => {
      if (!Array.isArray(ids)) throw new CheckIssue('请提交验收工作区文件编号数组。')
      const entries = ids.map(lookup)
      if (new Set(entries.map((f) => f.name)).size !== entries.length)
        throw new CheckIssue('同名文件只能选择一个版本。')
      return Object.fromEntries(entries.map((f) => [f.name, f.content]))
    }
    const inputs = files(a.inputFiles ?? [])
    if (a.outputFiles === undefined) {
      if (prompt !== run.trial) throw new CheckIssue('委托推导时请沿用原始文件任务的题面。')
      return { prompt, inputs }
    }
    return {
      ...base,
      match: 'exact',
      expected: '逐项核对交付文件。',
      fileTask: {
        inputs,
        outputs: files(a.outputFiles),
        evaluators: run.fileTask.evaluators,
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
      '在锁定的版本上执行独立新任务。只给 purpose、conditionIds 时委托独立会话设计输入并推导答案。只附 prompt（文件任务另附 inputFiles）时，将指定输入交给看不到候选和答卷的独立会话推导结果。也可自己先核算，再同时提交 prompt、match 和原样 expected 或 expectedFile（文件编号）。文件任务填写 prompt 和 inputFiles、outputFiles（文件编号数组），沿用既有路径及判据。独立验题通过才执行。沿用同一目的和条件重试，只补未完成的步骤；改题可重新给完整内容。已执行结果不可覆盖。',
    parameters: {
      type: 'object',
      required: ['purpose', 'conditionIds'],
      additionalProperties: false,
      properties: {
        purpose: str,
        conditionIds: {
          ...ids,
          description: '只填 behavior（答题行为）条件的编号。文件、来源、查阅和执行记录由检查工具单独核对。',
        },
        prompt: str,
        expected: str,
        expectedFile: str,
        match: { type: 'string', enum: ['exact', 'rubric'] },
        inputFiles: { type: 'array', items: str },
        outputFiles: ids,
      },
    },
    async execute(a) {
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
      let task = space.cases.find(
        (t) =>
          t.purpose === purpose &&
          t.conditionIds.length === controls.length &&
          t.conditionIds.every((id) => conditionIds.includes(id)),
      )
      const submission = submitted(run, space, purpose, a)
      const check = submission && 'expected' in submission ? submission : undefined
      const input = submission && !('expected' in submission) ? submission : undefined
      if (task?.comparison && submission) {
        const prior = rows[task.comparison - 1].check
        if (
          prior.prompt !== submission.prompt ||
          (check &&
            (check.match !== prior.match ||
              check.expected !== prior.expected ||
              !isDeepStrictEqual(check.fileTask?.inputs, prior.fileTask?.inputs) ||
              !isDeepStrictEqual(check.fileTask?.outputs, prior.fileTask?.outputs))) ||
          (input && !isDeepStrictEqual(input.inputs, prior.fileTask?.inputs))
        )
          throw new CheckIssue('此目的下的任务已执行。修改了输入或期望时，请另写目的并重新验题。')
      }
      if (!task?.comparison) {
        const domain = inputDomain(run, rows)
        if (domain && !domain.remaining.length)
          throw new CheckIssue(
            '已列全的输入都有案例。核对已有结果，已通过且无新情形时用 no_new_case。缺测或反例照实报告。',
          )
        if (domain && (!submission || !domain.remaining.includes(submission.prompt)))
          throw new CheckIssue(
            '请用 acceptance_state 查看 inputDomain.remaining，prompt 只提交其中一个尚未核对的完整输入。',
          )
      }
      if (!task) {
        task = { id: 'T' + (space.cases.length + 1), purpose, conditionIds, draft: {} }
        space.cases.push(task)
      }
      if (!task.comparison) {
        delete task.error
        log('正在独立核对输入、预期结果及实际覆盖的条件。')
        let row: Comparison
        try {
          row = await runner.checkIndependent({
            purpose,
            prior: rows.map((c) => c.check),
            draft: task.draft,
            requirements: controls.map(conditionTitle),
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
            stage: task.draft.stage,
            task: task.id,
            input: task.draft.input,
            rejected: task.draft.rejected?.at(-1),
            needsClarification: e instanceof NeedsClarification,
          }
        }
        signal.throwIfAborted()
        task.comparison = rows.push(row)
        log('新任务已通过独立验题，开始执行。')
      }
      const row = rows[task.comparison - 1]
      if (!row) throw new Error('验收任务与执行记录不一致。')
      if (!(space.candidate ? row.candidateVerdict : row.originalVerdict)) await runner.execute(row)
      signal.throwIfAborted()
      recordResults(run, space)
      const proof = space.proofs.find((p) => p.kind === 'comparison' && p.comparison === task.comparison)!
      // A mixed case may only replay a condition that a different task has
      // already checked independently. Do not ask for a third example.
      const verified = new Set(
        proofIndex(run, space).flatMap((p) => (p.status === 'pass' ? (p.independentFor ?? []) : [])),
      )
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
        task: task.id,
        check: row.check,
        original: row.originalVerdict,
        candidate: row.candidateVerdict,
        ...(showFailure && { selectedOutput: output }),
        remainingConditions: controls
          .filter(
            (c) =>
              !c.noNewCase &&
              !verified.has(c.id) &&
              !(proof.status === 'fail' && proof.conditionIds.includes(c.id)),
          )
          .map((c) => c.id),
      }
    },
  }
}
