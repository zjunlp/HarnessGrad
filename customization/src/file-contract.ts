import type { FileTask } from '../contract.ts'

// Keep this projection usable in both the service and the Console.
export function deliveryPaths(task: FileTask): string[] {
  return task.deliverables ?? Object.keys(task.outputs)
}

export function replyMode(files: { outputs: string[]; reply?: FileTask['reply'] }) {
  return files.reply ?? (files.outputs.length ? 'optional' : 'required')
}

export function hasFileReference(task?: FileTask) {
  return !!task && (!!task.environment || Object.keys(task.outputs).length > 0 || !!task.service?.routes.some(r => r.expect))
}

// Carry a user's comparison settings only for paths requested by this case.
export function retainedEvaluators(rules: FileTask['evaluators'], paths: string[]) {
  if (!rules) return
  const kept = Object.entries(rules).filter(([path]) => paths.includes(path))
  if (kept.length) return Object.fromEntries(kept)
}
