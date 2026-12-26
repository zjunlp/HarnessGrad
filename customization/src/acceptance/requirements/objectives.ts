import type { AcceptanceSpace } from '../../acceptance-contract.ts'
import { readEfficiency } from '../../decision-efficiency.ts'
import { CheckIssue } from '../../trials.ts'

export const improvementIdsSchema = {
  type: 'array', items: { type: 'string' }, uniqueItems: true,
  description: '仅列出用户明确要求相对起始版从不通过变为通过的行为条件 ID。每项须在独立新输入上做 paired 对照，公开示例不计入。达标要求、绝对性能、偏好、许可都不填。',
}

// Build the comparison commitments from their measurements. A quoted
// permission or an ordinary success criterion has no comparison semantics.
export function selectionBasis(goal: string, space: AcceptanceSpace, input?: Record<string, unknown>) {
  if (input?.objectives !== undefined || input?.tradeoffs !== undefined)
    throw new CheckIssue('不接收自由文本的改善目标或取舍。相对改善用 improvementIds 指定条件，效率约定用 efficiency。偏好或许可只登记在 add_conditions。')
  const ids = input?.improvementIds ?? []
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length)
    throw new CheckIssue('improvementIds 需要不重复的行为条件编号。')
  const improvements = ids.map(id => {
    const condition = space.conditions.find(c => c.id === id && c.kind === 'behavior')
    if (!condition) throw new CheckIssue('仅可绑定已经登记的行为条件，请先检查 add_conditions 返回的编号。')
    return condition
  })
  const raw = input?.efficiency
  if (raw !== undefined && !Array.isArray(raw)) throw new CheckIssue('请用数组列出效率目标。')
  const quotes = (role: string): string[] =>
    (raw ?? []).filter(item => item?.role === role).map(item => item.quote)
  const objectives = [...new Set([...improvements.map(c => c.requirement), ...quotes('objective')])]
  const tradeoffs = [...new Set(quotes('tradeoff'))]
  const efficiency = readEfficiency(goal, { objectives, tradeoffs }, raw)
  return {
    objectives, tradeoffs,
    ...(improvements.length && { improvementIds: improvements.map(c => c.id) }),
    ...(efficiency && { efficiency }),
  }
}
