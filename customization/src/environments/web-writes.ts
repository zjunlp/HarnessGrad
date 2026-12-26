import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TaskReport } from '../../contract.ts'
import type { ComponentContext } from './component.ts'
import { EnvironmentIntegrityError, EnvironmentPending } from './protocol.ts'
import { encode, EnvironmentStore, sha256 } from './store.ts'

// One private journal per service root, shared across profiles, projects,
// processes and restarts. Retain the intent even if the attempt never seals.
// An existing environment journal also participates in ordinary backups.
function journal<T>(root: string, work: (db: DatabaseSync) => T) {
  const store = new EnvironmentStore(root, 'managed-web-write-journal-v1')
  try {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS web_writes(
        id TEXT PRIMARY KEY, resource TEXT NOT NULL, owner TEXT NOT NULL,
        opened INTEGER NOT NULL, resolved INTEGER, resolution TEXT,
        guarantee TEXT, reset_required INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS pending_web_write ON web_writes(resource) WHERE resolved IS NULL;
    `)
    return store.transaction(() => work(store.db))
  } finally {
    store.db.close()
  }
}

export type ReplaySafety = 'isolated' | 'reset' | 'idempotent'
export type WebResolution = 'reset' | 'rejected' | 'confirmed'
export function pendingWebWrites(root: string, site?: { origin: string; username?: string }) {
  const resource = site && sha256(encode([new URL(site.origin).origin, site.username ?? null]))
  return journal(root, db => db.prepare(
    'SELECT id, resource, owner, opened, reset_required FROM web_writes WHERE resolved IS NULL ORDER BY opened',
  ).all().filter(row => !resource || row.resource === resource).map(row => ({
    id: String(row.id), resource: String(row.resource), owner: String(row.owner), opened: Number(row.opened), resetRequired: !!row.reset_required,
  })))
}

function settle(root: string, id: string, resolution: string) {
  return journal(root, db => {
    const active = db.prepare('SELECT guarantee, reset_required FROM web_writes WHERE id=? AND resolved IS NULL').get(id)
    if (!active) throw new EnvironmentIntegrityError()
    if (!active.guarantee && (resolution === 'operator:confirmed' || resolution === 'session:confirmed')) {
      db.prepare('UPDATE web_writes SET reset_required=1, resolution=? WHERE id=?').run(resolution, id)
      return 'reset_required' as const
    }
    if (active.reset_required && resolution !== 'operator:reset')
      throw new EnvironmentPending('该账号已有确认写入，须先重置业务数据。')
    const updated = db.prepare(
      'UPDATE web_writes SET resolved=?, resolution=? WHERE id=? AND resolved IS NULL',
    ).run(Date.now(), resolution, id)
    if (!updated.changes) throw new EnvironmentIntegrityError()
    return 'resolved' as const
  })
}

// For the trusted operator only, after stopping the affected jobs and checking
// the remote ledger or restoring a fresh tenant. Never exposed to task tools.
// The exact intent ID prevents a stale decision clearing a subsequent write.
export function reconcileWebWrite(root: string, id: string, resolution: WebResolution) {
  if (!['reset', 'rejected', 'confirmed'].includes(resolution)) throw new EnvironmentIntegrityError()
  return settle(root, id, 'operator:' + resolution)
}

// A sealed baseline can outlive its session. Check the original intent
// before dispatching a paired answer, including on resume after a crash.
export function checkPairWrites(root: string, projectId: string, operationId?: string, report?: TaskReport) {
  const waiting = report?.components.filter(c => c.type === 'web' && (c.details?.writePending === true || c.details?.resetRequired === true))
  if (!waiting?.length) return
  if (!operationId) throw new EnvironmentIntegrityError()
  const owners = new Set(waiting.map(c => sha256(encode([projectId, operationId, c.id]))))
  const blocked = journal(root, db => {
    const find = db.prepare('SELECT resolved FROM web_writes WHERE owner=? ORDER BY opened DESC LIMIT 1')
    return [...owners].some(owner => find.get(owner)?.resolved == null)
  })
  if (blocked)
    throw new EnvironmentPending('原版的业务写入尚待核实或重置，已暂停配对。请管理员核对回执或重置测试数据。')
}

export function webWriteGuard(
  attempt: Pick<ComponentContext, 'root' | 'projectId' | 'operationId' | 'id'>, origin: string, username?: string,
  replaySafety?: ReplaySafety,
) {
  const { root } = attempt
  const resource = sha256(encode([origin, username ?? null]))
  const owner = sha256(encode([attempt.projectId, attempt.operationId, attempt.id]))
  const pending = () => new EnvironmentPending('同一业务站点及账号有未核实或未重置的写入。已阻止再次派发，请管理员核对回执或重置测试数据。')
  let id: string | undefined
  let resetRequired = false
  return {
    // Check before sign-in. The second atomic check at the write boundary
    // covers two actors which began with an empty journal.
    check() {
      if (journal(root, db => db.prepare(
        'SELECT id FROM web_writes WHERE resource=? AND resolved IS NULL',
      ).get(resource))) throw pending()
    },
    begin() {
      const ticket = id ?? randomUUID()
      journal(root, db => {
        const active = db.prepare('SELECT id FROM web_writes WHERE resource=? AND resolved IS NULL').get(resource)
        if (active?.id !== id) throw pending()
        if (!active) db.prepare('INSERT INTO web_writes(id,resource,owner,opened,guarantee) VALUES(?,?,?,?,?)')
          .run(ticket, resource, owner, Date.now(), replaySafety ?? null)
      })
      id = ticket
    },
    // Confirmation establishes what happened. Only a separate operator
    // guarantee or a later explicit reset establishes safe cross-session reuse.
    confirm() {
      if (id && !replaySafety && !resetRequired)
        resetRequired = settle(root, id, 'session:confirmed') === 'reset_required'
    },
    get resetRequired() { return resetRequired },
    complete() {
      if (id && !resetRequired) settle(root, id, 'session:resolved')
      id = undefined
    },
  }
}
