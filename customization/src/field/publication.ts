import { criterionTiming } from '../assessment-score.ts'
import type { Run } from '../../contract.ts'
import type { AcceptanceSpace } from '../acceptance-contract.ts'
import type { Runtime } from '../config.ts'
import { isTextCredentialSafe } from '../opinions.ts'
import { usesDailyRequest } from '../usage-scenarios.ts'
import type { FieldReport } from './types.ts'

// Credential/host-secret hygiene check only. Business prose in authorized
// findings or limitations is never censored for wording overlap.
export function safeText(
  value: unknown,
  _space?: AcceptanceSpace,
  runtime?: Runtime,
): value is string {
  return isTextCredentialSafe(value, runtime)
}

function formatIds(ids: number[]) {
  return ids.map(id => '#' + id).join('、')
}

// Report what was measured on the requested wording even if nobody advised
// reuse or replacement. Which result to cite is the author's choice.
export function dailyLimitations(
  report: FieldReport, run?: Run, subjectSide: 'candidate' | 'original' = run?.skills ? 'candidate' : 'original',
): string[] {
  const request = run?.dailyRequest
  if (!run || !request) return []
  const label = subjectSide === 'candidate' ? '候选版' : '起始版'
  const measured = (run.comparisons ?? []).flatMap((row, index) =>
    row[subjectSide] && usesDailyRequest(row.check, request) ? [index + 1] : [])
  if (!measured.length) return ['用户指定的日常原话在' + label + '尚未按原话实测。']
  const scored = measured.filter(id => report.coverage.measured?.[subjectSide].includes(id))
  if (!scored.length)
    return [label + '按日常原话实测了 ' + formatIds(measured) + '，没有判定明确的首答。']
  const passed = scored.filter(id => report.coverage.daily?.[subjectSide].includes(id))
  if (!passed.length) return [label + '按日常原话实测了 ' + formatIds(scored) + '，均未取得通过结果。']
  if (run.skills && !passed.some(id => report.coverage.pairedCases?.includes(id)))
    return [label + '在 ' + formatIds(passed) + ' 按日常原话通过，缺少可比的同题双版对照。']
  return []
}

export function postHocLimitations(_report: FieldReport, run: Run): string[] {
  const observed = (run.comparisons ?? []).flatMap((row, index) => criterionTiming(row) === 'prior' ? [] : [index + 1])
  return observed.length ? [formatIds(observed) + ' 含有事后补判，这些判项仅作观察，未计入事前判据的计分。'] : []
}
