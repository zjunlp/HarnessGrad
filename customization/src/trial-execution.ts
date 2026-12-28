import type { Comparison, Skill, TrialSide as RequestedSide } from '../contract.ts'
import { sameCheck } from './evidence-overlap.ts'
import { repeatTemplate } from './repeat-plan.ts'
import { CheckIssue, hasObservedSide, type DirectTrialSpec } from './trials.ts'

type Side = 'original' | 'candidate'
export type TrialSide = Exclude<RequestedSide, 'selected'>

export type PublicTrial = {
  spec: DirectTrialSpec
  preview: Comparison
  candidate: number
  side: TrialSide
  repeats?: number
}

export function publicTrialSelection(
  args: Record<string, unknown>, candidate: number,
): Pick<PublicTrial, 'candidate' | 'side' | 'repeats'> {
  const side = args.side === undefined ? (candidate ? 'both' : 'original') : args.side
  if (side !== 'original' && side !== 'candidate' && side !== 'both')
    throw new CheckIssue('side 请填写 original、candidate 或 both。')
  if (!candidate && (side === 'candidate' || args.side === 'both'))
    throw new CheckIssue('本次对象是起始版，请选择 original。仅试用候选时请提供已存在的候选编号。')
  const repeats = args.repeats
  if (repeats !== undefined && (typeof repeats !== 'number' || !Number.isSafeInteger(repeats) || repeats < 1))
    throw new CheckIssue('repeats 须为正整数，不含首答。')
  return { candidate: side === 'original' ? 0 : candidate, side, repeats }
}

// A paired row can already contain the other side's receipt. Do not claim
// that a single-side call requested both, or include unrelated later repeats.
export function trialReceipts(row: Comparison, side: TrialSide = 'both', repeats = row.repetitions?.length ?? 0) {
  const ids = (item: Comparison) => ({
    ...(side !== 'candidate' && item.executionIds?.original && { original: item.executionIds.original }),
    ...(side !== 'original' && item.executionIds?.candidate && { candidate: item.executionIds.candidate }),
  })
  return {
    ...(row.executionIds && { executionIds: ids(row) }),
    ...(repeats && row.repetitions && { repeatExecutionIds: row.repetitions.slice(0, repeats).map(ids) }),
  }
}

type Actions = {
  original(row: Comparison): Promise<void>
  candidate(row: Comparison, skills: Skill[]): Promise<void>
  compare?(row: Comparison, skills: Skill[]): Promise<void>
  repeat?(row: Comparison, side: Side, skills: Skill[], ordinal: number, count: number): Promise<void>
}

// An attempt owns one candidate version. A baseline may be shared by many
// versions. Resolve the two cumulative targets separately so changing side
// or reopening a job never replaces a receipt or schedules an extra attempt.
export async function executeTrial(
  row: Comparison,
  { side, skills, baseline, prior, skipFirst, repeats = 0, paired = 0 }: {
    side: TrialSide
    skills?: Skill[]
    baseline: Skill[]
    prior?: Comparison
    skipFirst?: boolean
    repeats?: number
    paired?: number
  },
  actions: Actions,
) {
  if (side !== 'original' && !skills) throw new CheckIssue('请选择已存在的候选版本。')
  if (!Number.isSafeInteger(repeats) || !Number.isSafeInteger(paired) || repeats < 0 || paired > repeats || paired < 0)
    throw new CheckIssue('复答次数应为非负整数，双侧次数不能超过累计次数。')
  const measured = (which: Side) => hasObservedSide(row, which) || Boolean(prior && hasObservedSide(prior, which))
  const original = !skipFirst && side !== 'candidate' && !measured('original')
  const candidate = !skipFirst && side !== 'original' && !measured('candidate')
  if (original && candidate && actions.compare) {
    await actions.compare(row, skills!)
  } else {
    if (original) await actions.original(row)
    if (candidate) await actions.candidate(row, skills!)
  }
  const executed = original || candidate
  const primary = side === 'original' ? 'original' : 'candidate'
  if (skipFirst && !measured(primary)) return executed
  if (!repeats) return executed
  const repeat = actions.repeat
  if (!repeat) throw new CheckIssue('当前会话未提供复答能力。')
  const repeated = await executeRepeats(row, primary, repeats, paired, (item, target, ordinal) =>
    repeat(item, target, target === 'candidate' ? skills! : baseline, ordinal, repeats))
  return executed || repeated
}

export async function executeRepeats(row: Comparison, primary: Side, repeats: number, paired: number,
  repeat: (item: Comparison, target: Side, ordinal: number) => Promise<void>) {
  let executed = false
  for (let index = 0; index < repeats; index++) {
    const slot = (row.repetitions ??= [])[index] ??= repeatTemplate(row)
    if (!sameCheck(row, slot) || slot.kind !== row.kind || slot.source !== row.source || slot.observeOnly !== row.observeOnly)
      throw new CheckIssue('复测任务与原题、来源或判据不匹配。')
    const order: Side[] = index < paired
      ? index % 2 ? ['candidate', 'original'] : ['original', 'candidate']
      : [primary]
    for (const target of order) {
      if (hasObservedSide(slot, target)) continue
      await repeat(slot, target, index + 1)
      executed = true
    }
  }
  return executed
}
