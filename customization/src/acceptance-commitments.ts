import { confirmed } from './tool-operations.ts'
import type { Context } from './acceptance.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import type { Progress } from './activity.ts'
import type { AgentTool } from './planner.ts'
import { rowRevoked } from './field/observations.ts'
import { isMaterialGroupRevokedLive } from './controls.ts'
import type { DraftSource } from './task-draft.ts'
import type { FieldDispute, FieldReport } from './field/types.ts'
import { deliveryPaths } from './file-contract.ts'
import { publicService } from './service-contract.ts'
import { requirementCapabilities, requirementFields } from './acceptance/requirements/index.ts'
import { repeatEvidence } from './repeat-evidence.ts'
import { commissionProgress } from './case-obligations.ts'
import { compareEfficiency } from './decision-efficiency.ts'
import { CheckIssue } from './trials.ts'
import { addConditions, assessConditions, conditionKinds, conditionView, lookupProof, proofIndex, proofRef,
  text, acceptanceCoverage, assessmentSummary } from './acceptance-evidence.ts'

const str = { type: 'string', minLength: 1 }
const rows = (properties: Record<string, unknown>, optional: Record<string, unknown> = {}) => ({
  type: 'array',
  minItems: 1,
  items: {
    type: 'object',
    properties: { ...properties, ...optional },
    required: Object.keys(properties),
    additionalProperties: false,
  },
})
function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  execute: AgentTool['execute'],
  required = Object.keys(properties),
): AgentTool {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    execute,
  }
}
const results = rows(
  {
    id: str,
    status: {
      type: 'string',
      enum: ['passed', 'failed', 'missing', 'unverified', 'error', 'clarify', 'not_applicable'],
    },
    reason: { ...str, description: '引用实测事实，解释证据支持的结论及适用范围。' },
  },
  {
    proofIds: { type: 'array', items: str, description: '可选。省略时由系统按本项条件和所报状态关联本版本的证据。' },
    stopReason: { ...str, description: '决定不再补测时可说明理由。与通过、失败或证据不足分别判断。' },
  },
)

export const completionFields = {
  question: { ...str, description: '有疑问时留下具体问题，与已有判断一起交给用户。' },
  results: { ...results, minItems: 0 },
  stopReason: { ...str, description: '未完成正式约定仍决定停止时，说明未测项、原因和对结论的影响。' },
}

export const commitmentInstructions = `按原委托与 interpretation 核对 commissionProgress 中的指定任务、数量、复答和缺口。原文优先，解释可能漏项。efficiency 列出已有测量和适用口径。区分未测、只有观察、判据未通过和无法判断。无需重新登记用户要求或逐项填表即可提交意见。可选用 record_assessment 保存专项核查笔记或按已有条件编号留下分项判断。`

// These optional notes never create obligations or gate the signed opinion.
export function commitments(ctx: Context, space: AcceptanceSpace, log: Progress) {
  const { run } = ctx
  const save = (entries: unknown) => {
    const outcome = assessConditions(run, space, entries, 'record')
    if (outcome.saved.length || outcome.error)
      log(
        '已保存 ' +
          space.conditions.filter((c) => c.reason).length +
          '/' +
          space.conditions.length +
          ' 项验收意见。' +
          (outcome.error ? '部分意见需补充或核对证据。' : ''),
      )
    // These updates are keyed by condition ID and replace the existing opinion.
    // The saved subset is committed, even when other conditions need correction.
    return outcome.error ? confirmed(outcome, {
      // A valid proof ID may reveal a contradictory measurement for the
      // same condition. Keep the validator's reason as well as its target.
      target: 'conditions', missing: [...outcome.pending, outcome.error],
    }) : outcome
  }
  function available(sources?: DraftSource[]) {
    const live = ctx.records?.get(run.id) ?? run
    return (sources ?? [{ groupId: 'development-inputs' }]).every(source =>
      !isMaterialGroupRevokedLive(run, source.groupId, ctx.records) &&
      !isMaterialGroupRevokedLive(live, source.groupId, ctx.records))
  }
  function comparisonAvailable(index?: number) {
    if (!index) return true
    const row = run.comparisons?.[index - 1]
    return !!row && !rowRevoked(run, row, ctx.records)
  }
  function readDraft(id: unknown, revision?: unknown) {
    const draft = space.cases.find(c => c.id === id)?.draft
    const index = revision ?? draft?.rejected?.length
    const prior = typeof index === 'number' && Number.isSafeInteger(index) && index >= 1
      ? draft?.rejected?.[index - 1] : undefined
    if (!prior || !available(prior.sources)) throw new CheckIssue('没有该编号可查阅的退回题稿。')
    // Never expose the reviewer's unfinished tool arguments or host checkpoints.
    const { stage, reason, input, check, issues } = prior
    return { draftId: id, rejection: index, stage, reason, input, check, issues, scored: false }
  }
  function progress() {
    if (!available()) return {}
    const rows = (run.comparisons ?? []).filter(row => !rowRevoked(run, row, ctx.records))
    const visible = { ...run, comparisons: rows,
      attempts: run.attempts?.map(attempt => ({ ...attempt,
        comparisons: attempt.comparisons?.filter(row => !rowRevoked(run, row, ctx.records)),
      })),
      developmentCases: run.developmentCases?.filter(entry => available([entry])),
      publicObservations: run.publicObservations?.filter(row => !rowRevoked(run, row, ctx.records)),
    }
    return {
      repeats: [...repeatEvidence(run.comparisons ?? [], space.candidate ? 'candidate' : 'original',
        'validation', space.conditions).values()].flat().filter(item => comparisonAvailable(item.comparison)),
      commissionProgress: commissionProgress(visible, rows, space.candidate, ctx.records),
      efficiency: compareEfficiency(rows, new Set(rows), visible,
        { baseline: ctx.baseline ?? [], candidate: run.skills ?? [] }),
    }
  }
  const snapshot = () => ({
    ...requirementCapabilities(run, space, ctx.baseline),
    availableSources: run.evidence?.map(({ id, kind, title }) => ({ id, kind, title })),
    outputPaths: run.fileTask ? deliveryPaths(run.fileTask) : [],
    reply: run.fileTask?.reply,
    ...(run.fileTask?.service && available([{ groupId: 'development-inputs' }]) && {
      service: publicService(run.fileTask.service),
      ...(run.fileTask.service.browser && { browser: run.fileTask.service.browser }),
    }),
    comparisons: run.comparisons?.map(({ kind, source, check }, i) => ({
      index: i + 1, kind, source, prompt: check.prompt, purpose: check.purpose,
    })).filter(({ index }) => comparisonAvailable(index)),
    ...progress(),
    conditions: space.conditions.map(c => conditionView(space, c)),
    proofs: proofIndex(run, space).filter(p => comparisonAvailable(p.comparison)),
    drafts: space.cases.flatMap(({ id, draft }) => {
      const rejections = draft.rejected?.flatMap((r, i) => available(r.sources) ? [i + 1] : [])
      return rejections?.length ? [{ draftId: id, rejections }] : []
    }),
    pending: space.cases
      .filter((t) => !t.comparison && available(t.draft.sources))
      .map(({ id, purpose, conditionIds, replacementReason, draft, error }) => ({
        id,
        ...(draft.rejected?.length && { draftId: id }),
        purpose,
        conditionIds,
        replacementReason,
        stage: draft.stage,
        revision: draft.revisions?.at(-1)?.revision ?? 0,
        field: draft.revisions?.at(-1)?.issue?.path,
        missingIndependentFor: draft.revisions?.at(-1)?.missingIndependentFor,
        issue: error ?? draft.issue,
        input: draft.input,
      })),
    notes: space.notes,
  })
  const tools: AgentTool[] = [
    tool(
      'record_assessment',
      '可选的专项核查笔记。可直接用 results 记录已有条件的实测判断。新增核查可用 requirementId 引用 interpretation.requirements 中的编号，或用 requirement、passages 标注原文。无需重复登记数量、指标，无需此工具即可提交意见。',
      {
        results,
        conditions: rows(
          {
            scope: requirementFields.scope,
            description: str,
          },
          {
            ...requirementFields,
            requirementId: str,
            requirement: str,
            method: str,
            kind: { type: 'string', enum: conditionKinds },
            verification: {
              type: 'string', enum: ['scenario', 'fixed', 'stability'],
              description: '仅 behavior。默认 scenario 检查独立业务材料，fixed 核对每份适用交付中的固定约定，stability 需要同题复答。',
            },
            source: { type: 'string', enum: ['goal', 'reference'], description: '默认 goal。' },
            authorityQuote: { ...str, description: '说明 goal 中要求按该资料执行的授权依据。' },
          },
        ),
      },
      async (a) => {
        const entries = Array.isArray(a.conditions) ? a.conditions.map(entry => {
          if (!entry?.requirementId) return entry
          const source = run.interpretation?.requirements?.find(item => item.id === entry.requirementId)
          if (!available() || !source) throw new CheckIssue('请核对本委托的解释编号。')
          return { ...entry, requirement: source.quote, messageId: source.messageId,
            source: source.source, authorityQuote: source.authorityQuote, passages: source.passages }
        }) : a.conditions
        const conditions = entries === undefined ? undefined : addConditions(run, space, entries)
        if (a.results !== undefined) return save(a.results)
        if (!conditions) return snapshot()
        log('已保存专项核查笔记。')
        return { conditions: conditions.map(c => conditionView(space, c)),
          ...requirementCapabilities(run, space, ctx.baseline) }
      },
      [],
    ),
    tool('save_note', '记录供本次验收续用的依据或待办。', { note: str }, async (a) => {
      const note = text(a.note)
      if (!space.notes.includes(note)) space.notes.push(note)
      log('已保存验收工作记录。')
      return { saved: true }
    }),
  ]
  function inspect(id: unknown) {
    const saved = lookupProof(space, id)
    if (!saved || !comparisonAvailable(saved.comparison)) throw new CheckIssue('该证据编号不存在或已无法查阅。')
    const { operationId: _operation, ...proof } = saved
    return { proof: { ...proof, id: proofRef(space, saved.id) } }
  }
  function complete(args: Record<string, unknown>, report: FieldReport, disputes: FieldDispute[]) {
    if (args.stopReason !== undefined) {
      const reason = text(args.stopReason)
      if (!space.notes.includes(reason)) space.notes.push(reason)
    }
    // Only validate judgments actually submitted. A partial review or an
    // unanswered question never turns into an instruction to wait or retry.
    if (args.results !== undefined && (!Array.isArray(args.results) || args.results.length)) {
      const feedback = save(args.results)
      if (feedback.error) return feedback
    }
    if (!space.conditions.length) return
    const reviewed = { ...space, field: { ...space.field, disputes, report } }
    run.coverage = acceptanceCoverage(run, reviewed)
    space.summary = assessmentSummary(space.conditions)
  }
  return { tools, snapshot, inspect, readDraft, complete }
}
