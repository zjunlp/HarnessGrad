import type { FieldDeliveryResults, FieldVersionCounts } from './delivery-contract.ts'
import {
  portableChoices,
  type FieldChoices,
  type ReplacementAction,
  type ReuseAction,
  type ScopedReplacementChoice,
  type ScopedReuseChoice,
} from './field/choice-contract.ts'
import type { OpinionValidity } from './field/types.ts'
import type { ObservationCounts } from './decision-contract.ts'

export const reviewedPairsLimit = '换版意见含验收者补核的内容，不计入自动确认的改善。'

function isActiveChoice(item: { validity?: OpinionValidity }): boolean {
  return !item.validity || item.validity === 'valid'
}

export function versionResults(name: string, { first, repeats }: FieldVersionCounts, absent = 0) {
  const totals = (c: ObservationCounts, missing: number) =>
    '通过 ' + c.passed + ' 项，未通过 ' + c.failed + ' 项，另有 ' + (c.unverified + c.unmeasured + missing) + ' 项未核实。'
  const records = (c: ObservationCounts) => c.passed + c.failed + c.unverified + c.unmeasured
  if (!records(first) && !records(repeats) && !absent) return name + '未测。'
  return name + '首答' + totals(first, absent) + (records(repeats) ? name + '同题复测' + totals(repeats, 0) : '')
}

export function candidateResults(results: FieldDeliveryResults) {
  const { candidate, original, unrecordedReserved } = results
  return '本轮受测和打包对象为候选第 ' + candidate.number + ' 版。' +
    versionResults('候选版', candidate, unrecordedReserved) + versionResults('起始版', original)
}

// An archive may be rebuilt from a saved delivery attempt. Copy only typed
// counts and known roles, never report text, case IDs or the stored object.
export function manifestResults(results: FieldDeliveryResults, decision: string, checked: number, passed: number) {
  function count(value: number) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('独立试用统计无效。')
    return value
  }
  function amounts(c: ObservationCounts) {
    return { passed: count(c.passed), failed: count(c.failed), unverified: count(c.unverified), unmeasured: count(c.unmeasured) }
  }
  function version(c: FieldVersionCounts) {
    return { first: amounts(c.first), repeats: amounts(c.repeats) }
  }
  const { candidate, original } = results
  if (count(candidate.number) === 0 || candidate.first.passed !== count(passed) || candidate.first.failed !== count(checked) - passed ||
      !['adopt', 'keep', 'alternatives', 'no_selection'].includes(decision))
    throw new Error('候选版、使用建议与独立试用统计不符。')
  const choices = results.choices && portableChoices(results.choices, decision)
  if (choices) {
    const { ready, reviewed, hold, open } = choices.batch
    const maxReviewedPairs = Math.max(
      choices.reviewedPairs ?? 0,
      ...choices.replacement.map((item) => item.reviewedPairs ?? 0),
    )
    if (maxReviewedPairs &&
        (maxReviewedPairs > original.first.passed + original.first.failed + original.first.unverified ||
         maxReviewedPairs > checked + candidate.first.unverified ||
         maxReviewedPairs > original.first.unverified + candidate.first.unverified))
      throw new Error('换版补核数量与双版本首答统计不一致。')
    if (ready > passed || reviewed > candidate.first.unverified ||
        ready + reviewed + hold + open !== checked + candidate.first.unverified + candidate.first.unmeasured + results.unrecordedReserved)
      throw new Error('本批使用建议与候选版首答统计不一致。')
  }
  return {
    counted: 'candidate', packaged: 'candidate',
    ...(choices && { choices }),
    recommended: decision === 'adopt' ? ['candidate'] : decision === 'keep' ? ['original'] :
      decision === 'alternatives' ? ['candidate', 'original'] : [],
    candidate: { number: candidate.number, ...version(candidate) },
    original: version(original),
    candidateOnly: count(results.candidateOnly),
    unrecordedReserved: count(results.unrecordedReserved),
  }
}

// A workbench is bound to the exact installed archive. Neither the task,
// reviewer prose nor an editable run summary is an input to this view.
export interface DeliveryEvaluation {
  // Computed on deployment only, never accepted from an archive.
  historical?: 'changed' | 'unknown'
  version: number
  reuse: ReuseAction | 'multiple' | 'undecided'
  originalReuse?: ReuseAction | 'multiple'
  replacement: ReplacementAction | 'multiple' | 'undecided'
  reuseChoices?: ScopedReuseChoice[]
  replacementChoices?: ScopedReplacementChoice[]
  reviewedPairs?: number
  passed: number
  failed: number
  unverified: number
  missing: number
  ready: number
  reviewed: number
  hold: number
  open: number
  repeats: number
  original: number
  // The original installation interface only carried the totals above.
  // Keep it flat and omit zero counts. Older views cannot establish success.
  repeatFailed?: number
  repeatUnverified?: number
  repeatMissing?: number
  originalFailed?: number
  originalUnverified?: number
  originalMissing?: number
}

function summarizeSideReuse(items: ScopedReuseChoice[], side: 'candidate' | 'original'): ReuseAction | 'multiple' | undefined {
  const active = items.filter((item) => item.side === side && isActiveChoice(item))
  if (!active.length) return undefined
  const actions = new Set(active.map((item) => item.action))
  return actions.size === 1 ? active[0]!.action : 'multiple'
}

function summarizeReplacement(items: ScopedReplacementChoice[]): ReplacementAction | 'multiple' | 'undecided' {
  const active = items.filter(isActiveChoice)
  if (!active.length) return 'undecided'
  const actions = new Set(active.map((item) => item.action))
  return actions.size === 1 ? active[0]!.action : 'multiple'
}

export function summarizeChoicesForEvaluation(choices: FieldChoices): Pick<
  DeliveryEvaluation,
  'reuse' | 'originalReuse' | 'replacement' | 'reuseChoices' | 'replacementChoices' | 'reviewedPairs'
> {
  const candidateReuse = summarizeSideReuse(choices.reuse, 'candidate') ?? 'undecided'
  const originalReuse = summarizeSideReuse(choices.reuse, 'original')
  const replacement = summarizeReplacement(choices.replacement)
  const activeReplacement = choices.replacement.filter(isActiveChoice)
  const activeReviewed = activeReplacement.reduce((max, item) => Math.max(max, item.reviewedPairs ?? 0), 0)
  const reviewedPairs = activeReplacement.length ? (activeReviewed || choices.reviewedPairs || undefined) : undefined
  return {
    reuse: candidateReuse,
    ...(originalReuse && { originalReuse }),
    replacement,
    ...(choices.reuse.length && { reuseChoices: choices.reuse }),
    ...(choices.replacement.length && { replacementChoices: choices.replacement }),
    ...(reviewedPairs && { reviewedPairs }),
  }
}

function total(c: Pick<ObservationCounts, 'passed' | 'failed' | 'unverified' | 'unmeasured'>) {
  return c.passed + c.failed + c.unverified + c.unmeasured
}

function evaluation(results: ReturnType<typeof manifestResults>): DeliveryEvaluation | undefined {
  const { choices, candidate, original, unrecordedReserved } = results
  // Installation results and project selections cannot establish a reuse or replacement recommendation.
  if (!choices) return
  const { passed, failed, unverified, unmeasured } = candidate.first
  const missing = unmeasured + unrecordedReserved
  const repeats = total(candidate.repeats)
  const before = total(original.first) + total(original.repeats)
  if (![passed + failed + unverified + missing, repeats, before].every(Number.isSafeInteger))
    throw new Error('独立试用记录总数无效。')
  const originalFailed = original.first.failed + original.repeats.failed
  const originalUnverified = original.first.unverified + original.repeats.unverified
  const originalMissing = original.first.unmeasured + original.repeats.unmeasured
  return {
    version: candidate.number,
    ...summarizeChoicesForEvaluation(choices),
    passed, failed, unverified, missing, ...choices.batch, repeats, original: before,
    ...(candidate.repeats.failed && { repeatFailed: candidate.repeats.failed }),
    ...(candidate.repeats.unverified && { repeatUnverified: candidate.repeats.unverified }),
    ...(candidate.repeats.unmeasured && { repeatMissing: candidate.repeats.unmeasured }),
    ...(originalFailed && { originalFailed }),
    ...(originalUnverified && { originalUnverified }),
    ...(originalMissing && { originalMissing }),
  }
}

export function deliveryEvaluation(summary: {
  fieldResults?: FieldDeliveryResults
  decision: string
  checked: number
  passed: number
}): DeliveryEvaluation | undefined {
  if (!summary.fieldResults) return
  try {
    return evaluation(manifestResults(summary.fieldResults, summary.decision, summary.checked, summary.passed))
  } catch {
    return
  }
}

export function archiveEvaluation(metadata: Record<string, unknown>) {
  const { fieldResults, checked, passed, decision } = metadata
  if (typeof decision !== 'string' || typeof checked !== 'number' || typeof passed !== 'number' ||
      !fieldResults || typeof fieldResults !== 'object') return
  const source = fieldResults as FieldDeliveryResults & {
    counted?: unknown; packaged?: unknown; recommended?: unknown
  }
  if (!source.choices || source.counted !== 'candidate' || source.packaged !== 'candidate' ||
      !source.choices.reuse || typeof source.choices.reuse !== 'object' || Array.isArray(source.choices.reuse)) return
  try {
    const validated = manifestResults(source, decision, checked, passed)
    if (JSON.stringify(validated.recommended) !== JSON.stringify(source.recommended)) return
    return evaluation(validated)
  } catch {
    // A descriptive extension is optional. Never infer advice from malformed
    // or incompatible metadata, and never affect the payload or its permissions.
    return
  }
}

// A result elsewhere in the batch need not fall within the recommended use.
// Flag it for inspection without trying to infer the scope from review prose.
export type DeliveryRiskInputs = Pick<DeliveryEvaluation,
  'reuse' | 'originalReuse' | 'replacement' | 'reuseChoices' | 'replacementChoices' | 'failed' | 'unverified' | 'missing' |
  'repeatFailed' | 'repeatUnverified' | 'repeatMissing' | 'originalFailed' | 'originalUnverified' | 'originalMissing'>

export function deliveryWarnings(e: DeliveryRiskInputs) {
  const proposed = (action?: string) => action === 'trial' || action === 'use'
  const candidateReuseProposed =
    proposed(e.reuse) ||
    (e.reuse === 'multiple' &&
      (!e.reuseChoices ||
        e.reuseChoices.some((item) => item.side === 'candidate' && isActiveChoice(item) && proposed(item.action))))
  const originalReuseProposed =
    proposed(e.originalReuse) ||
    (e.originalReuse === 'multiple' &&
      (!e.reuseChoices ||
        e.reuseChoices.some((item) => item.side === 'original' && isActiveChoice(item) && proposed(item.action))))
  const candidateReplacementProposed =
    e.replacement === 'replace' ||
    e.replacement === 'split' ||
    (e.replacement === 'multiple' &&
      (!e.replacementChoices ||
        e.replacementChoices.some((item) => isActiveChoice(item) && (item.action === 'replace' || item.action === 'split'))))
  const originalReplacementProposed =
    e.replacement === 'retain' ||
    e.replacement === 'split' ||
    (e.replacement === 'multiple' &&
      (!e.replacementChoices ||
        e.replacementChoices.some((item) => isActiveChoice(item) && (item.action === 'retain' || item.action === 'split'))))
  const candidate = candidateReuseProposed || candidateReplacementProposed
  const original = originalReuseProposed || originalReplacementProposed
  const rows = [
    { subject: 'first', applies: candidate, failed: e.failed, unverified: e.unverified, missing: e.missing },
    { subject: 'repeat', applies: candidate, failed: e.repeatFailed ?? 0,
      unverified: e.repeatUnverified ?? 0, missing: e.repeatMissing ?? 0 },
    { subject: 'original', applies: original, failed: e.originalFailed ?? 0,
      unverified: e.originalUnverified ?? 0, missing: e.originalMissing ?? 0 },
  ] as const
  return rows.flatMap(({ applies, ...row }) => applies && (row.failed || row.unverified || row.missing) ? [row] : [])
}

export function usageNotes(e: DeliveryEvaluation) {
  const reuse = {
    trial: '仅建议有限试用',
    use: '建议按条件使用',
    avoid: '建议暂不使用',
    multiple: '按不同条件有多条使用意见',
    undecided: '后续使用未定',
  }
  const replacement = {
    replace: '建议换用候选版',
    retain: '建议保留起始版',
    split: '建议按条件分开使用两版',
    multiple: '按不同条件有多条换版意见',
    undecided: '是否替换起始版未定',
  }
  const count = e.passed + e.failed + e.unverified + e.missing
  const warnings = deliveryWarnings(e)
  const issue = warnings.some(w => w.failed) ? '有未通过项'
    : warnings.some(w => w.missing) ? '有缺测项' : '有未核实项'
  const subject = warnings.length === 1 && warnings[0].subject === 'original' ? '起始版' : ''
  const details = (subject: 'repeat' | 'original') => {
    const row = warnings.find(item => item.subject === subject)
    return row ? '，其中' + [
      row.failed && '未通过 ' + row.failed + ' 项', row.unverified && '未核实 ' + row.unverified + ' 项',
      row.missing && '缺测 ' + row.missing + ' 项',
    ].filter(Boolean).join('、') : ''
  }
  const activeScopedReuse = (e.reuseChoices ?? []).filter((item) => isActiveChoice(item) && item.condition)
  const activeScopedReplacement = (e.replacementChoices ?? []).filter((item) => isActiveChoice(item) && item.condition)
  const scopedLines = [
    ...activeScopedReuse.map(
      (item) => `${item.side === 'candidate' ? '候选版' : '起始版'}（${item.condition}）：${reuse[item.action]}。`,
    ),
    ...activeScopedReplacement.map(
      (item) => `换版（${item.condition}）：${replacement[item.action]}。`,
    ),
  ]
  const text = [
    ...(e.originalReuse ? ['起始版' + reuse[e.originalReuse] + '。'] : []),
    ...scopedLines,
    '候选版首答共 ' + count + ' 项。系统判定通过 ' + e.passed + ' 项，未通过 ' + e.failed +
      ' 项，另有 ' + e.unverified + ' 项未核实、' + e.missing + ' 项缺测。',
    '本批首答建议可用 ' + (e.ready + e.reviewed) + ' 份，暂缓 ' + e.hold + ' 份，未确认 ' + e.open + ' 份。',
    ...(e.reviewed ? ['未核实项中有 ' + e.reviewed + ' 项经验收者补充核对后建议可用，未计入系统通过数。'] : []),
    (e.repeats ? '候选版同题复测 ' + e.repeats + ' 项另计' + details('repeat') + '。' : '') +
      (e.original ? '起始版另有 ' + e.original + ' 项记录' + details('original') + '。' : '本轮未测起始版。'),
    ...(e.reviewedPairs ? ['换版建议中有 ' + e.reviewedPairs + ' 组同题对照依靠验收者补核才有结论，未计入系统明确判定的对照数。'] : []),
    '适用条件和限制请向项目负责人核实或回到 Console 查看验收报告。安装检查通过不代表新任务一定通过。',
  ]
  return {
    headline: (e.historical === 'changed' ? '答题配置已变化，以下为历史结果 · '
      : e.historical === 'unknown' ? '无法核实答题配置一致，以下为历史结果 · ' : '') + '候选第 ' + e.version + ' 版 · ' + reuse[e.reuse] + ' · ' + replacement[e.replacement] +
      (warnings.length ? ' · ' + subject + issue + '，请核对条件' : ''),
    text,
  }
}
