import { isDeepStrictEqual } from 'node:util'
import type { Answer, Comparison, Component, Run } from '../contract.ts'
import { componentDigest } from './components.ts'
import { comparisonOutcome, sameFiles, type RepeatSummary } from './contrast-contract.ts'
import { contrastReport } from './contrast.ts'

// A repeated tool call within one session can reuse both answers. Only a new
// replay of the same parent runs both sides again. Preserve installation order.
function replayKey(run: Run) {
  if (!run.parentId || !run.reuseSkill || !(run.variant || run.omitSkill) || !run.skills?.length) return
  return JSON.stringify([
    run.projectId ?? run.id,
    run.parentId,
    run.mode,
    run.harness ?? 'codex',
    run.harnessVersion,
    run.actor,
    run.planner,
    run.modelRoute,
    run.policy,
    run.skills.map((s) => [
      s.origin?.id,
      s.origin?.version,
      s.plugin?.id,
      s.plugin?.version,
      componentDigest(s),
    ]),
  ])
}

type Repetition = { summary: RepeatSummary; conflict: boolean }

function summarize(rows: Comparison[], result: Map<Comparison, Repetition>) {
  // Use the first artifact as a lookup key, then check the complete submission.
  // Never concatenate or hash large files to count a repeat.
  const groups = new Map<string, Answer[]>()
  const identity = (row: Comparison, answer: Answer) => {
    if (!row.check.fileTask) return answer.output
    if (!answer.artifacts) return answer
    const key = answer.artifacts[Object.keys(row.check.fileTask.outputs)[0]] ?? ''
    const choices = groups.get(key) ?? []
    const same = choices.find((a) => sameFiles(a, answer))
    if (same) return same
    choices.push(answer)
    groups.set(key, choices)
    return answer
  }
  const grades = new Map<string | Answer, string>()
  const disputed = new Set<string | Answer>()
  const submitted = new Map<Comparison, (string | Answer)[]>()
  const outcomes = rows.map((row) => {
    if (row.review && !['accept', 'overlap'].includes(row.review.status)) return 'unresolved'
    const outcome = comparisonOutcome(row)
    if (outcome !== 'unresolved') {
      const pair = (['original', 'candidate'] as const).map((side) => {
        const key = identity(row, row[side]!)
        const grade = row[side === 'original' ? 'originalVerdict' : 'candidateVerdict']!.status
        if (grades.has(key) && grades.get(key) !== grade) disputed.add(key)
        grades.set(key, grade)
        return key
      })
      submitted.set(row, pair)
    }
    return outcome
  })
  const summary: RepeatSummary = {
    gain: 0,
    loss: 0,
    bothPass: 0,
    bothFail: 0,
    unresolved: 0,
    scoringConflict: disputed.size > 0,
    varied: false,
  }
  const measured = new Set<string>()
  rows.forEach((row, i) => {
    const outcome = outcomes[i]
    // Revisit earlier pairs too. A later conflicting grade affects both.
    const conflict = submitted.get(row)?.some((key) => disputed.has(key)) ?? false
    if (conflict || outcome === 'unresolved' || outcome === 'conflict') summary.unresolved++
    else {
      summary[outcome]++
      measured.add(outcome)
    }
    result.set(row, { summary, conflict })
  })
  summary.varied = measured.size > 1
}

// History may contain earlier summaries. Rebuild from raw pairs, counting each
// run ID once. Keep private rows out of discovery even when the prompt matches.
function repetitions(history: readonly Run[], current?: Run) {
  const result = new Map<Comparison, Repetition>()
  const target = current && replayKey(current)
  if (current && !target) return result
  const groups = new Map<string, Comparison[][]>()
  const runs = new Map(history.filter((run) => run.stage === 'ready').map((run) => [run.id, run]))
  if (current) runs.set(current.id, current)
  for (const run of runs.values()) {
    if (current && current.parentId !== run.parentId) continue
    const key = replayKey(run)
    if (!key || (current && key !== target)) continue
    run.comparisons?.forEach((row, index) => {
      if (!current && (row.kind === 'validation' || (row.review && row.review.status !== 'accept'))) return
      const id = key + '/' + index + '/' + row.kind
      const cases = groups.get(id) ?? []
      const group = cases.find(([first]) => isDeepStrictEqual(first.check, row.check))
      if (group) group.push(row)
      else cases.push([row])
      groups.set(id, cases)
    })
  }
  for (const cases of groups.values()) for (const rows of cases) if (rows.length > 1) summarize(rows, result)
  return result
}

export function publicRepetitions(history: readonly Run[]) {
  return repetitions(history)
}

export function replayReport(run: Run, baseline: Component[], history: readonly Run[]) {
  const rows = run.comparisons!
  const report = contrastReport(0, baseline, run.skills!, rows)
  const repeated = repetitions(history, run)
  for (const check of report.checks) {
    const item = repeated.get(rows[check.example - 1])
    if (item) check.repeats = item.summary
  }
  return report
}
