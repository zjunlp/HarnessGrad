import { inventory } from '../evaluation/plan.ts'
import { fileGradingScope } from '../grading-activity.ts'
import { publicSubmissionFiles } from '../task-environment-context.ts'
import { sections, type assemble } from './observations.ts'
import { sourceFor } from './recompute.ts'
import type { FieldReport, FieldState } from './types.ts'

type Snapshot = ReturnType<typeof assemble>
type Observation = NonNullable<FieldReport['observations']>[number]

// Names stay private. Count only values in this answer's original projection,
// and take the union across current calculations, never across versions.
function binaryCoverage(field: FieldState, source: NonNullable<ReturnType<typeof sourceFor>>, cite: string, ids: number[]) {
  const { row, side } = source
  const task = row.check.fileTask
  const answer = row[side]
  if (!task || !answer) return
  const submitted = publicSubmissionFiles(answer, task)
  const inputs = Object.keys(task.inputs).filter(path => task.encodings?.[path] === 'base64')
  const artifacts = Object.keys(submitted.artifactEncodings ?? {})
  if (!inputs.length && !artifacts.length) return
  const ungraded = artifacts.filter(path => !row.grading?.methods.some(m => m.path === path))
  const scope = { inputs: inputs.length, artifacts: artifacts.length, ungradedArtifacts: ungraded.length }
  const reads = ids.flatMap(id => field.calculations?.[id - 1]?.fileReads?.filter(item => item.cite === cite) ?? [])
  if (!reads.length) return scope
  const inputReads = new Set(reads.flatMap(item => item.inputs).filter(path => Object.hasOwn(task.inputs, path)))
  const artifactReads = new Set(reads.flatMap(item => item.artifacts).filter(path => Object.hasOwn(submitted.artifacts ?? {}, path)))
  return { ...scope, fetched: {
    inputs: inputs.filter(path => inputReads.has(path)).length,
    artifacts: artifacts.filter(path => artifactReads.has(path)).length,
    ungradedArtifacts: ungraded.filter(path => artifactReads.has(path)).length,
    allFiles: inputReads.size + artifactReads.size,
  } }
}

// A finished lookup is different from making a request. The delivery hook
// receives an ID for this particular view only after all requested pages
// have been returned. An unread remainder or obsolete view never qualifies.
export function deliveredSections(field: FieldState, observed?: number) {
  const received = new Map<string, Set<string>>()
  for (const access of (field.access ?? []).slice(0, observed)) {
    for (const id of access.delivered ?? []) {
      const seen = received.get(id) ?? new Set<string>()
      for (const section of access.sections) seen.add(section)
      received.set(id, seen)
    }
  }
  return received
}

export function reviewObservations(
  field: FieldState, snapshot: Snapshot, byAnswer: Map<string, number[]>, findings: FieldReport['findings'],
) {
  const received = deliveredSections(field)
  const assessed = new Set(findings.flatMap(f => f.assessment === 'meets' || f.assessment === 'violates'
    ? f.links.map(l => l.observation) : []))
  const trials = new Set(findings.flatMap(f => f.action === 'trial' ? f.links.map(l => l.observation) : []))
  const unreadActions: string[] = []
  const observations: Observation[] = []
  for (const { cite, status } of snapshot.index.list) {
    const source = sourceFor(snapshot, cite)
    if (!source) continue
    const { row, comparison, side, repeat } = source
    const delivered = received.get(snapshot.readIds.get(cite)!)
    const { observation } = snapshot.aliases.get(cite)!
    if (source.hasActions && !delivered?.has('actions') &&
        (assessed.has(observation) || (row.observeOnly && trials.has(observation)))) unreadActions.push(cite)
    const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
    const scope = fileGradingScope(row)
    const calculationIds = byAnswer.get(observation) ?? []
    const binary = scope && binaryCoverage(field, source, cite, calculationIds)
    const check = verdict?.findings?.find(f => f.id === inventory.id)
    observations.push({
      comparison, side, ...(repeat && { repeat }),
      recorded: status,
      delivered: sections.filter(section => delivered?.has(section)),
      calculationIds,
      ...(scope && { files: {
        declared: scope.declaredFiles, withCriteria: scope.filesWithCriteria,
        inventory: check?.status ?? 'absent',
        ...(binary && { binary }),
        ...(check?.status === 'uncertain' && !check.invalidCriterion && check.outcome !== 'error' &&
          scope.filesWithCriteria < scope.declaredFiles && { missingCriteria: true as const }),
      } }),
    })
  }
  return { observations, unreadActions }
}
