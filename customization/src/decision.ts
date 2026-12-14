import type { Comparison, Run, Skill } from '../contract.ts'

export function components(run?: Run): Skill[] {
  return run?.skills ?? (run?.skill ? [run.skill] : [])
}

export function resultSummary(comparisons: Comparison[]) {
  const passed = comparisons.filter((c) => c.candidateVerdict?.status === 'pass').length
  const gained = comparisons.filter(
    (c) => c.originalVerdict?.status === 'fail' && c.candidateVerdict?.status === 'pass',
  )
  const lost = comparisons.filter(
    (c) => c.originalVerdict?.status === 'pass' && c.candidateVerdict?.status === 'fail',
  )
  const uncertain = comparisons.some(
    (c) =>
      !c.originalVerdict ||
      !c.candidateVerdict ||
      c.originalVerdict.status === 'uncertain' ||
      c.candidateVerdict.status === 'uncertain',
  )
  const checked = comparisons.length
  const hasNew = comparisons.some(
    (c) => c.kind === 'validation' && c.source !== 'history' && c.review?.status !== 'overlap',
  )
  const ablation = comparisons.some((c) => c.kind === 'ablation')
  const read = comparisons.some((c) => c.candidate?.skillRead)
  const readOnGain = gained.some((c) => c.candidate?.skillRead)
  const limitations: string[] = []
  if (!hasNew) limitations.push('本次只复查已有任务，未用新任务验证。')
  if (!read) limitations.push('未确认作答时读取了完整 Skill，不能把差异归因于插件。')
  if (read && gained.length && !readOnGain)
    limitations.push('发生改善的任务未确认读取插件，请复测后再判断原因。')
  if (uncertain) limitations.push('有回答尚无法判断，不能据此确认改善。')
  if (lost.length) limitations.push('有原来通过的任务在本版未通过，建议保留原来的版本。')
  if (ablation) limitations.push('移除对照只反映本次任务，不能证明该组件在其他任务中无用。')
  if (comparisons.some((c) => c.source === 'agent'))
    limitations.push('部分任务或判据由模型拟定，请核对它们是否符合你的实际要求。')
  const disputed = comparisons.some(
    (c) => c.review && c.review.status !== 'accept' && c.review.status !== 'overlap',
  )
  if (disputed) limitations.push('用户指定的试用案例存在验题疑问，需核对后再决定。')
  const recommend = !disputed && hasNew && readOnGain && passed === checked && !uncertain
  const summary = ablation ? '移除组件后' : '定制版'
  const conclusion =
    summary +
    '通过 ' +
    passed +
    ' / ' +
    checked +
    ' 项。' +
    (disputed
      ? '试用案例仍有疑问，请核对验题意见。'
      : lost.length
        ? '有 ' + lost.length + ' 项出现退步，建议保留原方案。'
        : recommend
          ? '修复了 ' + gained.length + ' 项，独立任务也通过，建议试用此版本。'
          : uncertain
            ? '证据不足，请检查未能判断的回答。'
            : passed < checked
              ? '仍有未满足的要求，请核对差异后再决定。'
              : ablation
                ? '请对照移除前后的回答，再决定是否精简。'
                : !gained.length
                  ? '未观察到从不通过变为通过的项目，暂不能确认提升。'
                  : '请结合更多任务确认改善。')
  return {
    checked,
    passed,
    limitations,
    decision: recommend ? ('recommend' as const) : ('review' as const),
    conclusion,
  }
}
