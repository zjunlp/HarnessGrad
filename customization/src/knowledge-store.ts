import { initializeStore } from './store-schema.ts'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contract.ts'
import type { KnowledgeFeedback, KnowledgeItem, KnowledgeKind, KnowledgeText } from './knowledge-contract.ts'
import { cleanText, safeSummary, visibleText } from './knowledge-filter.ts'
import { evaluator } from './knowledge-evidence.ts'
import { accessGeneration, accessTables, archiveEntry, resetAccess, retiredReceipts } from './knowledge-access.ts'
import { evidenceTables, methodTables, observe, rules, state, type Observation } from './knowledge-state.ts'
import {
  isMaterialGroupRevokedLive,
  isRootDevelopmentRevoked,
  isSnapshotArchived,
  resolveRunAuthority,
} from './controls.ts'
import type { Records } from './records.ts'

export class KnowledgeError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const provenanceTable = `
    CREATE TABLE IF NOT EXISTS method_provenance(
      id TEXT NOT NULL, version INTEGER NOT NULL,
      outbound_restricted INTEGER NOT NULL DEFAULT 0,
      trial_only INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(id,version),
      FOREIGN KEY(id,version) REFERENCES revisions(id,version) ON DELETE CASCADE
    ) STRICT;
  `

function open() {
  const dir = process.env.HG_CUSTOMIZATION_DIR
  let file = ':memory:'
  if (dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    file = join(dir, 'knowledge.sqlite')
    closeSync(openSync(file, 'a', 0o600))
    chmodSync(file, 0o600)
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    PRAGMA busy_timeout=5000;`)
    initializeStore(db, 'knowledge', `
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
    ${methodTables}
    ${evidenceTables}
    CREATE TABLE application_context(
      id TEXT NOT NULL, version INTEGER NOT NULL, run TEXT NOT NULL, project TEXT NOT NULL, rules TEXT NOT NULL,
      PRIMARY KEY(id,version,run,project,rules),
      FOREIGN KEY(id,version,run) REFERENCES applications(id,version,run) ON DELETE CASCADE
    ) STRICT;
    ${accessTables}
    ${provenanceTable}
    `)
    db.exec(provenanceTable)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

function runKnowledgeRestrictions(run: Run, records: Records) {
  const live = records.get(run.id) ?? run
  const auth = resolveRunAuthority(live, records)
  const rootRevoked =
    isRootDevelopmentRevoked(live) ||
    isMaterialGroupRevokedLive(live, 'development-inputs', records)
  return {
    outboundRestricted: auth.outboundRestricted,
    trialOnly: Boolean(live.trialOnly || auth.distributionRestrictions.length > 0),
    revoked: rootRevoked || auth.revokedBlocks.length > 0,
  }
}

function compatibleKnowledge(
  item: KnowledgeItem,
  source: Run | undefined,
  scope: Run,
  records: Records,
) {
  if (!source || isSnapshotArchived(source)) return false
  const src = runKnowledgeRestrictions(source, records)
  if (src.revoked) return false
  const target = runKnowledgeRestrictions(scope, records)
  const itemRestricted = Boolean(item.outboundRestricted || src.outboundRestricted)
  const itemTrialOnly = Boolean(item.trialOnly || src.trialOnly)
  if (itemRestricted && !target.outboundRestricted) return false
  if (itemTrialOnly && !target.trialOnly) return false
  return true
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

  rootRevoked(run: Run) {
    const live = this.records.get(run.id) ?? run
    return (
      isRootDevelopmentRevoked(live) ||
      isMaterialGroupRevokedLive(live, 'development-inputs', this.records)
    )
  }

  // Console has a local-user view without a scope. The planner always binds
  // the host run, including for direct lookups and before every script call.
  list(scope?: Run, id?: string, history = false): KnowledgeItem[] {
    const project = scope && (scope.projectId ?? scope.id)
    const rows = this.db
      .prepare(
        `SELECT * FROM history
      WHERE (? OR latest) AND (? IS NULL OR id=?)
        AND NOT EXISTS (SELECT 1 FROM method_removed d WHERE d.id=history.id)
        AND (? IS NULL OR projectId=? OR (latest AND EXISTS (
          SELECT 1 FROM method_access a WHERE a.id=history.id AND a.version=history.version
            AND a.project=? AND a.readable=1)))
      ORDER BY updatedAt DESC, id, version DESC`,
      )
      .all(Number(history), id ?? null, id ?? null, project ?? null, project ?? null, project ?? null)
    const projects = scope ? [] : this.records.list()
    const contexts = new Map<string, string>()
    const items: KnowledgeItem[] = []
    for (const { latest: _, shared, ...row } of rows) {
      const item = { ...row, shared: !!shared } as KnowledgeItem
      const source = this.records.get(item.runId)
      const prov = this.db
        .prepare('SELECT outbound_restricted, trial_only FROM method_provenance WHERE id=? AND version=?')
        .get(item.id, item.version)
      const srcRestrictions = source ? runKnowledgeRestrictions(source, this.records) : undefined
      if (prov?.outbound_restricted || srcRestrictions?.outboundRestricted) item.outboundRestricted = true
      if (prov?.trial_only || srcRestrictions?.trialOnly) item.trialOnly = true
      if (scope && !compatibleKnowledge(item, source, scope, this.records)) continue
      const target = scope ? undefined : projects.find((run) => (run.projectId ?? run.id) === item.projectId)
      const current = scope ?? this.records.get(target?.id ?? item.runId)
      if (current && !contexts.has(current.id)) contexts.set(current.id, rules(current, this.records))
      if (!scope || project === item.projectId) {
        item.sharedWith = this.db.prepare(
          'SELECT project FROM method_access WHERE id=? AND version=? AND readable=1 ORDER BY project',
        ).all(item.id, item.version).map((row) => String(row.project))
        item.agentCanDelete = item.author === 'agent' && !this.db.prepare(`
          SELECT 1 FROM method_access WHERE id=? AND project!=?
          UNION ALL SELECT 1 FROM method_feedback WHERE id=?
          UNION ALL SELECT 1 FROM application_context WHERE id=? AND project!=?
          UNION ALL SELECT 1 FROM method_observations WHERE id=? AND project!=? LIMIT 1
        `).get(item.id, item.projectId, item.id, item.id, item.projectId, item.id, item.projectId)
      }
      items.push(state(this.db, item, current, source, current && contexts.get(current.id)))
    }
    return items
  }
  read(id: string, scope?: Run) {
    return this.list(scope, id)[0] ?? missing()
  }

  private unavailableReason(item: KnowledgeItem, scope?: Run): string | undefined {
    const source = this.records.get(item.runId)
    if (!source || (source.projectId ?? source.id) !== item.projectId) {
      return '原件来源运行已不可用，无法重新核验授权，未恢复旧权限。'
    }
    if (isSnapshotArchived(source)) {
      return '原件来源运行属于历史快照归档，无法重新核验当前授权，未恢复旧权限。'
    }
    const src = runKnowledgeRestrictions(source, this.records)
    if (src.revoked) {
      return '原件来源运行的材料授权已被撤回，无法重新核验，未恢复旧权限。'
    }
    if (scope && !compatibleKnowledge(item, source, scope, this.records)) {
      return '来源运行的外发或试验限制与当前任务不兼容，未恢复旧权限。'
    }
    return undefined
  }

  // Enforce real credential hygiene and live source-run authorization without
  // censoring ordinary prose or restoring revoked/unavailable permissions.
  projectText(run: Run) {
    return visibleText([run], this.records)
  }
  visibility(scope?: Run) {
    return (item: KnowledgeItem) => {
      if (!cleanText(item)) return false
      if (this.unavailableReason(item, scope)) return false
      return true
    }
  }

  // Relations use only the latest visible items, never archived, revoked, or credential-bearing text.
  // The Console retains masked/unavailable rows for management with explicit reasons. Agent tools omit them.
  catalog(scope?: Run, id?: string, history = false): KnowledgeItem[] {
    const latest = this.list(scope)
    const visible = this.visibility(scope)
    const allowed = new Set(latest.filter(visible))
    const summarize = evaluator(this.db, this.records, [...allowed], scope)
    const rows = history ? this.list(scope, id, true) : id ? latest.filter((row) => row.id === id) : latest
    return rows.map((item) => {
      if (history ? visible(item) : allowed.has(item)) return summarize(item)
      const reason = this.unavailableReason(item, scope)
      if (reason) {
        return {
          ...item,
          state: 'inactive' as const,
          title: '来源已失效或已撤权（不可复核）',
          body: '',
          basis: reason,
          script: undefined,
          authorized: false,
          applications: 0,
          lastTest: undefined,
          lastUse: undefined,
        }
      }
      return {
        ...item,
        title: '已隐藏敏感内容',
        body: '',
        basis: '',
        script: undefined,
        applications: 0,
        lastTest: undefined,
        lastUse: undefined,
      }
    })
  }

  retired(run: Run) {
    return retiredReceipts(this.db, run)
  }

  feedback(run: Run, id: string, version: number, result: KnowledgeFeedback | 'clear') {
    this.transaction(() => {
      const project = run.projectId ?? run.id
      // A user can withdraw their own rating even after the source disappears.
      if (result === 'clear' && this.db
        .prepare('DELETE FROM method_feedback WHERE id=? AND version=? AND project=? AND run=?')
        .run(id, version, project, run.id).changes) return
      const item = this.read(id, run)
      latest(item, version)
      if (!this.visibility(run)(item)) missing()
      if (result !== 'clear') {
        this.db
          .prepare('INSERT OR REPLACE INTO method_feedback VALUES(?,?,?,?,?)')
          .run(id, version, project, run.id, result)
      }
    })
  }

  private usable(run: Run, id: string, version: number) {
    const item = this.read(id, run)
    if (!this.visibility(run)(item)) {
      const reason = this.unavailableReason(item, run)
      if (reason) throw new KnowledgeError(409, reason)
      missing()
    }
    latest(item, version)
    if (item.state !== 'active') throw new KnowledgeError(409, '此条目已失效或规则已更改，请用户重新确认。')
    return item
  }

  ready(run: Run, id: string, version: number, testing = false) {
    const item = this.usable(run, id, version)
    if (item.kind !== 'method') throw new KnowledgeError(400, '只有方法 Skill 可以试用或应用。')
    if (testing && !item.script) throw new KnowledgeError(400, '此方法没有可试用的脚本。')
    if (item.script && !item.authorized) throw new KnowledgeError(403, '当前项目尚未获准执行这个版本的脚本。')
    if (!testing && item.script && item.lastTest?.result !== 'pass')
      throw new KnowledgeError(409, '请先用 test_method 在本项目试用当前版本，核对结果后再应用。')
    return item
  }

  private reference(run: Run, id: string, version: number) {
    this.db.prepare('INSERT OR IGNORE INTO applications VALUES(?,?,?)').run(id, version, run.id)
    this.db
      .prepare('INSERT OR IGNORE INTO application_context VALUES(?,?,?,?,?)')
      .run(id, version, run.id, run.projectId ?? run.id, rules(run, this.records))
  }

  citeExperience(run: Run, id: string, version: number) {
    this.transaction(() => {
      const item = this.usable(run, id, version)
      if (item.kind !== 'experience') throw new KnowledgeError(400, '仅可引用经验。方法请用 apply_method。')
      this.reference(run, id, version)
    })
  }

  // The asynchronous sandbox runs outside the transaction. Recheck all
  // permissions and the exact version before releasing output or noting a use.
  generation(run: Run, id: string, version: number) {
    return accessGeneration(this.db, run, id, version)
  }
  finish(run: Run, id: string, version: number, result?: Observation, generation?: string) {
    return this.transaction(() => {
      const item = this.ready(run, id, version, result?.operation === 'test')
      if (generation !== undefined && generation !== this.generation(run, id, version))
        throw new KnowledgeError(409, '执行期间授权发生变更，请重新试用。')
      if (result?.operation === 'test')
        this.db.prepare('UPDATE method_access SET tested=1 WHERE id=? AND version=? AND project=?')
          .run(id, version, run.projectId ?? run.id)
      if (result) observe(this.db, run, item, result, generation)
      if (item.script ? result?.operation === 'apply' && result.result === 'completed' : !result)
        this.reference(run, id, version)
      return item
    })
  }

  control(run: Run, id: string, version: number, action: 'authorize' | 'review', enabled: boolean) {
    this.transaction(() => {
      const item = this.read(id, run)
      const project = run.projectId ?? run.id
      latest(item, version)
      if (enabled && !this.visibility(run)(item)) {
        const reason = this.unavailableReason(item, run)
        if (reason) throw new KnowledgeError(409, reason)
        unsafe()
      }
      if (action === 'authorize') {
        if (!item.script) throw new KnowledgeError(400, '此条目没有脚本。')
        if (enabled && item.state !== 'active') throw new KnowledgeError(409, '请先确认当前规则适用。')
        if (!enabled) resetAccess(this.db, item, project, project !== item.projectId)
        this.db
          .prepare('INSERT OR REPLACE INTO method_grants VALUES(?,?,?,?)')
          .run(id, version, project, Number(enabled))
      } else {
        const context = rules(run, this.records)
        if (enabled && item.appliesTo !== 'general' && !context)
          throw new KnowledgeError(409, '当前候选的引用资料缺失或不一致，请先核对引用。')
        this.db
          .prepare('INSERT OR REPLACE INTO method_reviews VALUES(?,?,?,?,?,?,?)')
          .run(id, version, project, run.id, context, Number(enabled), Date.now())
        if (!enabled) {
          if (item.projectId === project) this.unshare(item)
          if (item.script) {
            resetAccess(this.db, item, project, project !== item.projectId)
            // Local scripts default to authorized. Do not lift a user's ban.
            if (project === item.projectId && !item.authorized)
              this.db.prepare('INSERT INTO method_grants VALUES(?,?,?,0)').run(id, version, project)
          }
        }
      }
    })
  }
  private unshare(item: KnowledgeItem) {
    for (const target of item.sharedWith ?? []) resetAccess(this.db, item, target, false)
    this.db.prepare('UPDATE entries SET shared=0 WHERE id=?').run(item.id)
  }
  share(id: string, version: number, shared: boolean, targetProjectId: string) {
    this.transaction(() => {
      const item = this.read(id)
      latest(item, version)
      if (!targetProjectId || targetProjectId === item.projectId)
        throw new KnowledgeError(400, '请选择另一个项目。')
      const targets = new Set(item.sharedWith)
      if (shared) {
        const targetSummaries = this.records.list().filter((row) => (row.projectId ?? row.id) === targetProjectId)
        if (!targetSummaries.length) throw new KnowledgeError(404, '未找到目标项目。')
        const targetRuns = targetSummaries
          .map((row) => this.records.get(row.id))
          .filter((r): r is Run => Boolean(r && !isSnapshotArchived(r)))
        if (!targetRuns.length)
          throw new KnowledgeError(409, '目标项目仅包含历史快照归档，不能创建共享授权。')
        const run = this.records.get(item.runId) ?? missing()
        if (isSnapshotArchived(run))
          throw new KnowledgeError(409, '来源运行属于历史快照归档，不能自动共享。')
        const src = runKnowledgeRestrictions(run, this.records)
        if (src.revoked)
          throw new KnowledgeError(409, '来源运行的材料授权已被撤回，不能跨项目共享该知识条目。')
        if (item.trialOnly || src.trialOnly)
          throw new KnowledgeError(409, '仅限内部试验的知识条目不能跨项目共享。')
        if (
          (item.outboundRestricted || src.outboundRestricted) &&
          targetRuns.some((target) => !runKnowledgeRestrictions(target, this.records).outboundRestricted)
        )
          throw new KnowledgeError(409, '包含禁止外发检索材料来源的知识条目不能共享给未受限的目标项目。')
        if (item.state !== 'active') throw new KnowledgeError(409, '请先确认此条目对当前规则仍然适用。')
        if (!safeSummary(item, this.records, run, true)) unsafe()
      }
      if (targets.has(targetProjectId) === shared) return
      resetAccess(this.db, item, targetProjectId, shared)
      if (shared) targets.add(targetProjectId)
      else targets.delete(targetProjectId)
      this.db.prepare('UPDATE entries SET shared=? WHERE id=?').run(Number(targets.size > 0), id)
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
      const existing =
        'id' in change
          ? !change.text && author === 'user'
            ? this.read(change.id)
            : this.read(change.id, run)
          : undefined
      if (existing && 'version' in change) {
        if (
          existing.projectId !== project ||
          (author === 'agent' &&
            (existing.author !== author || existing.state !== 'active' || !this.visibility(run)(existing)))
        )
          missing()
        latest(existing, change.version)
        if (!change.text && author === 'agent' && !existing.agentCanDelete)
          throw new KnowledgeError(409, '涉及共享或用户反馈，请由用户管理删除。')
      }
      const id = existing?.id ?? randomUUID()
      const now = Date.now()
      let version = existing?.version ?? 0
      if (change.text) {
        if (author === 'agent' && isSnapshotArchived(this.records.get(run.id) ?? run))
          throw new KnowledgeError(409, '历史快照归档不能写入新知识条目。')
        if (change.text.script && ('kind' in change ? change.kind : existing?.kind) !== 'method')
          throw new KnowledgeError(400, '只有方法 Skill 能附带脚本。')
        if (!safeSummary(change.text, this.records, run, author === 'user')) unsafe()
        version++
        if ('kind' in change) {
          this.db
            .prepare('INSERT INTO entries(id,project,kind,created,version) VALUES(?,?,?,?,?)')
            .run(id, project, change.kind, now, version)
        } else {
          this.unshare(existing ?? missing())
          this.db.prepare('UPDATE entries SET version=?, shared=0 WHERE id=?').run(version, id)
        }
        const { title, body, basis } = change.text
        this.db
          .prepare('INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?)')
          .run(id, version, run.id, author, now, title, body, basis)
        this.db
          .prepare('INSERT INTO method_specs VALUES(?,?,?,?,?)')
          .run(id, version, change.text.appliesTo ?? 'rules', rules(run, this.records), change.text.script ?? null)
        const prov = runKnowledgeRestrictions(run, this.records)
        this.db
          .prepare('INSERT OR REPLACE INTO method_provenance VALUES(?,?,?,?)')
          .run(id, version, Number(prov.outboundRestricted), Number(prov.trialOnly))
      } else {
        archiveEntry(this.db, id)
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
