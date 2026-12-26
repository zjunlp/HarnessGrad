import { isDeepStrictEqual } from 'node:util'
import type { Comparison } from '../contract.ts'
import { conditionTitle, type AcceptanceRisk, type AcceptanceSpace } from './acceptance-contract.ts'
import { riskCriterion } from './evidence-overlap.ts'
import { CheckIssue } from './trials.ts'

export { riskState, riskPreflight } from './evidence-overlap.ts'

const text = { type: 'string', minLength: 1 }
export const risksSchema = {
  type: 'array',
  description: '与首次计划一起登记可能通过普通测试的错误行为。服务按顺序分配 H1、H2 等编号。required 表示重点核实，未完成的风险检查本身不能证明业务失败。',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['conditionId', 'purpose', 'scope'],
    properties: {
      conditionId: { ...text, description: '已登记的行为条件编号。' },
      hypothesis: { ...text, description: '一个能独立出现的错误行为。存在多个独立错误时改用 hypotheses 分开登记。' },
      hypotheses: {
        type: 'array', items: text, minItems: 1, uniqueItems: true,
        description: '同一条件下需分别排除的错误行为，每个分配独立编号。与 hypothesis 二选一。不要把多个错误用“或”写进同一句。',
      },
      targetFiles: {
        type: 'array', items: text, minItems: 1, uniqueItems: true,
        description: '列出允许影响的交付路径，不加 @file:。指定 @delivery 时，只从此范围删除本次核对的文件。',
      },
      change: {
        type: 'string', enum: ['missing', 'empty', 'content'],
        description: '区分漏交文件 missing、交付零字节文件 empty 和修改文件内容 content。漏交由 @delivery 检查。',
      },
      planIds: {
        type: 'array', items: text, minItems: 1, uniqueItems: true,
        description: '仅当每组都必须分别验证这个错误时指定 V1、V2 等组号。省略时在任一适用的新输入上验证一次即可。',
      },
      purpose: { type: 'string', enum: ['required', 'exploratory'] },
      scope: { type: 'string', enum: ['isolated', 'joint'], description: '要求单项归因用 isolated，整体验错足够时用 joint。' },
      criterion: { ...text, description: '若已明确目标判项，填写判项 ID 或 @file:交付路径、@delivery。' },
    },
  },
}

// Validate without mutating the workspace so a rejected plan locks nothing.
export function registerRisks(space: AcceptanceSpace, raw: unknown, plan?: unknown): AcceptanceRisk[] {
  if (raw === undefined) return space.risks ?? []
  if (!Array.isArray(raw)) throw new CheckIssue('请按列表登记待核验的风险。')
  const risks: AcceptanceRisk[] = []
  const items = space.casePlan?.items ?? (plan as { items?: { conditionIds?: unknown }[] })?.items
  const list = (value: unknown, field: string): string[] => {
    if (!Array.isArray(value) || !value.length || value.some(v => typeof v !== 'string' || !v.trim()) ||
        new Set(value.map(v => v.trim())).size !== value.length)
      throw new CheckIssue(field + ' 应为非空、不重复的字符串列表。')
    return value.map(v => v.trim())
  }
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some((key) => !Object.hasOwn(risksSchema.items.properties, key)))
      throw new CheckIssue('风险编号和验证状态由服务生成。')
    const { conditionId, hypothesis, hypotheses, purpose, scope, criterion, change } = item
    if (!space.conditions.some((c) => c.id === conditionId && c.kind === 'behavior') ||
        (hypothesis === undefined) === (hypotheses === undefined) ||
        (purpose !== 'required' && purpose !== 'exploratory') ||
        (scope !== 'isolated' && scope !== 'joint') ||
        (change !== undefined && !['missing', 'empty', 'content'].includes(change)) ||
        (criterion !== undefined && (typeof criterion !== 'string' || !criterion.trim())))
      throw new CheckIssue('请提供已登记的行为条件、错误假设、风险用途和验证范围。')
    const planIds = item.planIds === undefined ? undefined : list(item.planIds, 'planIds')
    const targetFiles = item.targetFiles === undefined ? undefined : list(item.targetFiles, 'targetFiles')
    for (const id of planIds ?? []) {
      const group = Array.isArray(items) && /^V[1-9]\d*$/.test(id) && items[Number(id.slice(1)) - 1]
      if (!group || !Array.isArray(group.conditionIds) || !group.conditionIds.includes(conditionId))
        throw new CheckIssue('风险的 planIds 必须引用本次计划中覆盖该条件的组。')
    }
    if (targetFiles && (targetFiles.some(p => p.startsWith('@file:')) ||
        (criterion?.trim().startsWith('@file:') && !targetFiles.includes(criterion.trim().slice(6)))))
      throw new CheckIssue('targetFiles 只列实际交付路径，并须与登记判项一致。')
    if (change && criterion && (change === 'missing') !== (criterion.trim() === '@delivery'))
      throw new CheckIssue('漏交文件应使用 @delivery，检查文件内容时请选择相应内容判项。')
    for (const entry of list(hypotheses ?? [hypothesis], 'hypotheses')) risks.push({
      id: 'H' + (risks.length + 1), conditionId, hypothesis: entry, purpose, scope,
      ...(!space.risks || space.risks[risks.length]?.coverage === 'witness' ? { coverage: 'witness' as const } : {}),
      ...(planIds && { planIds }), ...(targetFiles && { targetFiles }),
      ...(change && { change }),
      ...(criterion && { criterion: criterion.trim() }),
    })
  }
  if ((space.risks || space.casePlan) && !isDeepStrictEqual(space.risks ?? [], risks))
    throw new CheckIssue('首次验收计划已锁定，不能更改必要风险或验证范围。')
  return risks
}

export function validateRiskControl(space: AcceptanceSpace, row: Comparison, riskId: string, criterion: string) {
  const risk = space.risks?.find((r) => r.id === riskId)
  const condition = space.conditions.find((c) => c.id === risk?.conditionId && c.kind === 'behavior')
  if (!risk || !condition || !riskCriterion(row, risk, conditionTitle(condition), criterion))
    throw new CheckIssue('补测须引用本题已确认覆盖的风险编号和对应有效判项。')
}
