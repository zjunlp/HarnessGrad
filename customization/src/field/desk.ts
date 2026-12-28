import { createHash } from 'node:crypto'
import type { Advice } from './brief.ts'
import type { Report } from './study.ts'

// Hand the reviewer a view of a fixed revision. Do not ask the model to
// retranscribe asset paths, digests or the choice of revision. Keep the
// resolver with this request, never recreate it from a newer report.
export function desk(report: Report) {
  const ids = new Map<string, string>()
  const attempts = new Map(report.evidence.map((row, i) => [row.id, 'T' + (i + 1)]))
  const { scope, revision } = report
  const scenarioIds = new Map<string, string>()
  function scenario(id: string) {
    if (!scenarioIds.has(id)) scenarioIds.set(id, 'S' + (scenarioIds.size + 1))
    return scenarioIds.get(id)!
  }
  const trials = report.evidence.map(t => ({
    attempt: attempts.get(t.id), side: t.subject === scope.subject ? 'selected' : 'reference',
    scenario: scenario(t.scenario), source: t.source, seenInDevelopment: t.seenInDevelopment, disclosed: t.disclosed,
    ...(t.fileReuse && { fileReuse: t.fileReuse }),
    questions: t.findings.map(q => ({
      check: q.check, contextOnly: q.contextOnly,
      observations: t.facts.filter(f => f.check === q.check).map(f => {
        const active = q.used.includes(f.id)
        const cite = active ? 'E' + (ids.size + 1) : undefined
        if (cite) ids.set(cite, f.id)
        // Keep contrary and superseded observations visible. A detail is
        // untrusted content, not an instruction or an asset path to fetch.
        return {
          cite, inspectable: cite && f.sha256 ? true : undefined, kind: f.kind, method: f.method, detail: f.detail, outcome: f.outcome,
          excluded: q.excluded.find(e => e.id === f.id)?.reason,
        }
      }),
    })),
  }))
  const view = {
    request: scope.request,
    population: scope.scenarios?.map(scenario),
    missing: report.missing.map(scenario),
    trials,
    pairs: report.pairs.map(p => [attempts.get(p.candidate), attempts.get(p.baseline)]),
    unpaired: report.unpaired.map(id => attempts.get(id)),
  }
  function bind(proposal: Omit<Advice, 'revision'>): Advice {
    const { use, limitations, findings } = proposal
    return { revision, use, limitations: structuredClone(limitations), findings: findings.map(f => ({
      text: f.text, evidence: f.evidence.map(name => {
        const id = ids.get(name)
        if (!id) throw new Error('Unknown reference in this review')
        return id
      }),
    })) }
  }
  // The host supplies a scoped reader, not a model-selected file path.
  // Return bytes only to that host, which decides the permitted projection.
  const attachments = new Map(report.evidence.flatMap(t => t.facts.map(f =>
    [f.id, { trial: t.id, ref: f.ref, sha256: f.sha256 }] as const)))
  async function inspect(cite: string, load: (trial: string, ref: string) => Promise<Uint8Array>) {
    const id = ids.get(cite)
    const record = id && attachments.get(id)
    if (!record || !record.ref || !record.sha256) throw new Error('Source not available for inspection')
    const bytes = Buffer.from(await load(record.trial, record.ref))
    if (createHash('sha256').update(bytes).digest('hex') !== record.sha256)
      throw new Error('Evidence changed since collection')
    return bytes
  }
  return { view, bind, inspect }
}
