import { inventory } from '../evaluation/plan.ts'
import { fileCoverage } from '../file-contract.ts'
import { fileGradingScope } from '../grading-activity.ts'
import { contentGap } from './content-gap.ts'
import { publicSubmissionFiles } from '../task-environment-context.ts'
import type { assemble } from './observations.ts'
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
  const { checked, presenceOnly } = fileCoverage(task, row.grading?.methods ?? [])
  const ungraded = artifacts.filter(path => !checked.includes(path) && !presenceOnly.includes(path))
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

export function reviewObservations(field: FieldState, snapshot: Snapshot, byAnswer: Map<string, number[]>) {
  const observations: Observation[] = []
  for (const { cite, status } of snapshot.index.list) {
    const source = sourceFor(snapshot, cite)
    if (!source) continue
    const { row, comparison, side, repeat } = source
    const { observation } = snapshot.aliases.get(cite)!
    const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
    const scope = fileGradingScope(row)
    const calculationIds = byAnswer.get(observation) ?? []
    const binary = scope && binaryCoverage(field, source, cite, calculationIds)
    const check = verdict?.findings?.find(f => f.id === inventory.id)
    observations.push({
      comparison, side, ...(repeat && { repeat }),
      recorded: status,
      calculationIds,
      ...(scope && { files: {
        declared: scope.declaredFiles, withCriteria: scope.filesWithCriteria,
        inventory: check?.status ?? 'absent',
        ...(binary && { binary }),
        ...(scope.presenceOnly && { presenceOnly: scope.presenceOnly }),
        ...(contentGap(row, side) && { missingCriteria: true as const }),
      } }),
    })
  }
  return observations
}
