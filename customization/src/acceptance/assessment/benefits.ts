import { conditionTitle } from '../../acceptance-contract.ts'
import type { Assessment } from '../../decision-contract.ts'
import { independentRequirements } from '../../evidence-overlap.ts'
import type { taskScope } from './fulfillment.ts'
import type { compareCases } from './comparison.ts'

type Scope = ReturnType<typeof taskScope>
type ComparisonFacts = ReturnType<typeof compareCases>

// Quality is assessed independently. An unmeasured objective or unresolved
// tradeoff affects the choice, never the grade for a task or a deliverable.
export function objectives(scope: Scope, assessment: Assessment, comparison?: ComparisonFacts) {
  const { space } = scope
  const basis = space?.basis
  const targets = basis?.efficiency ?? []
  const costs = assessment.efficiency?.filter(item => item.role !== 'observation') ?? []
  const failed: string[] = []
  const missing: string[] = []
  for (const item of costs) {
    if (item.status === 'met') continue
    const name = item.metric === 'durationMs' ? '平均答题耗时' : '平均答题模型请求次数'
    if (item.status !== 'unmet') missing.push(name + '的对照尚未核实，请检查初始计划的配对执行记录。')
    else failed.push(name + (item.role === 'objective' ? '未达到约定的降幅。' : '超出了允许的增量。'))
  }
  if (targets.length !== costs.length)
    missing.push('尚无完整的两版对照，无法核实已锁定的效率目标或取舍。')

  // An improvement on another condition, or a single passing answer, does
  // not establish a requested gain. Never infer tradeoff limits from prose.
  const improved = (title: string) => comparison?.byRequirement.get(title)?.fixed.some(id => {
    const row = scope.cases[id - 1]
    return comparison.gains.has(row) && (row.kind === 'development' ||
      (scope.fresh.has(row) && independentRequirements(row, space?.conditions, 'candidate')?.includes(title)))
  })
  // A quoted sentence can cover several conditions. Each explicitly
  // bound change needs its own evidence. Older unbound records must
  // support every matching condition before the quote can be credited.
  const changed = (id: string) => {
    const c = space?.conditions.find(c => c.id === id && c.kind === 'behavior')
    return c?.status === 'passed' && improved(conditionTitle(c))
  }
  const openObjective = basis?.improvementIds?.some(id => !changed(id)) || basis?.objectives.some(quote => {
    if (targets.some(t => t.role === 'objective' && t.quote === quote)) return false
    const ids = space?.conditions.filter(c => c.requirement === quote && (basis.improvementIds
      ? basis.improvementIds.includes(c.id)
      : c.source !== 'reference')).map(c => c.id)
    return !ids?.length || !ids.every(changed)
  })
  const openTradeoff = basis?.tradeoffs.some(quote =>
    !targets.some(t => t.role === 'tradeoff' && t.quote === quote))
  if (openObjective) missing.push('尚未核实已登记的改善目标。')
  if (openTradeoff) missing.push('尚未核实用户允许的取舍。')
  const issues = [...failed, ...missing]
  return {
    issues,
    efficient: !issues.length && costs.some(item => item.role === 'objective'),
    vetoKeep: !!issues.length || !!basis?.objectives.length,
  }
}

export function benefitFacts(
  scope: Scope, assessment: Assessment, comparison: ComparisonFacts, configured: boolean, limitations: string[],
) {
  const { policy } = scope
  const { gains, independent, incomplete, repeat, singles, repaired, preserved } = comparison
  const { issues, efficient, vetoKeep } = objectives(scope, assessment, comparison)
  if (assessment.efficiency?.some(item => item.role !== 'observation'))
    limitations.push('效率只比较初始验收计划中配对任务的首答均值，不能据此推断日常耗时或请求次数。')
  if (!configured) limitations.push('缺少两侧组件清单，无法判断实际变更范围或组件贡献。')
  else if (repeat) limitations.push('两侧部署内容与执行要求一致，只能观察重复作答的波动。')
  else if (assessment.contribution === 'observed')
    limitations.push('改善任务中观察到变更组件被加载、读取或成功调用，不能据此确定改善原因。')
  else if (gains.size) limitations.push('改善任务中未确认变更组件被加载、读取或成功调用，组件贡献尚未核实。')
  if (singles) limitations.push('有 ' + singles + ' 项只测选定版本，未计入两版差异。')
  if (comparison.mismatchedStarts)
    limitations.push('有 ' + comparison.mismatchedStarts + ' 项无法确认两版任务环境的起始条件一致，保留单次结果，未计入两版差异。')
  if (assessment.losses || assessment.requirements?.regressed) issues.push('有已测要求出现退步，请核对差异。')
  if (repeat) issues.push('两侧使用相同的运行内容，无法确认更换版本的收益。')
  if (incomplete && policy !== 'specified') issues.push('对照证据不完整，请核对两侧的评分范围与结果。')
  let benefit: string | undefined
  if (policy === 'specified') benefit = '已满足本次指定要求，可按这些要求试用。'
  if (policy === 'repair') {
    if (!repaired) issues.push('首个已知错误尚未复现并修复。')
    else if (!preserved) issues.push('已知错误已修复。请另提供起始版本已通过的不同案例，核对有无退步。')
    else benefit = '已修复首个已知错误，所测对照未见退步，建议试用。'
  }
  if (scope.independent) {
    if (efficient)
      benefit = '独立核对已达标，配对首答达到用户预先约定的效率目标，可在已测范围内试用。'
    else if (independent.size) benefit = '在独立任务中观察到改善，建议试用此版本。'
    else if (configured && [...gains].some(row => row.kind === 'development'))
      benefit = '公开试用中观察到改善，独立核对已达标，尚未确认独立任务上的额外收益。可在已测范围内试用。'
    else if (gains.size) issues.push('未在独立条件上观察到改善。')
    else if (!incomplete && assessment.comparison === 'inconclusive') issues.push('缺少起始版本的可比结果。')
  }
  return { issues, benefit, vetoKeep }
}
