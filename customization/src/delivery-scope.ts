import type { Comparison, Inputs, Run } from '../contract.ts'
import type { DeliveryAttempt } from './delivery-contract.ts'
import type { DevelopmentCaseRecord } from './material-groups.ts'
import { publicSlots } from './public-cases.ts'
import { comparisonCaseId } from './opinions.ts'
import { bindComparisonSample } from './sample-operations.ts'
import { specifiedCheck } from './evaluation/plan.ts'
import { hasFileReference } from './file-contract.ts'
import { scenarioCheck, scenarioProtocol } from './usage-scenarios.ts'

function selection(value: unknown, field: 'example' | 'caseId') {
  if (!Array.isArray(value)) throw new Error('装后实测需要案例清单。')
  const seen = new Set<unknown>()
  let total = 0
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(k => k !== field && k !== 'samples'))
      throw new Error('装后实测请仅指定案例和次数。')
    const samples = item.samples === undefined ? 1 : item.samples
    if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(total + samples))
      throw new Error('装后实测次数须为可计量的正整数。')
    total += samples
    if (seen.has(item[field])) throw new Error('装后实测案例重复，请在同一项填写次数。')
    seen.add(item[field])
    return { id: item[field] as unknown, samples: samples as number }
  })
}

// User IDs refer to submitted development inputs, never a position in the
// planner's (mutable) example list. A second commission must opt in again.
export function requestedInstallations(input: Inputs, extras: DevelopmentCaseRecord[]) {
  if (input.installationTrials === undefined) return
  const ids = extras.map(entry => entry.id)
  if (input.trialId) ids.push(input.trialId)
  const used = new Set<string>()
  return selection(input.installationTrials, 'caseId').map(({ id, samples }) => {
    const caseId = id === undefined ? input.trialId : id
    if (typeof caseId !== 'string' || ids.filter(v => v === caseId).length !== 1 || used.has(caseId))
      throw new Error('请为装后实测指定本次委托中唯一的研发案例编号，主试用可省略编号。')
    used.add(caseId)
    return { caseId, samples }
  })
}

export function selectInstallations(run: Run, rows: Comparison[], candidate: number, value: unknown): Run['installationSelection'] {
  if (value === undefined) return
  if (run.installationTrials !== undefined) throw new Error('用户已指定装后实测范围，不能替换或追加。')
  if (!candidate || !run.attempts?.[candidate - 1]?.skills.length) throw new Error('仅交付插件包时可安排装后实测。')
  const slots = publicSlots(run, rows.filter(row => row.kind === 'development' && row.source !== 'history'))
  const trials = selection(value, 'example').map(({ id, samples }) => {
    const row = slots.find(slot => slot.example === id)?.row
    const caseId = comparisonCaseId(row)
    if (!row || !caseId || row.originalOnly || row.error || slots.filter(s => comparisonCaseId(s.row) === caseId).length !== 1)
      throw new Error('请用 example 指定本版能核实来源的公开候选案例。')
    return { caseId, publicId: row.publicCase.id, samples }
  })
  if (trials.length) return { candidate, trials }
}

// A user may want an installed observation without first measuring the
// development build. In that case use only their own input and explicit checks.
function supplied(run: Run, caseId: string): Comparison | undefined {
  const extra = run.developmentCases?.find(c => c.id === caseId)
  const item = extra?.case ?? (caseId === run.trialId && run.trial ? {
    prompt: run.trial, expected: run.expected, exact: run.exact, fileTask: run.fileTask, scoring: run.scoring,
  } : undefined)
  if (!item) return
  const groupId = extra?.groupId ?? 'development-inputs'
  const group = run.materialGroups?.find(g => g.id === groupId)
  if (group?.revokedAt !== undefined) return
  const { prompt, expected, exact, fileTask, scoring } = item
  const scored = !!(expected?.trim() || scoring || hasFileReference(fileTask))
  const check = scenarioCheck(run, {
    ...specifiedCheck(prompt, expected ?? '', exact, '用户指定装后实测', fileTask, scoring),
    inputSource: 'user', protocol: scenarioProtocol(run),
    ...(fileTask?.service && { serviceSource: 'user' }),
    ...(!scored && { purpose: '查看输出', expected: '', match: 'rubric' as const }),
  })
  return bindComparisonSample({
    kind: 'development', source: 'user', caseId, check, materialGroupId: groupId,
    sourceRunId: group?.sourceRunId,
  }, { id: caseId, groupId, scored })
}

export function installationScope(run: Run): DeliveryAttempt['business'] {
  // Submission already validated the user's IDs. Keep their request visible
  // even when the source disappears before installation.
  const scope = run.installationTrials ?? run.installationSelection?.trials
  if (!scope?.length) return
  return {
    requestedBy: run.installationTrials ? 'user' : 'agent',
    cases: scope.map(({ caseId = run.trialId, samples = 1 }) => {
      if (!caseId || !Number.isSafeInteger(samples) || samples < 1) throw new Error('无法核实装后实测委托。')
      return { caseId, samples }
    }),
  }
}

export function installationCase(run: Run, caseId: string): Comparison | undefined {
  const rows = [...(run.comparisons ?? []), ...(run.unmeasuredProbes ?? [])]
  const matches = rows.filter(row => comparisonCaseId(row) === caseId &&
    (row.kind === 'development' && row.source !== 'history' || row.kind === 'ablation'))
  if (matches.length > 1) return
  const row = matches[0]
  if (run.installationTrials !== undefined) {
    const reference = run.developmentCases?.find(entry => entry.id === caseId)
    if (!reference && caseId !== run.trialId) return
    if (!row) return supplied(run, caseId)
    const prompt = reference?.case.prompt ?? (caseId === run.trialId ? run.trial : undefined)
    if (row.check.prompt !== prompt || row.materialGroupId !== (reference?.groupId ?? 'development-inputs')) return
  } else {
    const selected = run.installationSelection
    const bound = selected?.trials.find(entry => entry.caseId === caseId)
    if (!bound || selected?.candidate !== run.selectedAttempt || !row || row.originalOnly ||
        !publicSlots(run, rows.filter(publicRow => publicRow.kind === 'development' && publicRow.source !== 'history'))
          .some(s => s.row === row && s.row.publicCase.id === bound.publicId)) return
  }
  return row
}
