import type { Assessment } from '../../decision-contract.ts'
import type { compareCases } from './comparison.ts'

type ComparisonFacts = ReturnType<typeof compareCases>

// Quality is assessed independently. An unmeasured objective or unresolved
// tradeoff affects the choice, never the grade for a task or a deliverable.
export function objectives(assessment: Pick<Assessment, 'efficiency' | 'reportedFailure'>) {
  const costs = assessment.efficiency?.filter(item => item.role !== 'observation') ?? []
  const failed: string[] = []
  const missing: string[] = []
  for (const item of costs) {
    if (item.status === 'met') continue
    if (item.statistic === 'unsupported') {
      missing.push('尚不支持用户指定的效率统计口径，未用均值替代。')
      continue
    }
    const metric = item.metric === 'durationMs' ? '答题耗时' : '答题模型请求次数'
    const name = metric + (item.statistic === 'percentile' ? ' P' + item.percentile : item.statistic === 'each' ? '逐次检查' : '均值')
    if (item.status !== 'unmet') missing.push(name + '尚未核实，请检查约定范围内的' +
      (item.comparison === 'selected' ? '受测版' : '配对') + '执行记录。')
    else failed.push(name + (item.comparison === 'selected' ? '超出约定上限。'
      : item.role === 'objective' ? '未达到约定的降幅。' : '超出了允许的增量。'))
  }
  if (assessment.reportedFailure && !assessment.reportedFailure.comparable)
    missing.push('指定故障尚无可比的两版首答，已分别列出各侧结果。')
  const issues = [...failed, ...missing]
  return { issues }
}

export function benefitFacts(
  assessment: Assessment, comparison: ComparisonFacts, configured: boolean, limitations: string[],
) {
  const { gains, incomplete, repeat, singles } = comparison
  const { issues } = objectives(assessment)
  if (assessment.efficiency?.some(item => item.role !== 'observation'))
    limitations.push('效率依据约定范围的执行记录和统计口径，不能据此推断日常耗时或请求次数。')
  if (!configured) limitations.push('缺少两侧组件清单，无法判断实际变更范围或组件贡献。')
  else if (repeat) limitations.push('两侧部署内容与执行要求一致，只能观察重复作答的波动。')
  else if (assessment.contribution === 'observed')
    limitations.push('改善任务中观察到变更组件被加载、读取或成功调用，不能据此确定改善原因。')
  else if (gains.size) limitations.push('改善任务中未确认变更组件被加载、读取或成功调用，组件贡献尚未核实。')
  if (singles) limitations.push('有 ' + singles + ' 项只测了一个版本，未计入两版差异。')
  if (comparison.mismatchedStarts)
    limitations.push('有 ' + comparison.mismatchedStarts + ' 项无法确认两版任务环境的起始条件一致，保留单次结果，未计入两版差异。')
  // Registered obligations are enforced in fulfillment and objectives().
  // Report the other differences without inventing a no-regression agreement.
  if (assessment.losses || assessment.requirements?.regressed)
    limitations.push('有已测要求出现退步，请核对差异及其适用范围。')
  if (incomplete) limitations.push('有 ' + incomplete + ' 项未取得完整可比结果，不能据此推断改善或持平。')
  return { issues }
}
