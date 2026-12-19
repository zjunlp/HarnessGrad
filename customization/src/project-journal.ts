import type { DatabaseSync } from 'node:sqlite'
import type { Inputs, Run } from '../contract.ts'
import { digest } from './execution.ts'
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

export function submittedRequirements(run: Run): Inputs {
  const {
    goal,
    reference,
    policy,
    trial,
    fileTask,
    expected,
    exact,
    scoring,
    validation,
    additionalValidations,
  } = run
  return {
    goal,
    reference,
    policy,
    trial,
    fileTask,
    expected,
    exact,
    scoring,
    validation,
    additionalValidations,
  }
}

export function requirements(db: DatabaseSync, run: Run): Inputs | undefined {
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
  return !!(next.variant || next.omitSkill || digest(saved) === digest(submittedRequirements(next)))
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
    JSON.stringify(submittedRequirements(run)),
  )
}

// Commit dispatch before the external call. Each attempt can terminalize
// once. Updating a projection can never erase or replace its prior receipt.
export function saveExecutions(db: DatabaseSync, run: Run) {
  const history = run.executionHistory
  if (!history?.length) return
  const pending = db
    .prepare(
      `SELECT position, data FROM execution_receipts
    WHERE run_id=? AND data->>'status'='running'`,
    )
    .all(run.id)
  const last = db.prepare('SELECT max(position) AS pos FROM execution_receipts WHERE run_id=?').get(run.id)
  const offset = Number(last?.pos ?? -1) + 1
  for (const row of pending) {
    const ticket = history[Number(row.position)]
    const before = JSON.parse(String(row.data)) as Execution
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
  for (let position = offset; position < history.length; position++) {
    const ticket = history[position]
    db.prepare('INSERT INTO execution_receipts VALUES(?,?,?,?)').run(
      ticket.id,
      run.id,
      position,
      JSON.stringify(ticket),
    )
  }
}

export function executions(db: DatabaseSync, id: string): Execution[] | undefined {
  const rows = db.prepare('SELECT data FROM execution_receipts WHERE run_id=? ORDER BY position').all(id)
  if (rows.length) return rows.map((row) => JSON.parse(String(row.data)))
}
