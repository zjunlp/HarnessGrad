import { randomUUID } from 'node:crypto'
import type { Comparison, Run, TrialMode, TrialSide } from '../contract.ts'
import { mandatoryDevelopment } from './material-groups.ts'
import { comparisonCaseId } from './opinions.ts'
import { caseKey } from './records.ts'

// Only these rows may enter either public conversation.
export function publicCase(row: Comparison) {
  return row.kind === 'development' && !row.error && row.source !== 'history'
}

export type DevelopmentCommission = Pick<Run,
  'trial' | 'trialId' | 'trialMandatory' | 'trialMode' | 'trialSide' | 'trialRepeats' |
  'fileTask' | 'materialGroups' | 'developmentCases' | 'repairTargetCaseId'>

export interface DevelopmentAssignment {
  groupId: string
  id?: string
  prompt?: string
  fileTask?: Run['fileTask']
  primary: boolean
  mandatory: boolean
  mode: TrialMode
  side: TrialSide
  repeats: number
}

// The locator for the answer shown in the trial pane is independent of the
// commission. In particular, an agent's first diagnostic never becomes a duty.
export function developmentAssignments(run: DevelopmentCommission): DevelopmentAssignment[] {
  const supplied = (run.developmentCases ?? []).map<DevelopmentAssignment>(entry => ({
    mode: entry.case.mode ?? 'grade', side: entry.case.side ?? 'selected', repeats: entry.case.repeats ?? 0,
    groupId: entry.groupId, id: entry.id, prompt: entry.case.prompt, fileTask: entry.case.fileTask,
    primary: false, mandatory: mandatoryDevelopment(run, entry),
  }))
  if (!run.trial?.trim() && !run.fileTask) return supplied
  return [{ groupId: 'development-inputs', id: run.trialId, prompt: run.trial, fileTask: run.fileTask,
    mode: run.trialMode ?? 'grade', side: run.trialSide ?? 'selected', repeats: run.trialRepeats ?? 0,
    primary: true, mandatory: mandatoryDevelopment(run) }, ...supplied]
}

export function developmentObligations(run: DevelopmentCommission) {
  return developmentAssignments(run).filter(ref => ref.mandatory)
}

export function developmentAssignment(run: DevelopmentCommission, row: Comparison) {
  return developmentAssignments(run).find(ref => matchesDevelopment(row, ref))
}

export function isFixedTrial(run: DevelopmentCommission &
  Pick<Run, 'reuseSkill' | 'variant' | 'explicitBaseline'>) {
  if (!run.reuseSkill || run.variant || run.explicitBaseline) return false
  const required = developmentObligations(run)
  return !!required.length && required.every(ref => ref.side === 'candidate' || ref.side === 'selected')
}

export function requestedSides(side: TrialSide, candidate: number): ('original' | 'candidate')[] {
  if (side === 'both') return ['original', 'candidate']
  return [side === 'selected' ? candidate ? 'candidate' : 'original' : side]
}

// Persist the requested scope with the case. A fixed bundle and a new draft
// use the same per-case sides, even when the roster mixes several scopes.
export function assignTrialSide(row: Comparison, side: TrialSide, compareSelected = false) {
  const target = side === 'selected' ? compareSelected ? 'both' : 'candidate' : side
  if (target === 'original') row.originalOnly = true
  else delete row.originalOnly
  if (target === 'candidate') row.candidateOnly = true
  else delete row.candidateOnly
}

export function matchesDevelopment(row: Comparison, ref: {
  groupId: string; id?: string; prompt?: string; fileTask?: Run['fileTask']; key?: string
}) {
  return row.kind === 'development' && (row.source === 'user' || row.check.inputSource === 'user') &&
    row.source !== 'history' && row.materialGroupId === ref.groupId &&
    !!ref.id && comparisonCaseId(row) === ref.id &&
    (ref.prompt === undefined || caseKey(row.check.prompt, row.check.fileTask) === (ref.key ?? caseKey(ref.prompt, ref.fileTask)))
}

export function primaryComparison(run: Pick<Run, 'primaryCaseId'>, rows?: Comparison[]) {
  const matches = rows?.filter(row => row.kind !== 'validation' &&
    (run.primaryCaseId ? comparisonCaseId(row) === run.primaryCaseId : row.kind !== 'regression'))
  return matches?.length === 1 ? matches[0] : undefined
}

export function ensureCaseId(row: Comparison, used?: Set<string>): string {
  const existing = comparisonCaseId(row)
  const id = existing && !used?.has(existing) ? existing : randomUUID()
  row.caseId = id
  used?.add(id)
  return id
}

// Assign once, before execution. Selection may remove rows from the roster.
export function issuePublicCase(
  run: Run,
  example: number,
  row?: Comparison,
): NonNullable<Comparison['publicCase']> {
  const ref = {
    id: randomUUID(),
    example,
    revision: run.conversation?.revision ?? 1,
  }
  if (row) {
    row.publicCase = ref
    row.caseId = row.caseId ?? row.publicCase.id
  }
  return ref
}

export function exampleIndex(rows: readonly Comparison[], example: number) {
  const index = rows.findIndex(row => row.publicCase?.example === example)
  if (index < 0 || rows.some((row, i) => i !== index && row.publicCase?.example === example)) return -1
  return index
}

export function currentPublicCase(run: Run, row: Comparison): row is Comparison & { publicCase: NonNullable<Comparison['publicCase']> } {
  const ref = row.publicCase
  return !!ref && typeof ref.id === 'string' && !!ref.id && Number.isSafeInteger(ref.example) && ref.example > 0 &&
    ref.revision === (run.conversation?.revision ?? 1)
}

export function publicSlots(run: Run, rows = (run.comparisons ?? []).filter(r => r.kind === 'development')) {
  const issued = new Set<number | string>()
  const ambiguous = new Set<number | string>()
  const slots = rows.flatMap(row => {
    if (!currentPublicCase(run, row)) return []
    const { example, id } = row.publicCase
    for (const key of [example, id]) {
      if (issued.has(key)) ambiguous.add(key)
      issued.add(key)
    }
    return [{ row, example }]
  })
  return slots.filter(({ row, example }) => !ambiguous.has(example) && !ambiguous.has(row.publicCase.id))
}
