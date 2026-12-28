import type { Comparison, Run, Skill } from '../contract.ts'
import { withActivity } from './activity.ts'
import type { GradingContext } from './evaluation/engine.ts'
import { sameCheck } from './evidence-overlap.ts'
import { privateContent } from './planner-data.ts'
import { isPublicRowAuthorized, publicEvaluationTarget, verifiedPublicObservation } from './public-execution-evidence.ts'
import type { Observe } from './public-observation.ts'
import type { Records } from './records.ts'
import { executeRepeats } from './trial-execution.ts'
import { repeatTemplate } from './repeat-plan.ts'
import { researchSecret } from './research-privacy.ts'
import { appendEvaluation, evaluationFields, evaluationInstructions } from './supplemental-evaluation.ts'
import { buildSampleProvenance } from './sample-operations.ts'
import type { AgentTool } from './session-tools.ts'
import { startEffect } from './tool-operations.ts'
import { publicResult } from './trial-files.ts'
import { trialOutcomes } from './trial-outcomes.ts'
import { gradingMaterials } from './trial-materials.ts'
import { CheckIssue } from './trials.ts'

export type AuthorMeasurements = {
  repeat(row: Comparison, side: 'candidate' | 'original', skills: Skill[]): Promise<void>
  grading(row: Comparison): GradingContext
}

// The baseline is shared. Mirror only that side of each repeat, even if a
// different candidate is selected or the roster has just been restored.
export function copyBaselineRepeats(source: Comparison, target: Comparison) {
  if (source === target) return
  for (const [i, item] of (source.repetitions ?? []).entries()) {
    const id = item.executionIds?.original
    if (!id) continue
    const repeats = target.repetitions ??= []
    while (repeats.length <= i) repeats.push(repeatTemplate(target))
    const slot = repeats[i]
    if (slot.executionIds?.original && slot.executionIds.original !== id) continue
    slot.executionIds = { ...slot.executionIds, original: id }
    slot.original = item.original
    slot.originalVerdict = item.originalVerdict
    if (item.reusedExecutions?.original)
      slot.reusedExecutions = { ...slot.reusedExecutions, original: item.reusedExecutions.original }
  }
}

export function authorTrialActions(
  run: Run, records: Records, cases: Comparison[], baseline: Skill[], apiKey: string,
  measure: AuthorMeasurements, observe: Observe,
  read: Parameters<typeof gradingMaterials>[5] = () => undefined,
): AgentTool[] {
  const text = { type: 'string', minLength: 1 }
  const unavailable = () => new CheckIssue('请指定当前有权查阅、已有完整答卷的公开试用或观察执行编号。')
  const authorized = (row: Comparison) => {
    if (!isPublicRowAuthorized(run, row, records)) throw unavailable()
  }
  const observation = (execution: string) => verifiedPublicObservation(run, records, execution)
  function check(args: Record<string, unknown>) {
    if (typeof args.execution !== 'string' || !args.execution.trim() ||
        typeof args.reason !== 'string' || !args.reason.trim() || privateContent(args, apiKey) || researchSecret(args))
      throw new CheckIssue('请提供公开执行编号 execution 和核对依据 reason，勿包含凭据。')
    return args.execution
  }
  const repeat: AgentTool = {
    name: 'repeat_probe',
    operationKey: ({ execution }) => execution,
    description: '锁版前在原执行侧用同一输入和版本重新作答。execution 为公开首答的执行编号，含纯观察。total 为累计额外次数，不含首答。重发相同次数只取回已有结果。按返回的执行编号查阅原卷。',
    parameters: { type: 'object', additionalProperties: false, required: ['execution', 'total', 'reason'],
      properties: { execution: text, total: { type: 'integer', minimum: 1 }, reason: text } },
    async execute(args) {
      const execution = check(args)
      const total = args.total
      if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1)
        throw new CheckIssue('total 须为正整数。')
      const first = observation(execution)?.diagnostic
      if (first) {
        if (first.repeatOf) throw new CheckIssue('请用首答的执行编号 ' + first.repeatOf.execution + ' 申请累计复答。')
        const side = first.candidateNo ? 'candidate' : 'original'
        const skills = first.candidateNo ? run.attempts?.[first.candidateNo - 1]?.skills : baseline
        if (!skills) throw unavailable()
        const results: string[] = []
        for (let ordinal = 1; ordinal <= total; ordinal++) {
          authorized(first)
          const rows = run.publicObservations!
          let slot = rows.find(r => r.repeatOf?.execution === execution && r.repeatOf.ordinal === ordinal)
          if (!slot) {
            startEffect()
            const sample = buildSampleProvenance({ source: first.source, scored: false })
            slot = {
              ...repeatTemplate(first), caseId: sample.id, sample,
              candidateNo: first.candidateNo, revision: first.revision, kind: 'development', source: 'agent',
              observeOnly: true, repeatOf: { execution, ordinal },
            }
            rows.push(slot)
          }
          if (slot.candidateNo !== first.candidateNo || !sameCheck(slot, first)) throw unavailable()
          if (!slot[side]) await observe(slot, skills)
          const id = slot.executionIds?.[side]
          if (!id || observation(id)?.diagnostic !== slot) throw unavailable()
          results.push(id)
        }
        return { execution, repeats: results, diagnosticOnly: true }
      }
      const matches = trialOutcomes(run, { records, executions: [execution] })
      if (matches.length !== 1) throw unavailable()
      const { example, candidate } = matches[0]
      const base = cases.find(c => c.publicCase?.example === example)
      const attempt = run.attempts?.[candidate - 1]
      // The live comparison owns the baseline receipt during an interrupted
      // run. Candidate repeats always belong to the specified version.
      const current = run.comparisons?.find(c => c.publicCase?.id === base?.publicCase?.id)
      const row = base && (candidate ? attempt && publicResult(attempt, base) : current ?? base)
      const side = candidate ? 'candidate' : 'original'
      if (!row || !base || row.executionIds?.[side] !== execution) throw unavailable()
      authorized(row)
      startEffect()
      await executeRepeats(row, side, total, 0, async slot => {
        authorized(row)
        try {
          await measure.repeat(slot, side, attempt?.skills ?? baseline)
        } finally {
          if (!candidate) {
            copyBaselineRepeats(row, base)
            for (const other of run.attempts ?? []) {
              const paired = publicResult(other, base)
              if (paired) copyBaselineRepeats(row, paired)
            }
          }
        }
      })
      const ids = row.repetitions!.slice(0, total).map(slot => {
        const id = slot.executionIds?.[side]
        if (!id) throw unavailable()
        return id
      })
      const outcomes = trialOutcomes(run, { records, executions: ids, includeRepeats: true, candidate, example })
      if (outcomes.length !== total) throw unavailable()
      return { execution, candidate, example, outcomes }
    },
  }
  const attach: AgentTool = {
    name: 'attach_criterion',
    operationKey: ({ execution }) => execution,
    description: evaluationInstructions + '指定公开首答或复答的 execution，开放收件按实际收取的路径核对。',
    parameters: { type: 'object', additionalProperties: false, required: ['execution', 'reason'], properties: evaluationFields },
    async execute(args) {
      const execution = check(args)
      const saved = publicEvaluationTarget(run, records, execution)
      if (!saved) throw unavailable()
      const { row, candidate, repeat } = saved
      const grading = measure.grading(row)
      const materials = await gradingMaterials(run, grading.signal, records, false, args, read)
      const { exact, match, scoring, presenceOnly, serviceChecks } = args
      const result = await withActivity({ work: 'grading' }, () => appendEvaluation({
        run, row, reason: String(args.reason), execution, candidate, ordinal: repeat, records, baseline,
        ...materials, exact, match, scoring, presenceOnly, serviceChecks, grading,
        environmentRoot: records.environmentRoot,
        verify() {
          if (publicEvaluationTarget(run, records, execution)?.row !== row) throw unavailable()
        },
      }))
      return result.assessments[0]
    },
  }
  return [repeat, attach]
}
