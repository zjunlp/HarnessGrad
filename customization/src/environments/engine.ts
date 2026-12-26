import { randomUUID } from 'node:crypto'
import {
  EnvironmentIntegrityError, EnvironmentPending,
  type EnvironmentEvent, type EvidenceManifest, type InstanceRequest,
  type LeaseRef, type Manifest, type OperationStatus, type SealReceipt,
  type SessionRef, type StopReason,
} from './protocol.ts'
import { EnvironmentStore, encode, requireId, sha256 } from './store.ts'

interface Entry extends OperationStatus {
  manifest: Manifest
  tokenDigest?: string
  expiresAt?: number
  eventCount: number
  historyDigest: string
  externalCleanup?: boolean
}

export function requestIdentity(project: string, request: InstanceRequest) {
  const { manifest, version, attemptId, executionIdentity } = request
  const initialDigest = sha256(encode(request.initial))
  const requestDigest = sha256(encode({
    project, attemptId, version, manifest, initialDigest, executionIdentity,
    externalCleanup: !!request.externalCleanup,
  }))
  return { initialDigest, requestDigest }
}

function ref(row: Entry): SessionRef {
  if (!row.sessionId) throw new EnvironmentPending()
  const { operationId, attemptId, version, requestDigest, sessionId } = row
  return { operationId, attemptId, version, requestDigest, sessionId }
}

function append(previous: string, event: EnvironmentEvent) {
  return sha256(encode([previous, event]))
}

function checkLease(row: Entry, lease: LeaseRef) {
  if (row.seal || row.generation !== lease.generation || row.tokenDigest !== sha256(lease.token) ||
      row.expiresAt !== lease.expiresAt || (lease.expiresAt !== undefined && lease.expiresAt <= Date.now()))
    throw new Error('环境授权已过期、被接管或已封存。')
}

export interface SealOptions {
  unresolved?: readonly string[]
  gaps?: readonly number[]
  usage?: Record<string, number>
}
export type Cleanup = (session: SessionRef) => undefined

export class EnvironmentEngine {
  readonly #store: EnvironmentStore

  constructor(root: string, projectId: string, options?: { readOnly?: boolean }) {
    this.#store = new EnvironmentStore(root, projectId, options)
  }

  dispose() {
    this.#store.db.close()
  }

  #read(operationId: string) {
    requireId(operationId)
    const row = this.#store.db.prepare('SELECT record FROM operations WHERE id=?').get(operationId)
    if (!row) return undefined
    const record = JSON.parse(String(row.record)) as Entry
    if (record.operationId !== operationId) throw new EnvironmentIntegrityError()
    return record
  }

  #update<T>(id: string, work: (row: Entry) => T) {
    return this.#store.transaction(() => {
      const row = this.#read(id)
      if (!row) throw new EnvironmentPending()
      const before = encode(row)
      const value = work(row)
      const after = encode(row)
      if (before !== after) this.#store.db.prepare('UPDATE operations SET record=? WHERE id=?').run(after, id)
      return value
    })
  }

  lookup(operationId: string): OperationStatus | undefined {
    const row = this.#read(operationId)
    if (!row) return undefined
    if (row.seal) this.#verified(row, row.seal)
    const { manifest, tokenDigest, expiresAt, eventCount, historyDigest, externalCleanup, ...status } = row
    return status
  }

  // This commit is intentionally separate from create. A provider accepting
  // the operation and losing the response must be recoverable by operation ID.
  reserve(operationId: string, request: InstanceRequest) {
    const { manifest, version, attemptId } = request
    for (const id of [operationId, attemptId, version, manifest.id, manifest.version]) requireId(id)
    const { initialDigest, requestDigest } = requestIdentity(this.#store.projectDigest, request)
    this.#store.transaction(() => {
      const existing = this.#read(operationId)
      if (existing) {
        if (existing.requestDigest !== requestDigest) throw new Error('同一环境操作号的请求摘要冲突。')
        return
      }
      if (this.#store.db.prepare('SELECT id FROM operations WHERE attempt=?').get(attemptId))
        throw new Error('本次尝试已绑定其他环境操作。')
      const row: Entry = {
        operationId, attemptId, version, manifest, requestDigest, initialDigest,
        phase: 'reserved', generation: 0, cleanupPending: false, collections: 0,
        eventCount: 0, historyDigest: requestDigest,
        externalCleanup: !!request.externalCleanup,
      }
      this.#store.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(operationId, attemptId, encode(row))
    })
    return requestDigest
  }

  // The initial state is established locally. A provider that has to reset
  // an existing resource must present its observed value before any access.
  start(operationId: string, request: InstanceRequest, actualInitial = request.initial) {
    this.reserve(operationId, request)
    return this.#update(operationId, row => {
      if (row.phase === 'reserved') {
        if (sha256(encode(actualInitial)) !== row.initialDigest)
          throw new Error('任务环境初态核验失败，禁止复用。')
        row.sessionId = randomUUID()
        row.phase = 'active'
      }
      return ref(row)
    })
  }

  // Taking over is a compare-and-swap on the previous generation. The
  // one-shot external actor cannot be fenced, so it can only be collected.
  claim(operationId: string, options: { ttlMs?: number; takeover?: number; dispatch?: boolean } = {}) {
    const ttl = options.ttlMs
    if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(Date.now() + ttl)))
      throw new Error('请提供有效的环境授权期限。')
    const lease = this.#update(operationId, row => {
      if (row.phase !== 'active' || (row.generation > 0 &&
          (row.generation !== options.takeover || row.manifest.recovery !== 'resume')))
        throw new EnvironmentPending()
      const token = randomUUID()
      row.generation++
      if (options.dispatch) row.phase = 'issued'
      row.tokenDigest = sha256(token)
      row.expiresAt = ttl === undefined ? undefined : Date.now() + ttl
      return { token, generation: row.generation, expiresAt: row.expiresAt }
    })
    return new ExecutionSession(this, operationId, lease)
  }

  dispatch(operationId: string, lease: LeaseRef) {
    this.#update(operationId, row => {
      checkLease(row, lease)
      if (row.phase !== 'active') throw new EnvironmentPending()
      row.phase = 'issued'
    })
  }

  // Delay is a local, durable operation queue. Applying the next synchronous
  // write (or sealing) drains all earlier accepted commands in order.
  record(operationId: string, lease: LeaseRef, id: string, data: unknown, defer: boolean) {
    requireId(id)
    const body = encode(data)
    return this.#update(operationId, row => {
      checkLease(row, lease)
      const db = this.#store.db
      const prior = db.prepare('SELECT seq,body FROM actions WHERE operation=? AND id=?').get(operationId, id)
      if (prior) {
        if (prior.body !== body) throw new Error('同一动作编号的内容冲突。')
        return Number(prior.seq)
      }
      const seq = ++row.eventCount
      db.prepare('INSERT INTO actions VALUES(?,?,?,?,?)').run(operationId, seq, id, body, defer ? 0 : 1)
      if (!defer) this.#drain(operationId)
      row.historyDigest = append(row.historyDigest, { seq, id, data: JSON.parse(body) })
      return seq
    })
  }

  #drain(operationId: string) {
    this.#store.db.prepare('UPDATE actions SET committed=1 WHERE operation=? AND committed=0').run(operationId)
  }

  #events(operationId: string, after: number): EnvironmentEvent[] {
    const rows = this.#store.db.prepare(
      'SELECT seq,id,body FROM actions WHERE operation=? AND committed=1 AND seq>? ORDER BY seq',
    ).all(operationId, after)
    return rows.map(r => ({ seq: Number(r.seq), id: String(r.id), data: JSON.parse(String(r.body)) }))
  }

  events(operationId: string, after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('事件游标无效。')
    return this.#store.transaction(() => {
      const row = this.#read(operationId)
      if (!row) throw new EnvironmentPending()
      return row.seal ? this.#verified(row, row.seal).events.filter(e => e.seq > after) : this.#events(operationId, after)
    })
  }

  // Bind a read-only observer to exactly one attempt. The view contains no
  // lease, mutable controller or way to request an actor's permissions.
  observer(operationId: string) {
    const status = this.#read(operationId)
    if (!status?.sessionId) throw new EnvironmentPending()
    return Object.freeze({ events: (after?: number) => this.events(operationId, after) })
  }

  // Only the control plane can attest that an issued actor has stopped.
  // A timeout alone is insufficient. Never replace an existing completion.
  confirmStopped(operationId: string, generation: number, reason: 'cancelled' | 'failed' | 'budget') {
    if (!['cancelled', 'failed', 'budget'].includes(reason)) throw new EnvironmentIntegrityError()
    return this.seal(operationId, generation, reason, null, { unresolved: ['dispatch'] })
  }

  seal<T>(operationId: string, lease: LeaseRef | number, reason: StopReason, result: T, options: SealOptions) {
    return this.#update(operationId, row => {
      if (row.seal) return row.seal
      if (typeof lease === 'number') {
        if (lease !== row.generation || row.phase !== 'issued' || result !== null ||
            !['cancelled', 'failed', 'budget'].includes(reason)) throw new EnvironmentPending()
      } else checkLease(row, lease)
      // The write lock fences new commands until the immutable seal commits.
      this.#drain(operationId)
      const events = this.#events(operationId, 0)
      const gaps = new Set(options.gaps)
      if ([...gaps].some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error('事件缺口无效。')
      const unresolved = [...new Set(options.unresolved)]
      for (const id of unresolved) requireId(id)
      for (const [name, value] of Object.entries(options.usage ?? {})) {
        requireId(name)
        if (!Number.isFinite(value) || value < 0) throw new EnvironmentIntegrityError()
      }
      const seen = new Set(events.map(event => event.seq))
      for (let seq = 1; seq <= row.eventCount; seq++) if (!seen.has(seq)) gaps.add(seq)
      if (events.some(e => e.seq < 1 || e.seq > row.eventCount) ||
          (events.length === row.eventCount && events.reduce(append, row.requestDigest) !== row.historyDigest))
        throw new EnvironmentIntegrityError()
      const complete = !gaps.size && !unresolved.length
      const evidence: EvidenceManifest<T> = {
        schema: 'environment-evidence-v1', projectDigest: this.#store.projectDigest,
        ...ref(row), manifest: row.manifest, initialDigest: row.initialDigest,
        reason, result, events, complete, sealedAt: Date.now(), usage: options.usage,
        coverage: { from: row.eventCount ? 1 : 0, through: row.eventCount, gaps: [...gaps], unresolved },
      }
      const evidenceDigest = this.#store.put(evidence)
      row.phase = 'sealed'
      row.reason = reason
      row.seal = { ...ref(row), evidenceDigest, complete }
      delete row.expiresAt
      delete row.tokenDigest
      return row.seal
    })
  }

  #verified<T = unknown>(row: Entry, seal: SealReceipt) {
    if (!row.seal || row.seal.evidenceDigest !== seal.evidenceDigest ||
        row.seal.complete !== seal.complete || row.sessionId !== seal.sessionId ||
        row.attemptId !== seal.attemptId || row.requestDigest !== seal.requestDigest ||
        row.version !== seal.version || row.operationId !== seal.operationId)
      throw new EnvironmentIntegrityError()
    const evidence = this.#store.get(seal.evidenceDigest) as EvidenceManifest<T>
    if (evidence.schema !== 'environment-evidence-v1' || evidence.projectDigest !== this.#store.projectDigest ||
        evidence.requestDigest !== seal.requestDigest || evidence.sessionId !== seal.sessionId ||
        evidence.operationId !== seal.operationId || evidence.attemptId !== seal.attemptId ||
        evidence.version !== seal.version || evidence.complete !== seal.complete || evidence.reason !== row.reason)
      throw new EnvironmentIntegrityError()
    return evidence
  }

  read<T = unknown>(seal: SealReceipt): EvidenceManifest<T> {
    const row = this.#read(seal.operationId)
    if (!row) throw new EnvironmentIntegrityError()
    return this.#verified<T>(row, seal)
  }

  collect<T = unknown>(seal: SealReceipt) {
    return this.#update(seal.operationId, row => {
      const evidence = this.#verified<T>(row, seal)
      if (row.phase === 'sealed') {
        row.collections++
        row.phase = 'collected'
        row.cleanupPending = true
      }
      return evidence
    })
  }

  // A provider cleanup must be idempotent. Remember its requirement before
  // calling it so a restart cannot silently substitute local-only cleanup.
  close(operationId: string, cleanup?: Cleanup) {
    const status = this.#update(operationId, row => {
      if (row.phase === 'closed') return undefined
      if (!row.seal || row.phase !== 'collected') throw new EnvironmentPending()
      this.#verified(row, row.seal)
      if (cleanup) row.externalCleanup = true
      return { session: ref(row), external: row.externalCleanup }
    })
    if (!status) return { cleanupPending: false }
    if (status.external && !cleanup) return { cleanupPending: true }
    if (cleanup) {
      try {
        const outcome = cleanup(status.session)
        if (outcome !== undefined) {
          // A JavaScript provider may accidentally supply an async callback.
          // Do not mark the instance clean before it confirms completion.
          void Promise.resolve(outcome).catch(() => {})
          return { cleanupPending: true }
        }
      } catch {
        return { cleanupPending: true }
      }
    }
    this.#update(operationId, row => {
      this.#store.db.prepare('DELETE FROM actions WHERE operation=?').run(operationId)
      row.cleanupPending = false
      row.phase = 'closed'
    })
    return { cleanupPending: false }
  }

  pendingCleanup() {
    return this.#store.db.prepare("SELECT id FROM operations WHERE record->>'phase'='collected' ORDER BY id")
      .all().map(item => String(item.id))
  }
}

// Trusted control-plane view. An actor receives an explicit projection only.
export class ExecutionSession {
  readonly #engine: EnvironmentEngine
  readonly #lease: LeaseRef
  readonly operationId: string

  constructor(engine: EnvironmentEngine, operationId: string, lease: LeaseRef) {
    this.#engine = engine
    this.#lease = lease
    this.operationId = operationId
  }

  get generation() { return this.#lease.generation }
  dispatch() { this.#engine.dispatch(this.operationId, this.#lease) }
  record(id: string, data: unknown, options: { defer?: boolean } = {}) {
    return this.#engine.record(this.operationId, this.#lease, id, data, !!options.defer)
  }
  events(after = 0) { return this.#engine.events(this.operationId, after) }
  seal<T>(reason: StopReason, result: T, options: SealOptions = {}) {
    return this.#engine.seal(this.operationId, this.#lease, reason, result, options)
  }
}
