import type { RequirementLink, Run } from '../contract.ts'
import type { AcceptanceCondition } from './acceptance-contract.ts'
import { publicText } from './knowledge-filter.ts'
import { privateContent } from './planner-data.ts'
import { extractPassage, quoteLocation, requirementLink, validQuote } from './protocol.ts'
import { researchSecret } from './research-privacy.ts'

type Materials = Pick<Run, 'goal' | 'reference'>
type Citation = Pick<AcceptanceCondition, 'source' | 'requirement' | keyof RequirementLink>
type PublicRequirement = RequirementLink & {
  source?: 'goal' | 'reference'
  goalClause?: string
  referenceClause?: string
  availability?: 'present' | 'unlinked' | 'stale' | 'restricted'
}

export function readableRequirement(value: unknown, apiKey?: string): value is string {
  return !!publicText(value) && !privateContent(value, apiKey) && !researchSecret(value)
}

// A reader may consult the user's current background material without
// learning which sections a private reviewer selected or how they scored it.
export function publicReference({ reference }: Pick<Run, 'reference'>, apiKey?: string) {
  return readableRequirement(reference, apiKey) ? { reference } : {}
}

// Registration accepts explicitly selected whole lines (even if repeated)
// and unique verbatim excerpts. Never guess a position for an ambiguous quote.
function locate(material: string, quote: string, range: RequirementLink['authorityLines']) {
  if (range === undefined) return quoteLocation(material, quote)
  const selected = extractPassage(material, range)
  if (!selected) return
  const { first, last } = selected
  if (selected.quote !== quote) {
    const unique = quoteLocation(material, quote)
    if (unique?.first !== first || unique.last !== last) return
  }
  return { first, last }
}

// Only the author's post-review handoff receives this mapping. A matching
// excerpt alone cannot establish that its authorization is still current.
export function publicRequirementStatus(run: Materials, condition: Citation, apiKey?: string): PublicRequirement {
  const { source = 'goal', requirement, authorityQuote, authorityLines, passages } = condition
  if (source !== 'goal' && source !== 'reference') return { availability: 'unlinked' }
  if (source === 'goal' && (authorityQuote !== undefined || authorityLines !== undefined)) return { availability: 'unlinked' }
  const original = run[source]
  if (!original) return { availability: 'unlinked' }
  if (!readableRequirement(original, apiKey)) return { source, availability: 'restricted' }
  if (!validQuote(original, requirement)) return { source, availability: 'stale' }
  if (source === 'goal' && condition.requirementId === undefined && condition.requirementVersion === undefined)
    return { source, goalClause: requirement, availability: 'present' }

  const link = requirementLink(run, source, requirement, authorityQuote)
  if (link.requirementId !== condition.requirementId || link.requirementVersion !== condition.requirementVersion)
    return { source, availability: 'stale' }
  const locations: NonNullable<RequirementLink['passages']> = []
  if (passages !== undefined) {
    if (!Array.isArray(passages) || (passages.length && passages[0]?.source !== source))
      return { source, availability: 'stale' }
    for (const p of passages) {
      if (p?.source !== 'goal' && !(source === 'reference' && p?.source === 'reference')) return { source, availability: 'stale' }
      const selected = extractPassage(run[p.source], p)
      if (!selected) return { source, availability: 'stale' }
      const { first, last } = selected
      if (!locations.some(l => l.source === p.source && l.first === first && l.last === last))
        locations.push({ source: p.source, first, last })
    }
  } else {
    const primary = locate(original, requirement, undefined)
    if (primary) locations.push({ source, ...primary })
  }
  if (source === 'goal') return { source, goalClause: requirement, ...(locations.length && { passages: locations }), availability: 'present' }
  if (!readableRequirement(run.goal, apiKey)) return { source, availability: 'restricted' }
  if (!validQuote(run.goal, authorityQuote)) return { source, availability: 'stale' }
  const authorization = locate(run.goal, authorityQuote, authorityLines)
  return {
    source,
    referenceClause: requirement,
    ...(locations.length && { passages: locations }),
    authorityQuote,
    ...(authorization && { authorityLines: authorization }),
    availability: 'present',
  }
}

export function publicRequirement(run: Materials, condition: Citation, apiKey?: string): Omit<PublicRequirement, 'availability'> {
  const { availability, ...result } = publicRequirementStatus(run, condition, apiKey)
  return availability === 'present' ? result : {}
}
