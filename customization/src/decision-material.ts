import type { Comparison, Run } from '../contract.ts'
import { authorizedReview } from './knowledge.ts'
import type { Records } from './records.ts'
import { visibleTrialText } from './knowledge-filter.ts'
import { digest } from './execution.ts'
import { publicCase } from './public-cases.ts'
import { authorText, stepText } from './step-observation.ts'

type Authored = {
  reason: string
  authorDigest?: string
  reasonGrants?: readonly string[]
  revision?: number
  round?: number
  candidate?: number
  handoffId?: string
  action?: string
  grants?: readonly string[]
}
export type DecisionReader = (value: unknown, source?: Authored) => string | undefined

export function authorDigest(run: Run, source: Authored) {
  const { revision, round, candidate, handoffId, action, reason, grants, reasonGrants } = source
  return digest([run.id, revision, round, candidate, handoffId, action, reason, grants, reasonGrants])
}

export function parseDecision<Action extends string>(input: Record<string, unknown>, actions: readonly Action[], key: string) {
  const action = actions.find(a => a === input.action)
  if (!action) return { code: 'invalid_action', field: 'action', error: '请从 ' + actions.join('、') + ' 中选择。' }
  const reason = authorText(key, input.reason)
  if (!reason) return { code: 'invalid_text', field: 'reason', error: '请写明决定依据，勿含凭据、内部推理或本地路径。' }
  if (Object.keys(input).some(k => k !== 'action' && k !== 'reason'))
    return { code: 'extra_fields', error: '本次决定只需 action 和 reason，请移除其他字段。' }
  return { action, reason }
}

export function authorTextField<K extends string>(name: K, raw: unknown, read: DecisionReader) {
  const text = read(raw)
  return (text ? { [name]: text } : raw === null || typeof raw === 'string' && raw.trim()
    ? { [name + 'Status']: 'withheld' } : {}) as Partial<Record<K, string> & Record<`${K}Status`, 'withheld'>>
}

export function selectionRationale(run: Run, round: number) {
  const selection = run.selectionRationale
  if (selection && selection.revision === (run.conversation?.revision ?? 1) && selection.round === round &&
      selection.candidate === (run.selectedAttempt ?? 0)) return selection
}

export function decisionReader(run: Run, apiKey: string, records?: Records, historical?: Comparison): DecisionReader {
  let visible: ReturnType<typeof visibleTrialText> | undefined
  return (value, source) => {
    if (value === undefined || value === null) return
    if (source?.authorDigest !== undefined) {
      if (source.authorDigest !== authorDigest(run, source) || value !== source.reason) return
      return authorText(apiKey, value)
    }
    if (!visible) {
      const rows = run.comparisons?.filter(publicCase) ?? []
      if (historical && publicCase(historical) && !rows.includes(historical)) rows.push(historical)
      visible = visibleTrialText(run, records, rows, { historicalInput: historical })
    }
    return stepText(run, apiKey, value, visible)
  }
}

export function authorReason<K extends string>(name: K, source: Authored | undefined,
  run: Run, records: Records | undefined, grants: Set<string>, read: DecisionReader) {
  return authorTextField(name, source?.reason, value => {
    const required = source?.reasonGrants ?? []
    if (!authorizedReview(run, records, required)) return
    const text = read(value, source)
    if (text) for (const grant of required) grants.add(grant)
    return text
  })
}

export function publicDailyRequest(run: Run, apiKey?: string) {
  return authorTextField('dailyRequest', run.dailyRequest, value =>
    authorText(apiKey ?? '', value) ? run.dailyRequest : undefined)
}

export function decisionMaterial(run: Run, round: number, key: string, records: Records | undefined,
  grants: Set<string>, limits?: readonly string[], read = decisionReader(run, key, records)) {
  const limitations = limits?.flatMap(value => {
    const text = read(value)
    return text ? [text] : []
  })
  return {
    goal: run.goal, ...publicDailyRequest(run, key),
    ...authorReason('designReason', run.attempts?.[(run.selectedAttempt ?? 0) - 1], run, records, grants, read),
    ...authorReason('selectionReason', selectionRationale(run, round), run, records, grants, read),
    ...(limitations && { limitations }),
    ...(limits && limitations && limits.length > limitations.length && { withheldLimitations: limits.length - limitations.length }),
  }
}
