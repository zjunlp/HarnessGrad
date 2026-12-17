import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contract.ts'
import type { KnowledgeItem, RetiredKnowledge } from './knowledge-contract.ts'

// A legacy global share has no confirmed audience. Keep its evidence, but
// never turn that switch or an old script grant into permission to read.
export function accessTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS method_access(
      id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL,
      readable INTEGER NOT NULL, generation TEXT NOT NULL, tested INTEGER NOT NULL,
      PRIMARY KEY(id,version,project),
      FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS method_removed(
      id TEXT PRIMARY KEY REFERENCES entries(id), removed INTEGER NOT NULL
    ) STRICT;
    DELETE FROM method_grants WHERE project != (SELECT project FROM entries WHERE id=method_grants.id);
    UPDATE entries SET shared=0;
  `)
}

// Changing access invalidates an in-flight execution and its test gate.
// Preserve all previous observations and feedback separately.
export function resetAccess(db: DatabaseSync, item: KnowledgeItem, project: string, readable: boolean) {
  db.prepare('INSERT OR REPLACE INTO method_access VALUES(?,?,?,?,?,0)')
    .run(item.id, item.version, project, Number(readable), randomUUID())
  db.prepare('DELETE FROM method_grants WHERE id=? AND version=? AND project=?')
    .run(item.id, item.version, project)
}

export function accessGeneration(db: DatabaseSync, run: Run, id: string, version: number) {
  const row = db.prepare('SELECT generation FROM method_access WHERE id=? AND version=? AND project=?')
    .get(id, version, run.projectId ?? run.id)
  return String(row?.generation ?? '')
}

export function archiveEntry(db: DatabaseSync, id: string) {
  // Scrub every version. Keep foreign keys for per-project receipts so
  // removing one source never cascades into another project's observations.
  db.prepare('INSERT INTO method_removed VALUES(?,?)').run(id, Date.now())
  db.prepare("UPDATE revisions SET title='',body='',basis='' WHERE id=?").run(id)
  db.prepare("UPDATE method_specs SET rules='',script=NULL WHERE id=?").run(id)
  db.prepare('UPDATE entries SET shared=0 WHERE id=?').run(id)
  db.prepare('DELETE FROM method_access WHERE id=?').run(id)
  db.prepare('DELETE FROM method_reviews WHERE id=?').run(id)
  db.prepare('DELETE FROM method_grants WHERE id=?').run(id)
}

// Only the local user can view these per-project counts. Never reconstruct
// deleted content or expose the source, another project or another run ID.
export function retiredReceipts(db: DatabaseSync, run: Run): RetiredKnowledge[] {
  const project = run.projectId ?? run.id
  const rows = db.prepare(`
    WITH receipts AS (
      SELECT id,version,run,1 AS used,0 AS observed,NULL AS rating
      FROM application_context WHERE project=? GROUP BY id,version,run
      UNION ALL
      SELECT id,version,run,0,1,NULL FROM method_observations WHERE project=?
      UNION ALL
      SELECT id,version,run,0,0,result FROM method_feedback WHERE project=?
    )
    SELECT r.id,r.version,sum(used) AS applications,sum(observed) AS observations,
      sum(rating IS 'effective') AS effective,sum(rating IS 'not_applicable') AS inapplicable,
      max(CASE WHEN run=? THEN rating END) AS current
    FROM receipts r JOIN entries e ON r.id=e.id
    LEFT JOIN method_access a ON a.id=r.id AND a.version=r.version AND a.project=?
    WHERE EXISTS (SELECT 1 FROM method_removed d WHERE d.id=r.id)
      OR (e.project!=? AND (e.version!=r.version OR coalesce(a.readable,0)=0))
    GROUP BY r.id,r.version ORDER BY r.id,r.version DESC
  `).all(project, project, project, run.id, project, project)
  return rows.map((row) => ({
    id: String(row.id),
    version: Number(row.version),
    applications: Number(row.applications),
    observations: Number(row.observations),
    feedback: {
      effective: Number(row.effective),
      notApplicable: Number(row.inapplicable),
      ...(row.current === 'effective' || row.current === 'not_applicable' ? { current: row.current } : {}),
    },
  }))
}
