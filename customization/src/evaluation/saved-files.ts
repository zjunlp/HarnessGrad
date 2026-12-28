import type { Comparison, FileTask } from '../../contract.ts'
import { artifactEncoding, replyMode, submittedPaths } from '../file-contract.ts'
import type { ScoringPlan } from './types.ts'

export function gradingTargets(scoring?: ScoringPlan) {
  return scoring?.criteria.flatMap(c => [
    ...(c.path ? [c.path] : []), ...(c.contextFiles ?? []), ...(c.requiredFiles ?? []),
  ]) ?? []
}

// Select only paths recovered by this collector. Reuse the same plan across
// sides and repeats, never copy a file (or a name match) between answers.
export function collectedFiles(row: Comparison) {
  const task = row.check.fileTask!
  const collected = new Map<string, 'base64' | undefined>()
  for (const sample of [row, ...(row.repetitions ?? [])]) {
    for (const answer of [sample.original, sample.candidate]) {
      if (!answer) continue
      for (const path of submittedPaths(task, answer))
        collected.set(path, artifactEncoding(task, answer, path) ?? collected.get(path))
    }
  }
  return collected
}

// A reference has its own encoding. Inferring that encoding from an answer
// could reinterpret a textual reference such as "AAAA" as three zero bytes.
export function selectSavedFiles(
  task: FileTask, targets: Set<string>, collected: ReturnType<typeof collectedFiles>,
  references = task.outputs,
): FileTask {
  const encodings = Object.fromEntries(Object.entries(task.encodings ?? {})
    .filter(([path]) => Object.hasOwn(task.inputs, path) || targets.has(path)))
  for (const path of targets) {
    if (!Object.hasOwn(references, path) && collected.get(path) === 'base64') encodings[path] = 'base64'
  }
  const files: FileTask = { ...task, reply: replyMode(task), outputMode: 'open', deliverables: [...targets] }
  if (Object.keys(encodings).length) files.encodings = encodings
  else delete files.encodings
  return files
}
