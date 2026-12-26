import type { Comparison, FileTask, Run } from '../../contract.ts'
import { inputDigest } from '../file-content.ts'
import type { FileReuse } from './types.ts'

export function inputMaterials(files?: FileTask) {
  if (!files?.inputs) return
  const parts = Object.entries(files.inputs).map(([name, body]) => inputDigest(body, files.encodings?.[name]))
  return parts.length ? parts.sort().join('') : undefined
}

export function fileHistory(run: Run) {
  const known = new Map<string, FileReuse>()
  const keys = new WeakMap<FileTask, string | undefined>()
  function key(files?: FileTask) {
    if (!files) return
    if (!keys.has(files)) keys.set(files, inputMaterials(files))
    return keys.get(files)
  }
  function remember(files: FileTask | undefined, from: FileReuse) {
    const id = key(files)
    if (id && (from === 'development' || !known.has(id))) known.set(id, from)
  }
  function collect(rows: readonly Comparison[] | undefined, past = false) {
    for (const row of rows ?? []) {
      if (row.priorFileUse) remember(row.check.fileTask, row.priorFileUse)
      if (row.kind === 'development') remember(row.check.fileTask, 'development')
      else if (past || row.source === 'history' || row.review?.status === 'overlap')
        remember(row.check.fileTask, 'review')
    }
  }
  remember(run.fileTask, 'development')
  for (const attempt of run.attempts ?? []) collect(attempt.comparisons)
  for (const round of run.rounds ?? []) collect(round.comparisons, true)
  collect(run.publicObservations)
  collect(run.unmeasuredProbes)
  collect(run.comparisons)
  return {
    previous(files?: FileTask) {
      const id = key(files)
      return id ? known.get(id) : undefined
    },
    tested(files?: FileTask) { remember(files, 'reserved') },
  }
}
