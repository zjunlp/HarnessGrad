import type { Assessment } from '../../decision-contract.ts'
import type { taskScope } from './fulfillment.ts'
import type { compareCases } from './comparison.ts'

type Scope = ReturnType<typeof taskScope>
type ComparisonFacts = ReturnType<typeof compareCases>

// Quality is assessed independently. An unmeasured objective or unresolved
// tradeoff affects the choice, never the grade for a task or a deliverable.
export function objectives(scope: Pick<Scope, 'space'>, assessment: Pick<Assessment, 'efficiency' | 'improvementTargets'>,
  comparison?: Pick<ComparisonFacts, 'improvedConditions'>) {
  const { space } = scope
  const basis = space?.basis
  const targets = basis?.efficiency ?? []
  const costs = assessment.efficiency?.filter(item => item.role !== 'observation') ?? []
  const failed: string[] = []
  const missing: string[] = []
  for (const item of costs) {
    if (item.status === 'met') continue
    if (targets.find(t => t.metric === item.metric)?.statistic === 'unsupported') {
      missing.push('尚不支持用户指定的效率统计口径，未用均值替代。')
      continue
    }
    const name = item.metric === 'durationMs' ? '平均答题耗时' : '平均答题模型请求次数'
    if (item.status !== 'unmet') missing.push(name + '的对照尚未核实，请检查初始计划的配对执行记录。')
    else failed.push(name + (item.role === 'objective' ? '未达到约定的降幅。' : '超出了允许的增量。'))
  }
  if (targets.length !== costs.length)
    missing.push('尚无完整的两版对照，无法核实已锁定的效率目标或取舍。')

  // A quoted sentence can cover several conditions. Each explicitly
  // bound change needs its own evidence. Older unbound records must
  // support every matching condition before the quote can be credited.
  const changed = (id: string) => {
    const c = space?.conditions.find(c => c.id === id && c.kind === 'behavior')
    return c?.status === 'passed' && comparison?.improvedConditions.has(c.id)
  }
  if (basis?.improvementIds?.length)
    assessment.improvementTargets = Object.fromEntries(basis.improvementIds.map(id =>
      [id, changed(id) ? 'verified' : 'unverified'] as const))
  const openObjective = Object.values(assessment.improvementTargets ?? {}).includes('unverified') || basis?.objectives.some(quote => {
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
    vetoKeep: !!basis?.objectives.length || !!basis?.improvementIds?.length,
  }
}

export function benefitFacts(
  scope: Scope, assessment: Assessment, comparison: ComparisonFacts, configured: boolean, limitations: string[],
) {
  const { policy } = scope
  const { gains, independent, incomplete, repeat, singles } = comparison
  const { issues, efficient, vetoKeep } = objectives(scope, assessment, comparison)
  if (assessment.efficiency?.some(item => item.role !== 'observation'))
    limitations.push('效率依据初始验收计划的配对首答和预先登记的统计口径，不能据此推断日常耗时或请求次数。')
  if (!configured) limitations.push('缺少两侧组件清单，无法判断实际变更范围或组件贡献。')
  else if (repeat) limitations.push('两侧部署内容与执行要求一致，只能观察重复作答的波动。')
  else if (assessment.contribution === 'observed')
    limitations.push('改善任务中观察到变更组件被加载、读取或成功调用，不能据此确定改善原因。')
  else if (gains.size) limitations.push('改善任务中未确认变更组件被加载、读取或成功调用，组件贡献尚未核实。')
  if (singles) limitations.push('有 ' + singles + ' 项只测选定版本，未计入两版差异。')
  if (comparison.mismatchedStarts)
    limitations.push('有 ' + comparison.mismatchedStarts + ' 项无法确认两版任务环境的起始条件一致，保留单次结果，未计入两版差异。')
  // Registered obligations are enforced in fulfillment and objectives().
  // Report the other differences without inventing a no-regression agreement.
  if (assessment.losses || assessment.requirements?.regressed)
    limitations.push('有已测要求出现退步，请核对差异及其适用范围。')
  if (incomplete) limitations.push('有 ' + incomplete + ' 项未取得完整可比结果，不能据此推断改善或持平。')
  let benefit: string | undefined
  if (policy === 'specified') benefit = '已满足本次指定要求。'
  if (assessment.repair) {
    if (assessment.repair.status !== 'verified') issues.push('尚无可比证据证明指定故障在原版失败、受测版通过。')
    else {
      const count = assessment.repair.preservedCases
      benefit = '已核实指定故障得到修复。'
      limitations.push(count ? '另有 ' + count + ' 个不同输入两版均通过，只能确认这些案例保留原有效果。'
        : '其他能力是否保留尚未核实。')
    }
  }
  if (scope.independent) {
    if (efficient)
      benefit = '独立核对已达标，配对首答达到用户预先约定的效率目标。'
    else if (independent.size) benefit = '独立核对已达标，在独立任务中观察到改善。'
    else if (assessment.publicGains)
      benefit = '公开试用中观察到改善，独立核对已达标，尚未确认独立任务上的额外收益。'
    else if (assessment.comparison === 'inconclusive') benefit = '独立核对已达标，没有充分的配对证据证明受测版优于起始版。'
    else benefit = '独立核对已达标，尚未确认独立任务上的额外收益。'
  }
  return { issues, benefit, vetoKeep }
}
