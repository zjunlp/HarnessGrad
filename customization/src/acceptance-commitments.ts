import type { Context } from './acceptance.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import type { Progress } from './activity.ts'
import type { AgentTool } from './planner.ts'
import { commitmentFacts } from './field/commitment-facts.ts'
import type { FieldReport } from './field/types.ts'
import { deliveryPaths } from './file-contract.ts'
import { publicService } from './service-contract.ts'
import { visibleText } from './knowledge-filter.ts'
import { requirementCapabilities, requirementFields } from './acceptance/requirements/index.ts'
import { improvementIdsSchema, selectionBasis } from './acceptance/requirements/objectives.ts'
import { efficiencySchema } from './decision-efficiency.ts'
import { registerRisks, risksSchema, riskState } from './acceptance-risks.ts'
import { CheckIssue } from './trials.ts'
import { additionSchema, adjustmentSchema, initialGroup, planSchema } from './case-plan.ts'
import { privateProgress, registerPlan } from './private-plan.ts'
import { addConditions, assessConditions, conditionKinds, conditionView, lookupProof, proofIndex, proofRef,
  selectedPlanGaps, text, acceptanceCoverage, assessmentSummary } from './acceptance-evidence.ts'

const str = { type: 'string', minLength: 1 }
const basisSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['purpose'],
  properties: {
    purpose: {
      type: 'string', enum: ['final'],
      description: '交付版独立复核意见，固定为 final。',
    },
    improvementIds: improvementIdsSchema,
    efficiency: efficiencySchema,
  },
}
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
    proofIds: { type: 'array', items: str, description: '可选。省略则关联已看到且直接支持该意见的本版本证据。' },
    stopReason: { ...str, description: '决定不再补测时可说明理由。与通过、失败或证据不足分别判断。' },
  },
)

export const completionFields = {
  question: { ...str, description: '仅当核对事项为 clarify 时填写，需要用户说明的规则，不得包含私有材料。' },
  results: { ...results, minItems: 0 },
  stopReason: { ...str, description: '未完成正式约定仍决定停止时，说明未测项、原因和对结论的影响。' },
}

export const commitmentInstructions = `用户明确要求核验的行为、交付、来源、执行或查阅事项，可用 add_conditions 按出处登记。不可将偏好、背景或许可变成硬要求。若有明确约定的样本数、场景、复答、必测对照或正式效率目标，可用 plan_cases 登记 plan、obligations、basis 和必要风险；没有明确约定时直接试验，无需先登记计划或配额。
用 run_probe、compare_probe、repeat_probe 和 attach_criterion 执行或补测试验，用 record_assessment 分项保存或在提交时用 results 补充和修订。核对未测项和反例，缺证明确标 missing 或 unverified。存在缺口时在 limitations 或 stopReason 如实说明，不把未完成当作通过。逐项核对记录不代替按用途提交的 findings。`

// Conditions and measurements belong to the same independent reviewer as the
// recommendations. They can constrain the scope, never issue a second verdict.
export function commitments(ctx: Context, space: AcceptanceSpace, log: Progress, seen: () => number) {
  const { run } = ctx
  const planCases = (args: Record<string, unknown>) => {
    const initial = !space.casePlan
    const input = args.basis as Record<string, unknown> | undefined
    const purpose = 'final' as const
    const commitments = selectionBasis(run.goal, space, input)
    const { objectives, tradeoffs, improvementIds, efficiency } = commitments
    if (!initial && input && (!space.basis || purpose !== space.basis.purpose ||
      JSON.stringify(improvementIds) !== JSON.stringify(space.basis.improvementIds) ||
      JSON.stringify(objectives) !== JSON.stringify(space.basis.objectives) ||
      JSON.stringify(tradeoffs) !== JSON.stringify(space.basis.tradeoffs) ||
      JSON.stringify(efficiency) !== JSON.stringify(space.basis.efficiency)))
      throw new CheckIssue('验收用途与采纳依据已经锁定。')
    const risks = registerRisks(space, args.risks, args.plan)
    const requireEfficiencyPair = !!space.candidate && !!efficiency?.some(t => t.statistic !== 'unsupported')
    registerPlan(space, args, 0, run, requireEfficiencyPair)
    if (initial) space.risks = risks
    if (initial) space.basis = {
      purpose, ...commitments, conditions: space.conditions.map((c) => c.id), at: Date.now(),
    }
    log(args.adjustment ? '已记录验收计划调整及影响。' : args.addition ? '已记录独立验收补测及依据。' : '已保存独立验收计划和初始约定。')
  }
  const save = (entries: unknown, mode: 'record' | 'complete') => {
    const outcome = assessConditions(run, space, entries, mode, seen())
    if (outcome.saved.length || outcome.error)
      log(
        '已保存 ' +
          space.conditions.filter((c) => c.reason).length +
          '/' +
          space.conditions.length +
          ' 项验收意见。' +
          (outcome.error ? '部分意见需补充或核对证据。' : ''),
      )
    return { ...outcome, ...privateProgress(run, space) }
  }
  const snapshot = () => ({
    ...requirementCapabilities(run, space, ctx.baseline),
    availableSources: run.evidence?.map(({ id, kind, title }) => ({ id, kind, title })),
    outputPaths: run.fileTask ? deliveryPaths(run.fileTask) : [],
    reply: run.fileTask?.reply,
    ...(run.fileTask?.service && {
      service: publicService(run.fileTask.service),
      ...(run.fileTask.service.browser && { browser: run.fileTask.service.browser }),
    }),
    comparisons: run.comparisons?.map(({ kind, source, check, reassessment }, i) => ({
      index: i + 1, kind, source, prompt: check.prompt, purpose: check.purpose,
      ...(reassessment && { ruling: reassessment.outcome, affected: reassessment.affected }),
    })),
    basis: space.basis, plan: space.casePlan,
    ...(space.risks?.length && { risks: riskState(run.comparisons ?? [], space.candidate ? 'candidate' : 'original', space) }),
    ...privateProgress(run, space),
    conditions: space.conditions.map(c => conditionView(space, c)),
    pendingOpinions: space.conditions.filter(c => !c.reason).map(c => c.id),
    proofs: proofIndex(run, space),
    pending: space.cases
      .filter((t) => !t.comparison)
      .map(({ id, purpose, conditionIds, planId, planSample, replacementReason, draft, error }) => ({
        id,
        purpose,
        conditionIds,
        planId,
        sample: planSample,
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
      'add_conditions',
      '按出处登记要求。用 requirement 描述或引用要求（可选附 passages）。scope 标明要求、偏好、背景、许可或诊断。硬要求填写 kind 与 method。引用资料条款时标明目标中的授权依据。',
      {
        conditions: rows(
          {
            scope: requirementFields.scope,
            description: str,
          },
          {
            ...requirementFields,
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
        const conditions = addConditions(run, space, a.conditions)
        const diagnostics = Array.isArray(a.conditions) ? a.conditions.length - conditions.length : 0
        log(diagnostics ? '已单独记录非强制事项。' : '已记录验收条件和核对方式。')
        return {
          conditions: conditions.map((c) => conditionView(space, c)),
          ...privateProgress(run, space),
          ...requirementCapabilities(run, space, ctx.baseline),
          ...(diagnostics && { diagnostics }),
        }
      },
    ),
    tool(
      'plan_cases',
      '按需登记正式验收计划。后续可用 addition 补测或 adjustment 调整工作计划。允许的独立输入已穷尽时可只填 stopReason。',
      { plan: planSchema(true), addition: additionSchema(true), adjustment: adjustmentSchema(true), stopReason: str, basis: basisSchema, risks: risksSchema },
      async (a) => {
        planCases(a)
        return snapshot()
      },
      [],
    ),
    tool('save_note', '记录供本次验收续用的依据或待办。', { note: str }, async (a) => {
      const note = text(a.note)
      if (!space.notes.includes(note)) space.notes.push(note)
      log('已保存验收工作记录。')
      return { saved: true }
    }),
    tool('record_assessment', '分项保存对已登记要求的核对意见，省略 proofIds 关联已读依据。', { results },
      async a => save(a.results, 'record')),
  ]
  function inspect(id: unknown) {
    const saved = lookupProof(space, id)
    if (!saved) throw new CheckIssue('该证据编号不存在。')
    const { operationId: _operation, ...proof } = saved
    return { proof: { ...proof, id: proofRef(space, saved.id) } }
  }
  function checkPromotion(report: FieldReport, incomplete = false) {
    const promotes = report.findings.some(f => f.action && f.action !== 'avoid' && f.action !== 'defer')
    if (!promotes) return
    const { issues } = commitmentFacts(run, report, ctx.baseline)
    if (incomplete || issues.length) {
      for (const issue of issues) {
        if (!report.limitations.includes(issue)) report.limitations.push(issue)
      }
      const gapNote = '部分已登记要求或正式对照尚未核实，请结合缺口审慎评估复用或换版建议。'
      if (!report.limitations.includes(gapNote)) report.limitations.push(gapNote)
    }
  }
  function complete(args: Record<string, unknown>, report: FieldReport) {
    if (!space.conditions.length) {
      checkPromotion(report)
      if (args.results !== undefined) throw new CheckIssue('请先用 add_conditions 登记核对事项。')
      return
    }
    const stopReason = args.stopReason === undefined ? space.casePlan?.stopReason : text(args.stopReason)
    const feedback = save(args.results ?? [], 'complete')
    if (feedback.error) return feedback
    if (space.conditions.some(c => c.status === 'clarify')) {
      const question = typeof args.question === 'string' && args.question.trim()
      if (!question) return { ...feedback, error: '请补充需要用户澄清的问题（question）。' }
      space.question = visibleText([run])(question) ?? '请确认本次验收所需的规则、例外和优先级。'
      space.status = 'waiting'
      log('需要用户确认验收规则。')
      return { saved: true, waiting: true }
    }
    // Never bounce submit_assessment via recoveryAdvice and never mutate verified
    // conditions back to 'unverified'; record genuine unmet user commitments in
    // limitations and optional plan shortfalls transparently in notes (Plan §5.1–§5.2).
    const basis = space.basis
    const unfinishedPair = feedback.progress?.items?.some(item => {
      const group = space.casePlan?.items.find(g => g.id === item.id)
      return item.remaining && group?.method === 'paired' &&
        ((basis?.efficiency?.length && initialGroup(group)) ||
          group.conditionIds?.some(id => basis?.improvementIds?.includes(id)))
    })
    const gaps = selectedPlanGaps(run, space)
    const unmetCommittedIds = space.conditions
      .filter(c => feedback.unstableConditions?.includes(c.id) || gaps?.committedConditions.has(c.id))
      .map(c => c.id)
    const incomplete = Boolean(
      feedback.committedRemaining || feedback.committedRepeatsRemaining || unfinishedPair || unmetCommittedIds.length,
    )
    if (incomplete) {
      const details: string[] = []
      if (feedback.committedRemaining) details.push(`尚缺 ${feedback.committedRemaining} 个约定样本`)
      if (feedback.committedRepeatsRemaining) details.push(`尚缺 ${feedback.committedRepeatsRemaining} 次约定复答`)
      if (unmetCommittedIds.length) details.push(`涉及条件 ${unmetCommittedIds.join('、')} 的约定实测或稳定性依据尚未完备`)
      const gapNote = stopReason
        ? '约定的核对项未全部完成：' + stopReason + (details.length ? '（' + details.join('；') + '）' : '')
        : details.length
          ? '部分用户约定的核对项尚未全部完成（' + details.join('；') + '），结论仅覆盖已核实的范围。'
          : '部分已承诺的样本、复答或配对对照尚未全部完成，结论仅覆盖已核实的范围。'
      if (!report.limitations.includes(gapNote)) report.limitations.push(gapNote)
    }
    for (const advisoryNote of gaps?.advisoryGaps ?? []) {
      if (!space.notes.includes(advisoryNote)) space.notes.push(advisoryNote)
    }
    checkPromotion(report, incomplete)
    if (stopReason && space.casePlan) space.casePlan.stopReason = stopReason
    if (stopReason && !space.notes.includes(stopReason)) space.notes.push(stopReason)
    run.coverage = acceptanceCoverage(run, space)
    space.summary = assessmentSummary(space.conditions)
  }
  return { tools, snapshot, inspect, complete, checkPromotion }
}
