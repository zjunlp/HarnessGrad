import type { Selection } from '../decision-contract.ts'
import type { FieldLink, OpinionValidity } from './types.ts'

type Side = FieldLink['side']
const next = { trial: '有限试用', use: '按所述条件使用', avoid: '暂不使用' }
const change = { replace: '建议换用候选版', retain: '建议保留起始版', split: '按所述条件分开使用两版' }
export type ReuseAction = keyof typeof next
export type ReplacementAction = keyof typeof change
export type FieldAction = ReuseAction | ReplacementAction | 'defer'

export type ScopedReuseChoice = {
  findingId?: string
  side: Side
  action: ReuseAction
  condition?: string
  validity?: OpinionValidity
  validityReason?: string
}

export type ScopedReplacementChoice = {
  findingId?: string
  action: ReplacementAction
  condition?: string
  reviewedPairs?: number
  validity?: OpinionValidity
  validityReason?: string
}

// Multi-scoped choices per version and purpose; multiple conditional opinions
// may coexist for the same version without restricting to one direction.
export type FieldChoices = {
  batch: { ready: number; reviewed: number; hold: number; open: number }
  reuse: ScopedReuseChoice[]
  replacement: ScopedReplacementChoice[]
  reviewedPairs?: number
}

export const actionSchema = {
  type: 'string',
  enum: [...Object.keys(next), ...Object.keys(change), 'defer'],
  description:
    '可选。仅在需要给出方向性建议时填写。reuse 可用 trial 有限试用、use 按条件使用、avoid 暂不用（同一版本在不同条件下可有多条建议，用 condition 说明条件）。' +
    'replacement 可用 replace 换版、retain 保留、split 按条件分用，须同条引用可比首答双方。仅陈述事实、反例或疑点时可省略 action 或填 defer。',
}

function isValidChoice(item: { validity?: OpinionValidity }): boolean {
  return !item.validity || item.validity === 'valid'
}

export function selectionFor(choices: FieldChoices): Selection {
  const active = choices.replacement.filter(isValidChoice)
  if (!active.length) return 'no_selection'
  if (active.some((item) => item.action === 'split')) return 'alternatives'
  const actions = new Set(active.map((item) => item.action))
  if (actions.size > 1) return 'alternatives'
  const only = active[0]!.action
  if (only === 'replace') return 'adopt'
  if (only === 'retain') return 'keep'
  return 'alternatives'
}

export function describeChoices({ batch, reuse, replacement, reviewedPairs }: FieldChoices, candidate: boolean) {
  const count = batch.ready + batch.reviewed + batch.hold + batch.open
  const subject = candidate ? '候选版' : '起始版'
  const activeReuse = reuse.filter(isValidChoice)
  const activeReplacement = replacement.filter(isValidChoice)
  const describeSide = (side: Side, label: string) => {
    const items = activeReuse.filter((item) => item.side === side)
    if (!items.length) return []
    return items.map((item) =>
      item.condition
        ? `下次对${label}（${item.condition}）建议${next[item.action]}。`
        : `下次对${label}建议${next[item.action]}。`,
    )
  }
  const replacementText = activeReplacement.map((item) =>
    item.condition ? `（${item.condition}）${change[item.action]}。` : `${change[item.action]}。`,
  )
  const parts = [
    count
      ? '本批' + subject + '首答建议可用 ' + (batch.ready + batch.reviewed) + ' 份' +
        (batch.reviewed ? '（其中 ' + batch.reviewed + ' 份由验收者补充核对，程序未确认内容）' : '') +
        '，暂缓 ' + batch.hold + ' 份，未确认 ' + batch.open + ' 份。'
      : '本批暂无可确认结果。',
    ...describeSide('candidate', '候选版'),
    ...describeSide('original', '起始版'),
    ...(!activeReuse.length ? ['后续使用未定。'] : []),
    ...(candidate
      ? replacementText.length
        ? replacementText
        : ['是否替换起始版未定。']
      : []),
  ]
  const activeReviewedPairs = activeReplacement.reduce((max, item) => Math.max(max, item.reviewedPairs ?? 0), 0)
  const pairsNote = activeReplacement.length ? (activeReviewedPairs || reviewedPairs || 0) : 0
  if (pairsNote) {
    parts.push('换版意见包含 ' + pairsNote + ' 组由验收者补核内容的对照，未计入自动判分的改善。')
  }
  return parts.join('')
}

// Mark candidate-dependent positive opinions invalidated without clearing unrelated
// original-version reuse, avoid warnings, or retain opinions.
export function withdrawCandidate(
  { batch, reuse, replacement, reviewedPairs }: FieldChoices,
  reason = '候选版交付或后续核查发现反证，依赖候选版可用的建议已失效。',
): FieldChoices {
  const nextReuse = reuse.map((item) =>
    item.side === 'candidate' && item.action !== 'avoid' && isValidChoice(item)
      ? { ...item, validity: 'invalidated' as const, validityReason: reason }
      : item,
  )
  const nextReplacement = replacement.map((item) =>
    item.action !== 'retain' && isValidChoice(item)
      ? { ...item, validity: 'invalidated' as const, validityReason: reason }
      : item,
  )
  const remainingPairs = nextReplacement
    .filter(isValidChoice)
    .reduce((max, item) => Math.max(max, item.reviewedPairs ?? 0), 0)
  return {
    batch,
    reuse: nextReuse,
    replacement: nextReplacement,
    ...(remainingPairs ? { reviewedPairs: remainingPairs } : reviewedPairs && nextReplacement.some(isValidChoice) ? { reviewedPairs } : {}),
  }
}

const validValidities = new Set<OpinionValidity>(['valid', 'superseded', 'invalidated', 'pending_review', 'withheld_access'])

// Rebuild from known fields even on delivery retry, where the input comes
// from a saved summary and may contain private or unrecognized properties.
export function portableChoices(choices: FieldChoices, decision: string): FieldChoices {
  const { batch, reuse, replacement, reviewedPairs } = choices
  const { ready, reviewed, hold, open } = batch
  if (![ready, reviewed, hold, open].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('分用途建议中的本批计数无效。')
  }
  if (!Array.isArray(reuse) || !Array.isArray(replacement)) {
    throw new Error('分用途建议格式无效。')
  }
  const cleanReuse: ScopedReuseChoice[] = reuse.map((item) => {
    if (
      !item ||
      (item.side !== 'candidate' && item.side !== 'original') ||
      typeof item.action !== 'string' ||
      !Object.hasOwn(next, item.action) ||
      (item.validity !== undefined && !validValidities.has(item.validity))
    ) {
      throw new Error('复用建议条目无效。')
    }
    return {
      ...(typeof item.findingId === 'string' && item.findingId ? { findingId: item.findingId } : {}),
      side: item.side,
      action: item.action,
      ...(typeof item.condition === 'string' && item.condition.trim() ? { condition: item.condition.trim() } : {}),
      ...(item.validity && { validity: item.validity }),
      ...(typeof item.validityReason === 'string' && item.validityReason.trim() ? { validityReason: item.validityReason.trim() } : {}),
    }
  })
  const cleanReplacement: ScopedReplacementChoice[] = replacement.map((item) => {
    if (
      !item ||
      typeof item.action !== 'string' ||
      !Object.hasOwn(change, item.action) ||
      (item.reviewedPairs !== undefined && (!Number.isSafeInteger(item.reviewedPairs) || item.reviewedPairs <= 0)) ||
      (item.validity !== undefined && !validValidities.has(item.validity))
    ) {
      throw new Error('换版建议条目无效。')
    }
    return {
      ...(typeof item.findingId === 'string' && item.findingId ? { findingId: item.findingId } : {}),
      action: item.action,
      ...(typeof item.condition === 'string' && item.condition.trim() ? { condition: item.condition.trim() } : {}),
      ...(item.reviewedPairs !== undefined && { reviewedPairs: item.reviewedPairs }),
      ...(item.validity && { validity: item.validity }),
      ...(typeof item.validityReason === 'string' && item.validityReason.trim() ? { validityReason: item.validityReason.trim() } : {}),
    }
  })
  if (reviewedPairs !== undefined && (!cleanReplacement.length || !Number.isSafeInteger(reviewedPairs) || reviewedPairs <= 0)) {
    throw new Error('换版建议中的补核对照数量无效。')
  }
  const rebuilt: FieldChoices = {
    batch: { ready, reviewed, hold, open },
    reuse: cleanReuse,
    replacement: cleanReplacement,
    ...(reviewedPairs !== undefined && { reviewedPairs }),
  }
  if (selectionFor(rebuilt) !== decision) {
    throw new Error('分用途建议与归档决定不一致。')
  }
  return rebuilt
}
