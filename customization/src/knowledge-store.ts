import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contract.ts'
import type { KnowledgeItem, KnowledgeKind, KnowledgeText } from './knowledge-contract.ts'
import { cleanText, safeSummary } from './knowledge-filter.ts'
import type { Records } from './records.ts'

export class KnowledgeError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function open() {
  const dir = process.env.HG_PREVIEW_DIR
  let file = ':memory:'
  if (dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    file = join(dir, 'knowledge.sqlite')
    closeSync(openSync(file, 'a', 0o600))
    chmodSync(file, 0o600)
  }
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS entries(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, created INTEGER NOT NULL,
      version INTEGER NOT NULL, shared INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS revisions(
      id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE, version INTEGER NOT NULL,
      run TEXT NOT NULL, author TEXT NOT NULL, updated INTEGER NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, basis TEXT NOT NULL,
      PRIMARY KEY(id,version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS applications(
      id TEXT NOT NULL, version INTEGER NOT NULL, run TEXT NOT NULL,
      PRIMARY KEY(id,version,run), FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS receipts(
      fingerprint TEXT PRIMARY KEY, id TEXT NOT NULL, version INTEGER NOT NULL
    ) STRICT;
    CREATE VIEW IF NOT EXISTS history AS
      SELECT r.id, e.project AS projectId, r.run AS runId, e.kind, r.version,
        r.version=e.version AS latest, r.version=e.version AND e.shared AS shared,
        e.created AS createdAt, r.updated AS updatedAt, r.author, r.title, r.body, r.basis,
        (SELECT COUNT(*) FROM applications a WHERE a.id=r.id AND a.version=r.version) AS applications
      FROM entries e JOIN revisions r ON e.id=r.id;
  `)
  return db
}

type Change =
  { kind: KnowledgeKind; text: KnowledgeText } | { id: string; version: number; text?: KnowledgeText }
type Receipt = Pick<KnowledgeItem, 'id' | 'version'>

function missing(): never {
  throw new KnowledgeError(404, '找不到可用的条目。')
}
function latest(item: KnowledgeItem, version: number) {
  if (item.version !== version) throw new KnowledgeError(409, '版本已变化，请刷新后重新确认。')
}
function unsafe(): never {
  throw new KnowledgeError(400, '请只写脱敏后的方法、经验和依据，去掉原文、答案、验收内容与凭据。')
}

class KnowledgeStore {
  private db = open()
  private records: Records
  constructor(records: Records) {
    this.records = records
  }
  close() {
    this.db.close()
  }
  private transaction<T>(apply: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = apply()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // No project argument means the local Console user. Planner calls must always
  // bind a project supplied by the host, even for direct reads by a guessed id.
  list(project?: string, id?: string, history = false): KnowledgeItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM history
      WHERE (? OR latest) AND (? IS NULL OR id=?)
        AND (? IS NULL OR projectId=? OR shared)
      ORDER BY updatedAt DESC, id, version DESC`,
      )
      .all(Number(history), id ?? null, id ?? null, project ?? null, project ?? null)
    return rows.map(({ latest: _, shared, ...row }) => ({ ...row, shared: !!shared }) as KnowledgeItem)
  }
  read(id: string, project?: string) {
    return this.list(project, id)[0] ?? missing()
  }
  apply(run: Run, id: string, version: number) {
    return this.transaction(() => {
      const item = this.read(id, run.projectId ?? run.id)
      if (!cleanText(item)) missing()
      latest(item, version)
      if (item.kind !== 'method')
        throw new KnowledgeError(400, '只有方法 Skill 可以应用，请用 read_knowledge 查看经验。')
      this.db.prepare('INSERT OR IGNORE INTO applications VALUES(?,?,?)').run(id, version, run.id)
      return item
    })
  }
  share(id: string, version: number, shared: boolean) {
    this.transaction(() => {
      const item = this.read(id)
      latest(item, version)
      if (shared) {
        const run = this.records.get(item.runId) ?? missing()
        if (!safeSummary(item, this.records, run, true)) unsafe()
      }
      this.db.prepare('UPDATE entries SET shared=? WHERE id=?').run(Number(shared), id)
    })
  }

  change(run: Run, change: Change, author: KnowledgeItem['author']): Receipt {
    const project = run.projectId ?? run.id
    // Canonical, validated input only. Keep the receipt after deletion, without
    // preserving any original text, so a resumed turn cannot resurrect a note.
    const key =
      author === 'agent'
        ? createHash('sha256')
            .update(JSON.stringify([project, run.id, change]))
            .digest('hex')
        : undefined
    return this.transaction(() => {
      if (key) {
        const prior = this.db.prepare('SELECT id,version FROM receipts WHERE fingerprint=?').get(key)
        if (prior) return { ...prior } as Receipt
      }
      const existing = 'id' in change ? this.read(change.id, project) : undefined
      if (existing && 'version' in change) {
        if (existing.projectId !== project || (author === 'agent' && existing.author !== author)) missing()
        latest(existing, change.version)
      }
      const id = existing?.id ?? randomUUID()
      const now = Date.now()
      let version = existing?.version ?? 0
      if (change.text) {
        if (!safeSummary(change.text, this.records, run, author === 'user')) unsafe()
        version++
        if ('kind' in change) {
          this.db
            .prepare('INSERT INTO entries(id,project,kind,created,version) VALUES(?,?,?,?,?)')
            .run(id, project, change.kind, now, version)
        } else {
          this.db.prepare('UPDATE entries SET version=?, shared=0 WHERE id=?').run(version, id)
        }
        const { title, body, basis } = change.text
        this.db
          .prepare('INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?)')
          .run(id, version, run.id, author, now, title, body, basis)
      } else {
        this.db.prepare('DELETE FROM entries WHERE id=?').run(id)
      }
      if (key) this.db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(key, id, version)
      return { id, version }
    })
  }
}

const stores = new WeakMap<Records, KnowledgeStore>()
export function knowledgeStore(records: Records) {
  let store = stores.get(records)
  if (!store) {
    store = new KnowledgeStore(records)
    stores.set(records, store)
  }
  return store
}

export function closeKnowledge(records: Records) {
  stores.get(records)?.close()
  stores.delete(records)
}
