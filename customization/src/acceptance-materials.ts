import type { Run } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { digest } from './execution.ts'
import { deliveryPaths } from './file-contract.ts'
import { gradeFiles } from './file-task.ts'

// Only properties of the user's fixed materials can be prepared in parallel.
// No comparison with the public trials, authorization or approval is cached.
export function reservedMaterials(run: Run, space: AcceptanceSpace) {
  if (!run.validation) return []
  const set = [run.validation, ...(run.additionalValidations ?? [])]
  const revision = run.conversation?.revision ?? 1
  const snapshot = digest([run.id, revision, run.goal, run.reference, set])
  if (space.materials && space.materials.snapshot !== snapshot)
    throw new Error('预留材料或需求已变化，请在新需求版本中重新核对。')
  const items = (space.materials ??= {
    snapshot, items: set.map(({ fileTask, scoring }, i) => {
      const paths = fileTask ? deliveryPaths(fileTask) : []
      const complete = fileTask && !scoring && fileTask.reply !== 'required' &&
        !Object.keys(fileTask.encodings ?? {}).length && paths.length &&
        paths.every(p => Object.hasOwn(fileTask.outputs, p))
      const reference = complete
        ? gradeFiles({ fileTask }, { output: '', skillRead: null, artifacts: fileTask.outputs }).status
        : undefined
      return { index: i + 1, files: Object.keys(fileTask?.inputs ?? {}), paths, reference }
    }),
  }).items
  return items.map(item => ({ ...item, prompt: set[item.index - 1].prompt }))
}
