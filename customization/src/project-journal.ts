import type { DatabaseSync } from 'node:sqlite'
import type { Inputs, Run } from '../contract.ts'
import { isMaterialGroupRevokedLive, isSharedMaterialRevoked } from './controls.ts'
import { digest } from './execution.ts'
import type { DevelopmentCaseRecord } from './material-groups.ts'
import type { Execution } from './project-contract.ts'

// Project requirements and execution receipts have a different lifetime from
// the mutable run snapshot. All writes use the transaction of the owning run.
export const projectSchema = `
  CREATE TABLE IF NOT EXISTS project_requirements (
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_by TEXT NOT NULL REFERENCES runs(id),
    body TEXT NOT NULL,
    PRIMARY KEY(project_id,revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS execution_receipts (
    id TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id),
    position INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY(run_id,id),
    UNIQUE(run_id,position)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS dispatched_executions ON execution_receipts(run_id)
    WHERE data->>'status'='running';`

export type SubmittedRequirements = Inputs & {
  sharedDevelopmentCases?: DevelopmentCaseRecord[]
}

function dbRunLookup(db: DatabaseSync) {
  const stmt = db.prepare('SELECT data FROM runs WHERE id=?')
  return {
    get(id: string): Run | undefined {
      const row = stmt.get(id)
      return row ? (JSON.parse(String(row.data)) as Run) : undefined
    },
  }
}

export function submittedRequirements(
  run: Run,
  records?: { get(id: string): Run | undefined },
): SubmittedRequirements {
  const {
    goal,
    dailyRequest,
    reference,
    policy,
    deliveryReview,
    validationPurpose,
    outboundPolicy,
    trial,
    fileTask,
    expected,
    exact,
    scoring,
  } = run
  // Reconstruct non-revoked development material groups only;
  // user_only cases stay isolated in user_verification_cases and never enter project_requirements.
  const explicitGroups: NonNullable<Inputs['materialGroups']> = []
  for (const group of run.materialGroups ?? []) {
    if (group.purpose === 'user_only' || isMaterialGroupRevokedLive(run, group.id, records)) continue
    if (group.id === 'development-inputs') {
      const extra = (run.developmentCases ?? [])
        .filter((c) => c.groupId === group.id && !c.sharedFromUserVerification)
        .map((c) => c.case)
      if (extra.length || group.allowOutboundSearch || !group.allowDistribution) {
        explicitGroups.push({
          id: group.id,
          label: group.label,
          purpose: 'development',
          allowOutboundSearch: group.allowOutboundSearch,
          allowDistribution: group.allowDistribution,
          ...(extra.length && { cases: extra }),
        })
      }
      continue
    }
    if (group.id === 'validation-cases') continue
    const cases = (run.developmentCases ?? [])
      .filter((c) => c.groupId === group.id && !c.sharedFromUserVerification)
      .map((c) => c.case)
    explicitGroups.push({
      id: group.id,
      label: group.label,
      purpose: 'development',
      mandatory: group.mandatory,
      allowOutboundSearch: group.allowOutboundSearch,
      allowDistribution: group.allowDistribution,
      cases,
    })
  }
  const devCasesInValidationGroup = isMaterialGroupRevokedLive(run, 'validation-cases', records)
    ? []
    : (run.developmentCases ?? [])
        .filter((c) => c.groupId === 'validation-cases' && !c.sharedFromUserVerification)
        .map((c) => c.case)
  // Preserve direct shared-user-verification provenance (sourceRunId, sourceGroupId, sourceCaseId)
  // and check live upstream revocation instead of collapsing into a synthetic development group.
  const sharedDevelopmentCases = (run.developmentCases ?? [])
    .filter((c) => {
      const shared = c.sharedFromUserVerification
      if (!shared) return false
      return !isSharedMaterialRevoked(
        run,
        {
          groupId: c.groupId,
          sourceRunId: shared.sourceRunId,
          sourceGroupId: shared.sourceGroupId,
        },
        records,
      )
    })
    .map((c) => structuredClone(c))
  const [defaultVal, ...defaultAdditional] = devCasesInValidationGroup
  const inferredPurpose = validationPurpose ?? (devCasesInValidationGroup.length ? 'development' : undefined)
  return {
    goal,
    ...(dailyRequest && { dailyRequest }),
    ...(run.goalAllowOutboundSearch !== undefined && { goalAllowOutboundSearch: run.goalAllowOutboundSearch }),
    reference,
    policy,
    ...(deliveryReview !== undefined && { deliveryReview }),
    ...(inferredPurpose && { validationPurpose: inferredPurpose }),
    ...(explicitGroups.length && { materialGroups: explicitGroups }),
    ...(sharedDevelopmentCases.length && { sharedDevelopmentCases }),
    ...(outboundPolicy && { outboundPolicy }),
    trial,
    fileTask,
    expected,
    exact,
    scoring,
    ...(defaultVal && { validation: defaultVal }),
    ...(defaultAdditional.length && { additionalValidations: defaultAdditional }),
  }
}

export function requirements(db: DatabaseSync, run: Run): SubmittedRequirements | undefined {
  const revision = run.conversation?.revision
  if (!revision || !run.projectId) return
  const row = db
    .prepare('SELECT body FROM project_requirements WHERE project_id=? AND revision=?')
    .get(run.projectId, revision)
  if (row) return JSON.parse(String(row.body))
}

export function keepRevision(db: DatabaseSync, previous: Run, next: Run) {
  const saved = requirements(db, previous)
  if (!saved || previous.projectId !== next.projectId) return false
  // A controlled variant changes only the installed components. The replay
  // may carry a generated input that did not appear in the user's request.
  return !!(
    next.variant ||
    next.omitSkill ||
    digest(saved) === digest(submittedRequirements(next, dbRunLookup(db)))
  )
}

export function saveRequirements(db: DatabaseSync, run: Run) {
  const revision = run.conversation?.revision
  if (!revision || !run.projectId) return
  if (requirements(db, run)) {
    const parent = run.parentId && db.prepare('SELECT data FROM runs WHERE id=?').get(run.parentId)
    if (!parent || !keepRevision(db, JSON.parse(String(parent.data)), run))
      throw new Error('需求版本已存在，请重新打开项目。')
    return
  }
  db.prepare('INSERT INTO project_requirements VALUES (?,?,?,?)').run(
    run.projectId,
    revision,
    run.id,
    JSON.stringify(submittedRequirements(run, dbRunLookup(db))),
  )
}

// Commit dispatch before the external call. Each attempt can terminalize
// once. Updating a projection can never erase or replace its prior receipt.
export function saveExecutions(db: DatabaseSync, run: Run) {
  const history = run.executionHistory
  if (!history?.length) return
  const existingRows = db
    .prepare('SELECT id, position, data FROM execution_receipts WHERE run_id=? ORDER BY position')
    .all(run.id)
  const existingById = new Map<string, { position: number; before: Execution }>()
  let nextPos = 0
  for (const row of existingRows) {
    const position = Number(row.position)
    if (position >= nextPos) nextPos = position + 1
    existingById.set(String(row.id), {
      position,
      before: JSON.parse(String(row.data)) as Execution,
    })
  }
  const historyById = new Map<string, Execution>()
  for (const ticket of history) {
    historyById.set(ticket.id, ticket)
  }
  for (const [id, { before }] of existingById) {
    if (before.status !== 'running') continue
    const ticket = historyById.get(id)
    if (
      !ticket ||
      ticket.id !== before.id ||
      (before.operationId !== undefined && ticket.operationId !== before.operationId) ||
      ticket.version !== before.version ||
      ticket.side !== before.side ||
      ticket.input !== before.input ||
      ticket.task !== before.task ||
      ticket.components !== before.components ||
      ticket.environment !== before.environment ||
      ticket.retryOf !== before.retryOf ||
      ticket.grading !== before.grading ||
      digest([ticket.dependencies]) !== digest([before.dependencies]) ||
      ticket.scope !== before.scope ||
      ticket.at !== before.at ||
      ticket.revision !== before.revision
    )
      throw new Error('执行记录与已派发任务不一致。')
    if (ticket.status === 'running') continue
    db.prepare('UPDATE execution_receipts SET data=? WHERE id=? AND run_id=?').run(
      JSON.stringify(ticket),
      ticket.id,
      run.id,
    )
  }
  const insert = db.prepare('INSERT INTO execution_receipts(id, run_id, position, data) VALUES(?,?,?,?)')
  for (const ticket of history) {
    if (existingById.has(ticket.id)) continue
    const position = nextPos++
    insert.run(ticket.id, run.id, position, JSON.stringify(ticket))
    existingById.set(ticket.id, { position, before: ticket })
  }
}

export function executions(db: DatabaseSync, id: string): Execution[] | undefined {
  const rows = db.prepare('SELECT data FROM execution_receipts WHERE run_id=? ORDER BY position').all(id)
  if (rows.length) return rows.map((row) => JSON.parse(String(row.data)))
}
