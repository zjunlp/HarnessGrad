import type { Run } from '../../contract.ts'
import { digest, taskInput } from '../execution.ts'
import { publicFiles, visibleFiles } from '../file-task.ts'
import { publicSlots } from '../public-cases.ts'
import { samePublicCase } from '../evidence-overlap.ts'
import { matchesPublicTrial, publicTrialExecutions } from '../trial-files.ts'
import { CheckIssue } from '../trials.ts'
import type { assemble } from './observations.ts'
import { checkProbeInput } from './probes-privacy.ts'

// Only an actual, verified development submission can supply files to a
// component diagnostic. A sealed check, reference answer or private case
// never becomes a test fixture just because the reviewer can read it.
export function publicScriptInputs(
  run: Run, current: () => ReturnType<typeof assemble>, sensitive: (value: unknown) => boolean,
) {
  function resolve(cite: string) {
    const state = current()
    const link = state.aliases.get(cite)
    if (!link || link.repeat) return
    const { comparison, side } = link
    const source = state.sources.get([comparison, side, 0].join('/'))
    if (!source?.verified || !source.receipt) return
    const row = run.comparisons?.[comparison - 1]
    if (!row || row.kind !== 'development' ||
        source.row.kind !== 'development' || row.source === 'history' ||
        !samePublicCase(row, source.row)) return
    const ticket = row.executionIds?.[side]
    const task = row.check.fileTask
    if (!ticket || !task || task.service || task.environment || Object.keys(task.encodings ?? {}).length) return
    const execution = publicTrialExecutions(run).find(entry => entry.id === ticket)
    const input = taskInput(row.check)
    if (!execution || !matchesPublicTrial(run, execution, row, side === 'original' ? 0 : run.selectedAttempt ?? 1) ||
        !row[side] || execution.answerDigest !== digest(row[side]) ||
        execution.input !== input || execution.input !== taskInput(source.row.check) ||
        digest(execution.receipt ?? null) !== digest(source.receipt)) return
    const files = visibleFiles(publicFiles(row.check))!
    const { inputs, outputs } = files
    if (!Object.keys(inputs).length || sensitive([inputs, outputs])) return
    try {
      checkProbeInput(run, { prompt: '', inputs, deliverables: outputs })
    } catch (e) {
      if (e instanceof CheckIssue) return
      throw e
    }
    const binding = digest([run.id, cite, ticket, source.receipt, input, row.publicCase])
    const example = publicSlots(run).find(slot => slot.row === row)?.example
    if (!example) return
    return { cite, binding, inputs, outputs, example }
  }
  function list() {
    const seen = new Set<number>()
    return current().index.list.flatMap(({ cite, comparison, source }) => {
      if (source !== 'development' || seen.has(comparison)) return []
      const files = resolve(cite)
      if (!files) return []
      seen.add(comparison)
      return [{ cite, example: files.example, inputs: Object.keys(files.inputs), outputs: files.outputs }]
    })
  }
  return { resolve, list }
}
