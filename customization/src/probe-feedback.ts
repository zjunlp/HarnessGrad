import type { Comparison, ScopeLimit } from '../contract.ts'
import type { AnswerFocus, Citation, Counterexample, GenerationProgress } from './task-draft.ts'

const descriptions: Record<ScopeLimit['kind'], string> = {
  input: '本组输入没有触发相关条件',
  contrast: '不同做法在本题可能得到同样的结果',
  measurement: '当前判据没有直接测量这项指标',
  prompted: '部分步骤已有提示，无法据此判断能否自主完成',
}

// Only validated public goal line numbers may cross the review boundary.
export function publicLimits(row: Comparison): ScopeLimit[] {
  if (row.kind !== 'development') return []
  return (row.review?.scopeLimits ?? []).flatMap(({ kind, goalLines }) => {
    if (!Object.hasOwn(descriptions, kind)) return []
    const lines = goalLines?.filter(n => Number.isSafeInteger(n) && n > 0)
    return [{ kind, ...(lines?.length && { goalLines: lines }) }]
  })
}

export function scopeFeedback(row: Comparison) {
  const limits = publicLimits(row)
  if (!limits.length) return {}
  return { scopeLimits: limits.map(item => ({ ...item, meaning: descriptions[item.kind] })) }
}

// A reviewer can see earlier material and references that some other roles
// cannot. Project verified locations, never the reviewer's prose or old answer.
function address({ source, first, last }: Citation, solver = false) {
  const [group, ...path] = source.split('/')
  if (group === 'expected' && path.length) return { source: group, first, last }
  if (['inputs', 'outputs'].includes(group) && path.length)
    return { source: solver ? source : group, first, last }
  if (['goal', 'reference', 'prompt', 'service', 'serviceChecks', 'outputNames', 'reply', 'expected'].includes(source))
    return { source, first, last }
  return undefined
}

export function answerFocus(issues: Counterexample[]): AnswerFocus[] {
  return issues.flatMap(({ dimension, locations }) => {
    if (!locations || (dimension !== 'answer' && dimension !== 'format')) return []
    const basis = address(locations.basis, true), excerpt = address(locations.excerpt, true)
    return basis && excerpt ? [{ dimension, basis, excerpt }] : []
  })
}

export function derivationGuide(input: GenerationProgress) {
  if (!input.resumeInput || !input.answerFocus?.length) return {}
  return {
    disputedLocations: input.answerFocus,
    guidance: '沿用原输入重新推导。basis 是需要核对的依据，excerpt 是上次争议所在，行号从 1 起。' +
      '涉及旧参考答案的位置仅标出交付项和范围。独立判断，审题意见不增加用户要求。' +
      '若规则允许多种合规结果，检查判据是否错误地只接受一种写法或解法。',
  }
}

// The planner can see the affected fields and choose what to do next. It
// cannot retrieve draft file names, issued answers, or previous task material.
const dimensions = new Set(['prompt', 'information', 'independence', 'answer', 'format', 'evidence'])

export function probeRejection(issues: Counterexample[], retained: boolean) {
  const findings = issues.flatMap(({ dimension, locations }) => {
    if (!locations || !dimensions.has(dimension)) return []
    const basis = address(locations.basis), excerpt = address(locations.excerpt)
    return [{ dimension, ...(basis && { basis }), ...(excerpt && { excerpt }) }]
  })
  return rejection(findings, retained)
}

function rejection(findings: { dimension: string; basis?: Citation; excerpt?: Citation }[], retained: boolean) {
  return {
    stage: 'review', executed: false, scored: false, inputRetained: retained, findings,
    resume: retained
      ? '本次补测未交给底座。沿用同一目的、依据和输入可重新推导参考与判据，不必重写输入。'
      : '本次补测未交给底座。输入需重新设计，检查列出的依据与输入位置。',
  }
}

// A rejected background probe has no execution to reopen. Keep only its
// typed public locations and regenerate guidance, never arbitrary tool prose.
export function publicProbeReview(value: unknown) {
  const review = value as ReturnType<typeof rejection> | undefined
  if (review?.stage !== 'review' || review.executed !== false || review.scored !== false ||
      typeof review.inputRetained !== 'boolean' || !Array.isArray(review.findings)) return
  function location(c?: Citation) {
    if (!c || typeof c.source !== 'string' || !Number.isSafeInteger(c.first) || !Number.isSafeInteger(c.last) ||
        c.first <= 0 || c.last < c.first) return
    if (c.source === 'inputs' || c.source === 'outputs') return { source: c.source, first: c.first, last: c.last }
    return address(c)
  }
  return rejection(review.findings.flatMap(item => {
    if (!dimensions.has(item?.dimension)) return []
    const basis = location(item.basis), excerpt = location(item.excerpt)
    return [{ dimension: item.dimension, ...(basis && { basis }), ...(excerpt && { excerpt }) }]
  }), review.inputRetained)
}
