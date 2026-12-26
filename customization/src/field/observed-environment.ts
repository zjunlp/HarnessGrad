import { isUtf8 } from 'node:buffer'
import type { TaskComponentReport, TaskReport } from '../../contract.ts'
import { publicText } from '../environments/runtime-files.ts'
import { publicTaskReport } from '../task-environment-context.ts'
import { checkedRepositoryChange } from '../trial-files.ts'

// Work only from the authenticated component result. Never reopen a Git tree,
// infer the previous contents or use the answerer's account of what changed.
function actorChecks({ details, calls, offered }: TaskComponentReport) {
  const raw = details?.actorChecks
  const completed = calls.filter(c => c.tool === 'verify' && c.ok === true)
  if (!offered?.includes('verify') || !Array.isArray(raw) || !raw.length || raw.length !== completed.length) return {}
  const actorChecks = []
  for (const event of raw) {
    const { runner, state, originalEntry, sameSubmission } = event ?? {}
    if (!['python', 'node', 'unittest'].includes(runner) ||
        !['zero', 'nonzero', 'unfinished', 'unconfirmed'].includes(state) ||
        typeof originalEntry !== 'boolean' || typeof sameSubmission !== 'boolean') return {}
    actorChecks.push({ runner, state, originalEntry, sameSubmission })
  }
  return { actorChecks }
}

function repository(component: TaskComponentReport) {
  const { details } = component
  const withheld = { withheld: true as const }
  if (!details) return withheld
  const { commit, baseDigest, finalDigest, changes } = details
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
      typeof baseDigest !== 'string' || !/^[a-f0-9]{64}$/.test(baseDigest) ||
      typeof finalDigest !== 'string' || !/^[a-f0-9]{64}$/.test(finalDigest) || !Array.isArray(changes)) return withheld
  const seen = new Set<string>()
  try {
    const files = changes.map(item => {
      const { change, bytes } = checkedRepositoryChange(item)
      const { path, kind } = change
      if (!publicText(path) || seen.has(path)) throw new Error()
      seen.add(path)
      if (kind === 'delete') return { path, kind }
      if (!bytes) throw new Error()
      const info = { path, kind, mode: change.mode, sha256: change.sha256, bytes: bytes.length }
      if (!isUtf8(bytes) || bytes.includes(0)) return { ...info, binary: true }
      const text = bytes.toString('utf8')
      return publicText(text) ? { ...info, text } : { ...info, withheld: true }
    })
    return { commit, baseDigest, finalDigest, changes: files, ...actorChecks(component) }
  } catch {
    // A corrupt or protected path must not look like an empty change set.
    return withheld
  }
}

export function observedEnvironment(report: TaskReport, includeChanges: boolean) {
  return publicTaskReport(report, { review: true }).components.map((component, i) => ({
    ...component,
    ...(includeChanges && component.type === 'repository' && { repository: repository(report.components[i]) }),
  }))
}

// Evidence of a host check on a restored submission is distinct from a
// command issued by the actor. No file paths, private test IDs or data.
export function restoredChecks(report: TaskReport | undefined) {
  const rows = report?.components.flatMap(({ id, type, details }) => {
    if (type !== 'repository' || !details || !publicText(id)) return []
    const { checks, programs } = details
    if (!checks || !programs || typeof checks !== 'object' || typeof programs !== 'object') return []
    const all = checks as Record<string, number>
    const { total, executed, failed, changedEntryRuns } = programs as Record<string, number>
    if (![total, executed, failed, changedEntryRuns, all.total, all.executed, all.failed]
        .every(n => Number.isSafeInteger(n) && n >= 0) ||
        changedEntryRuns > executed || failed > executed || executed > total) return []
    const files = all.total - total
    const fileFailures = all.failed - failed
    if (files < 0 || all.executed - executed !== files || fileFailures < 0 || fileFailures > files) return []
    return [{ component: id, programs: { total, executed, failed, changedEntryRuns },
      files: { total: files, executed: files, failed: fileFailures } }]
  })
  return rows?.length ? { restoredChecks: rows } : {}
}

// Keep actual tool events, authorized readings and submissions in the first
// look. Component grades, checker counts and verdict-dependent metrics wait
// for disclosure, just like the overall grade.
export function beforeGrading(components: ReturnType<typeof observedEnvironment>) {
  return components.map(({ status, reason, checks, measurements, verifies, ...facts }) => {
    const readings = Object.entries(measurements ?? {}).filter(([key]) =>
      (facts.type === 'web' && ['requests', 'blocked'].includes(key)) ||
      (facts.type === 'simulation' && ['steps', 'limit', 'batches', 'nonzeroSteps', 'ended'].includes(key)))
    return { ...facts, ...(readings.length && { measurements: Object.fromEntries(readings) }) }
  })
}
