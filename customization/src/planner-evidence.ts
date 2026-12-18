import { hash } from 'node:crypto'
import type { Run } from '../contract.ts'
import { visibleText } from './knowledge-filter.ts'
import { modelJSON, privateContent } from './planner-data.ts'
import type { Observation } from './planner-journal.ts'
import type { Records } from './records.ts'
import { researchSecret } from './research-privacy.ts'
import type { SessionInput } from './session-tools.ts'
import { publicOperationIds } from './trial-control.ts'
import { publicTrialExecutions, publicTrialSubmission } from './trial-files.ts'

// Only author observations with a durable public source. Shared knowledge,
// catalog entries, private proofs and notices have their own access lifetimes.
const publicTools = new Set([
  'prepare_trial', 'propose_candidate', 'check_candidate', 'add_probe', 'compare_variant', 'compare_without',
  'inspect_trial_execution', 'diagnose_trial', 'probe_candidate_script', 'review_implementation', 'analyze_python',
  'inspect_trial_job', 'wait_trial_job', 'cancel_trial_job', 'read_candidate',
])

// A result may identify several executions, including nested job results.
// Answer.executions also contains component calls without receipt IDs.
function permittedExecutions(value: unknown, permitted: Set<string>, strings: string[]): boolean {
  if (typeof value === 'string' && value.trim()) strings.push(value)
  if (!value || typeof value !== 'object') return true
  return Object.entries(value).every(([key, item]) => {
    if ((key === 'execution' || key === 'retryOf') && typeof item === 'string') return permitted.has(item)
    if (key === 'executions' && Array.isArray(item)) {
      for (const row of item) {
        const id = typeof row === 'string' ? row : row?.id
        if (typeof id === 'string' && !permitted.has(id)) return false
      }
    }
    if (key === 'executionIds' && item && typeof item === 'object' &&
        Object.values(item).some(id => typeof id === 'string' && !permitted.has(id))) return false
    return permittedExecutions(item, permitted, strings)
  })
}

// Unlike a checkpoint, this key must survive new operations and candidate
// switches during the same public round. It is never provided by the worker.
export function authorEvidence(run: Run, records: Records, input: SessionInput) {
  const { id, projectId, parentId, modelRoute } = run
  const revision = run.conversation?.revision ?? 1
  const round = run.rounds?.length ?? 0
  const { baseUrl, model, wireApi, thinkingLevel } = input.model
  const scope = hash('sha256', JSON.stringify([
    'author-v1', projectId ?? id, id, parentId, revision, round, modelRoute, baseUrl, model, wireApi, thinkingLevel,
  ]))
  const current = () =>
    run.id === id && run.projectId === projectId && run.parentId === parentId && run.modelRoute === modelRoute &&
    (run.conversation?.revision ?? 1) === revision && (run.rounds?.length ?? 0) === round &&
    !run.conversation?.nextRunId && !input.signal.aborted && !input.isDone()
  const journal = records.plannerJournal(id, scope)
  return {
    journal,
    current,
    eligible: (tool: string) => publicTools.has(tool),
    // Rebuild exclusions for each lookup, once per page of history. A later
    // reservation in this project can make a previously public text private.
    check() {
      const tools = new Set(input.tools.map(t => t.name))
      const receipts = publicTrialExecutions(run)
      const executions = new Set(receipts.map(e => e.id))
      let visible: ReturnType<typeof visibleText> | undefined
      return ({ tool, body }: Observation) => {
        if (!publicTools.has(tool) || !tools.has(tool) || !current()) return false
        try {
          const value = JSON.parse(body)
          // Check unescaped strings as well as JSON field names. A quote or
          // newline in a reserved prompt must not defeat the comparison.
          const strings: string[] = []
          if (modelJSON(value) !== body || privateContent(value, input.model.apiKey) ||
              researchSecret(value) || !permittedExecutions(value, executions, strings)) return false
          // File and diagnostic reads require the original public submission,
          // even if a receipt with the same ID still survives an edit.
          const submitted = tool === 'inspect_trial_execution' && (
            value?.file || (value?.artifacts && !Array.isArray(value.artifacts)) ||
            value?.submission === 'verified' || value?.operationSource === 'submission'
          )
          if (value?.execution && (tool === 'diagnose_trial' || submitted)) {
            const receipt = receipts.find(item => item.id === value.execution)
            if (!receipt || !publicTrialSubmission(run, receipt)) return false
          }
          if (tool === 'inspect_trial_execution' && value?.operationSource === 'activity') {
            const span = receipts.find(item => item.id === value.execution)?.operationId
            if (!span || !publicOperationIds(run, receipts).has(span)) return false
          }
          visible ??= visibleText([run], records)
          return !!visible(body) && (!strings.length || !!visible(strings.join(' ')))
        } catch {
          return false
        }
      }
    },
  }
}

export type AuthorEvidence = ReturnType<typeof authorEvidence>
