import type { RequirementLink } from '../contract.ts'
import type { Interpretation } from './commission-requirements.ts'

type Translate = (en: string, zh: string) => string
type Line = RequirementLink & { id?: string; source: 'goal' | 'reference'; quote: string; comparison: string }

// Present the interpretation as it was recorded, separately from results
// measured later or after a correction.
export function interpretationLines(item: Interpretation, t: Translate = (_, zh) => zh): Line[] {
  const scope = {
    all: t('All trials', '全部试验'), development: t('Development', '研发试验'), review: t('New review trials', '复核新测'),
    specified: t('Specified tasks', '指定任务'), cases: t('Task IDs', '任务编号'), unknown: t('Scope unclear', '范围未定'),
  }
  const sides = {
    both: t('Both versions', '两版分别核对'), selected: t('Selected version', '选定版'),
    original: t('Baseline', '起始版'), candidate: t('Candidate', '候选版'),
  }
  const readings = [...(item.measurements ?? []), ...(item.efficiency ?? [])]
  const lines: Line[] = [...(item.requirements ?? [])]
  for (const value of readings) {
    const parts = [
      scope[value.scope], value.caseIds?.join(', '), value.fresh && t('New trials only', '仅限新测'),
      value.count === undefined
        ? value.unit === 'files' ? t('By file', '按输入文件') : t('By distinct input', '按不同输入')
        : value.count + ' ' + (value.unit === 'files' ? t('input files', '份输入文件') : t('distinct inputs', '个不同输入')),
      value.side && sides[value.side],
    ]
    if ('repeats' in value) {
      if (value.mode) parts.push(value.mode === 'observe' ? t('Observation only', '仅观察') : t('Graded', '判分'))
      if (value.repeats) parts.push(t('Extra answers per input ', '每个输入额外复答 ') + value.repeats)
    } else {
      const { normalized, comparison, role, statistic } = value
      const units = { seconds: ' s', ms: ' ms', percent: '%', requests: t(' requests', ' 次') }
      const direction = comparison === 'selected' ? t('At most ', '上限 ') :
        role === 'objective' ? t('Reduce by at least ', '至少减少 ') : t('Increase by at most ', '最多增加 ')
      parts.push(
        comparison === 'paired' ? t('Paired comparison', '同题对照') : !value.side && sides.selected,
        role === 'objective' ? t('Objective', '目标') : t('Trade-off', '取舍'),
        value.metric === 'requests' ? t('Model requests', '模型请求次数') : t('Duration', '耗时'),
        value.window === 'answer' ? t('Whole answer', '整次答题') : t('Window unclear', '计量区间未定'),
        statistic === 'percentile' ? t('First answers P', '首答 P') + value.percentile :
          statistic === 'each' ? t('Each answer including repeats', '逐次含复答') :
            statistic === 'mean' ? t('First-answer mean', '首答均值') : t('Unsupported statistic', '暂不支持此口径'),
        normalized && direction + normalized.value + units[normalized.unit],
        value.includeFailures === undefined ? t('Failure handling unclear', '失败处理未定') :
          value.includeFailures ? t('Includes failed answers', '计入失败答卷') : t('Passed answers only', '仅计通过答卷'),
      )
    }
    lines.push({ ...value, source: 'goal', comparison: [...parts, value.rationale].filter(Boolean).join(' · ') })
  }
  return lines
}
