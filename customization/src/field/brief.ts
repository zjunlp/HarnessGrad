import type { Report } from './study.ts'

// This projection is for an independent reviewer only. Case contents, file
// paths and candidate implementation are not needed for the first reading.
// A recorder can still include private data in a detail, so this must never
// be sent directly to the developer or to unapproved third parties.
export function brief(report: Report) {
  const { scope, revision, summary, missing, unpaired, pairs, withoutControl } = report
  const trials = report.evidence.map(t => ({
    id: t.id, side: t.subject === scope.subject ? 'selected' : 'reference',
    scenario: t.scenario, family: t.family, source: t.source, seenInDevelopment: t.seenInDevelopment, disclosed: t.disclosed,
    ...(t.fileReuse && { fileReuse: t.fileReuse }),
    questions: t.findings.map(f => ({
      check: f.check, contextOnly: f.contextOnly, state: f.state, exclusions: f.excluded, adverseReports: f.counter,
      observations: t.facts.filter(o => o.check === f.check).map(o => ({
        id: o.id, method: o.method, kind: o.kind, outcome: o.outcome, detail: o.detail,
      })),
    })),
  }))
  return { revision, request: scope.request, summary, missing, unpaired, pairs, withoutControl, trials }
}

export type Advice = {
  revision: string
  use: string
  findings: { text: string; evidence: string[] }[]
  limitations: string[]
}

// Check attribution, never auto-approve a recommendation. A citation proves
// access to an observation, not that the interpretation is logically valid.
export function review(report: Report, advice: Advice) {
  const { evidence, summary, missing, pairs, unpaired, withoutControl } = report
  const current = advice.revision === report.revision
  const usable = new Set(evidence.flatMap(t => t.findings.flatMap(f => f.used)))
  const text = (s: string) => typeof s === 'string' && !!s.trim()
  if (!text(advice.use) || !Array.isArray(advice.findings) || !Array.isArray(advice.limitations) ||
      !advice.limitations.every(text) ||
      !advice.findings.every(f => text(f.text) && Array.isArray(f.evidence) && f.evidence.length && f.evidence.every(text)))
    throw new Error('Include a use recommendation and cite each observation')
  const invalid = advice.findings.flatMap(f => f.evidence.filter(id => !usable.has(id)))
  // A hand-written summary cannot hide an exception by failing to cite it.
  const exceptions = evidence.flatMap(t => t.findings.flatMap(f => {
    if (f.state === 'pass' && !f.counter.length && !f.excluded.length) return []
    return [{ trial: t.id, side: t.subject === report.scope.subject ? 'selected' : 'reference',
      scenario: t.scenario, ...f }]
  }))
  return {
    // Freshness only. Uncited advice can acknowledge a lack of evidence
    // but must never appear to contain empirical support.
    referenced: current && !invalid.length && advice.findings.length > 0,
    state: !current ? 'stale' : invalid.length ? 'invalid-citation' : 'current',
    advice: current && !invalid.length ? structuredClone(advice) : undefined,
    invalid, exceptions, missing, summary, pairs, unpaired, withoutControl,
  }
}
