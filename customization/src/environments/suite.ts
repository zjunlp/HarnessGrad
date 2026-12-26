import { randomUUID } from 'node:crypto'
import { browserConditions, browserManifest } from './browser.ts'
import { EnvironmentEngine } from './engine.ts'
import {
  EnvironmentIntegrityError, EnvironmentPending, type EvidenceManifest, type WorkspaceReceipt,
} from './protocol.ts'
import { type Attempt } from './runner.ts'
import { simulationConditions, simulationManifest } from './simulation.ts'
import { encode, EnvironmentStore, requireId, sha256 } from './store.ts'

type Side = 'original' | 'candidate'
const sides = ['original', 'candidate'] as const
type Verdict = 'pass' | 'fail' | 'uncertain'

export interface SuiteCase<C = unknown> {
  id: string
  condition: C
  evaluatorVersion: string
}
interface Plan<C> {
  original: string
  candidate: string
  cases: SuiteCase<C>[]
}
interface FrozenPlan<C> extends Plan<C> {
  evaluatorDigests?: string[]
}
export interface SuiteRequest<C> extends Plan<C> {
  root: string
  projectId: string
  suiteId: string
  concurrency?: number
  resume?: boolean
  signal?: AbortSignal
}
export interface SuiteAssessment {
  status: Verdict
  reason: string
  usage?: Record<string, number>
  // Additional observed conditions may disqualify a pair, never override the
  // initial-state and interaction evidence observed by the service.
  conditionDigest?: string
}
interface Context<C> {
  task: SuiteCase<C>
  side: Side
  attempt: Attempt
}
export interface SuiteDriver<C> {
  execute(context: Context<C>): Promise<{ receipt: WorkspaceReceipt }>
  // Trusted loader's SHA-256 of the actual grading artifacts for this case.
  // An opaque callback alone cannot establish identity across invocations.
  evaluatorDigest?(task: SuiteCase<C>): string
  assess(context: Context<C> & {
    evidence: EvidenceManifest
    receipt: WorkspaceReceipt
  }): SuiteAssessment | Promise<SuiteAssessment>
}

interface Job {
  caseId: string
  side: Side
  operationId: string
  phase: 'queued' | 'running' | 'pending' | 'done'
  startedAt?: number
  durationMs?: number
  usage?: Record<string, number>
  receipt?: WorkspaceReceipt
  assessment?: SuiteAssessment
  conditionDigest?: string
  previousAssessments?: { assessment: SuiteAssessment; conditionDigest?: string }[]
}

const active = new Map<string, Set<AbortController>>()
const key = (root: string, project: string, suite: string) => encode([root, project, suite])

function tables(store: EnvironmentStore) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS environment_suites (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, plan TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS environment_jobs (
      suite TEXT NOT NULL REFERENCES environment_suites(id), position INTEGER NOT NULL,
      body TEXT NOT NULL, PRIMARY KEY(suite,position)
    ) STRICT;`)
}

function readJobs(store: EnvironmentStore, suiteId: string, cases: SuiteCase[]) {
  const rows = store.db.prepare('SELECT body FROM environment_jobs WHERE suite=? ORDER BY position').all(suiteId)
  if (rows.length !== cases.length * 2) throw new EnvironmentIntegrityError()
  return rows.map((row, i) => {
    const job = JSON.parse(String(row.body)) as Job
    if (job.side !== sides[i % 2] || job.caseId !== cases[Math.floor(i / 2)].id)
      throw new EnvironmentIntegrityError()
    return job
  })
}

function freeze<C>(store: EnvironmentStore, input: SuiteRequest<C>, driver: SuiteDriver<C>) {
  const { suiteId, original, candidate } = input
  for (const id of [suiteId, original, candidate]) requireId(id)
  if (!input.cases.length || new Set(input.cases.map(t => t.id)).size !== input.cases.length)
    throw new Error('请指定至少一个任务，任务编号必须互不重复。')
  const cases = input.cases.map(({ id, evaluatorVersion, condition }) => {
    requireId(id)
    requireId(evaluatorVersion)
    encode(condition)
    return { id, evaluatorVersion, condition }
  })
  const resolve = driver.evaluatorDigest?.bind(driver)
  const evaluatorDigests = resolve && cases.map(task => {
    const digest = resolve(structuredClone(task))
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
      throw new Error('评分制品摘要必须为 SHA-256。')
    return digest
  })
  const plan = encode({ original, candidate, cases, evaluatorDigests })
  const digest = sha256(plan)
  return store.transaction(() => {
    const row = store.db.prepare('SELECT * FROM environment_suites WHERE id=?').get(suiteId)
    if (!row) {
      store.db.prepare('INSERT INTO environment_suites(id,digest,plan) VALUES(?,?,?)').run(suiteId, digest, plan)
      const insert = store.db.prepare('INSERT INTO environment_jobs VALUES(?,?,?)')
      let position = 0
      for (const task of cases) {
        for (const side of sides) {
          const job: Job = { caseId: task.id, side, operationId: randomUUID(), phase: 'queued' }
          insert.run(suiteId, position++, encode(job))
        }
      }
    } else {
      if (row.digest !== digest || row.plan !== plan)
        throw new Error('实验计划已冻结，改变条件需要新的实验编号。')
      if (!input.resume) return
      const jobs = readJobs(store, suiteId, cases)
      if (jobs.every(job => job.phase === 'done')) return
      // Invalidate the old scores atomically before another worker can pair
      // them with new ones. The receipt makes this a read-only reassessment.
      if (!evaluatorDigests) {
        const save = store.db.prepare('UPDATE environment_jobs SET body=? WHERE suite=? AND position=?')
        for (const [position, job] of jobs.entries()) {
          if (job.phase !== 'done' || !job.receipt || !job.assessment) continue
          job.previousAssessments ??= []
          job.previousAssessments.push({ assessment: job.assessment, conditionDigest: job.conditionDigest })
          delete job.assessment
          delete job.conditionDigest
          job.phase = 'queued'
          save.run(encode(job), suiteId, position)
        }
      }
      store.db.prepare('UPDATE environment_suites SET paused=0,generation=generation+1 WHERE id=?').run(suiteId)
    }
    return { plan: JSON.parse(plan) as FrozenPlan<C>, generation: row ? Number(row.generation) + 1 : 0 }
  })
}

export function pauseSuite(root: string, projectId: string, suiteId: string) {
  const store = new EnvironmentStore(root, projectId)
  try {
    tables(store)
    const result = store.db.prepare('UPDATE environment_suites SET paused=1 WHERE id=?').run(suiteId)
    if (!result.changes) throw new Error('找不到此实验。')
    for (const controller of active.get(key(root, projectId, suiteId)) ?? []) controller.abort()
  } finally {
    store.db.close()
  }
}

function totals() {
  return {
    pass: 0, fail: 0, uncertain: 0, queued: 0, running: 0, pending: 0,
    durationMs: 0, usage: Object.create(null) as Record<string, number>,
    usageCoverage: Object.create(null) as Record<string, number>,
  }
}

export function inspectSuite(root: string, projectId: string, suiteId: string) {
  const store = new EnvironmentStore(root, projectId)
  try {
    tables(store)
    const snapshot = store.transaction(() => {
      const suite = store.db.prepare('SELECT * FROM environment_suites WHERE id=?').get(suiteId)
      if (!suite) throw new Error('找不到此实验。')
      if (sha256(String(suite.plan)) !== suite.digest) throw new EnvironmentIntegrityError()
      const plan = JSON.parse(String(suite.plan)) as FrozenPlan<unknown>
      const jobs = readJobs(store, suiteId, plan.cases)
      return { jobs, plan, digest: String(suite.digest), paused: !!suite.paused }
    })
    const { jobs, plan, digest, paused } = snapshot
    const counts = { original: totals(), candidate: totals() }
    const pairs = { wins: 0, losses: 0, ties: 0, excluded: 0 }
    const engine = new EnvironmentEngine(root, projectId)
    try {
      for (const [i, job] of jobs.entries()) {
        if (job.receipt) {
          const sealed = engine.read(job.receipt)
          if (sealed.operationId !== job.operationId || sealed.version !== plan[job.side])
            throw new EnvironmentIntegrityError()
        }
        const count = counts[job.side]
        if (job.phase === 'done') count[job.assessment!.status]++
        else count[job.phase]++
        count.durationMs += job.durationMs ?? 0
        // Provider meters take precedence over any repeated evaluator fields.
        for (const [name, value] of Object.entries({ ...job.assessment?.usage, ...job.usage })) {
          count.usage[name] = (count.usage[name] ?? 0) + value
          count.usageCoverage[name] = (count.usageCoverage[name] ?? 0) + 1
        }
        if (job.side !== 'candidate') continue
        const other = jobs[i - 1]
        const a = other.assessment?.status
        const b = job.assessment?.status
        if (!a || !b || a === 'uncertain' || b === 'uncertain' || !job.conditionDigest ||
            job.conditionDigest !== other.conditionDigest || !job.receipt?.complete || !other.receipt?.complete)
          pairs.excluded++
        else if (a === b) pairs.ties++
        else if (b === 'pass') pairs.wins++
        else pairs.losses++
      }
    } finally {
      engine.dispose()
    }
    const status = jobs.every(job => job.phase === 'done') ? 'completed'
      : paused ? 'paused' : jobs.some(job => job.phase === 'pending') ? 'pending' : 'running'
    return {
      suiteId, digest, status, original: plan.original, candidate: plan.candidate,
      ...(plan.evaluatorDigests && { evaluatorDigests: plan.evaluatorDigests }), counts, pairs, jobs,
    }
  } finally {
    store.db.close()
  }
}

function checked(assessment: SuiteAssessment): SuiteAssessment {
  const { status, reason, usage, conditionDigest } = assessment
  if (!['pass', 'fail', 'uncertain'].includes(status) || typeof reason !== 'string')
    throw new EnvironmentIntegrityError()
  if (conditionDigest !== undefined) requireId(conditionDigest)
  if (usage !== undefined) for (const [name, value] of Object.entries(usage)) {
    requireId(name)
    if (!Number.isFinite(value) || value < 0) throw new EnvironmentIntegrityError()
  }
  return { status, reason, usage, conditionDigest }
}

async function execute<C>(engine: EnvironmentEngine, context: Context<C>, job: Job, driver: SuiteDriver<C>) {
  const { operationId } = job
  let status = engine.lookup(operationId)
  if (!status || status.phase === 'reserved' || (status.phase === 'active' && !status.generation)) {
    try {
      const returned = await driver.execute(structuredContext(context))
      if (returned.receipt.operationId !== operationId) throw new EnvironmentIntegrityError()
    } catch (error) {
      if (error instanceof EnvironmentIntegrityError) throw error
      if (error instanceof EnvironmentPending && !engine.lookup(operationId)?.seal) return 'pending'
      // A typed actor failure may already have been sealed. Consult the
      // authority before deciding whether this operation can be measured.
    }
    status = engine.lookup(operationId)
  }
  if (!status) return
  return status.seal ?? 'pending'
}

// Once a receipt exists, a missing or damaged object is an integrity failure,
// never a reason to issue another operation.
async function evaluate<C>(engine: EnvironmentEngine, context: Context<C>, job: Job, driver: SuiteDriver<C>): Promise<Job> {
  const seal = job.receipt ?? await execute(engine, context, job, driver)
  if (seal === 'pending') return { ...job, phase: 'pending' }
  const done: Job = { ...job, phase: 'done', assessment: { status: 'uncertain', reason: '没有有效的已完成记录。' } }
  if (!seal) return done
  const evidence = job.receipt ? engine.read(seal) : engine.collect(seal)
  if (evidence.operationId !== job.operationId || evidence.version !== context.attempt.version ||
      evidence.attemptId !== context.attempt.attemptId)
    throw new EnvironmentIntegrityError()
  const receipt = job.receipt ?? { ...seal, ...engine.close(job.operationId) }
  done.receipt = receipt
  done.usage = evidence.usage && { ...evidence.usage }
  done.durationMs = Math.max(0, evidence.sealedAt - job.startedAt!)
  if (evidence.reason !== 'completed' && evidence.reason !== 'environment') return done
  // The manifest fixes termination rules. Which permitted ending occurred
  // is an outcome, like the actions or final state.
  const observed = evidence.manifest.id === simulationManifest.id ? simulationConditions(evidence)
    : evidence.manifest.id === browserManifest.id ? browserConditions(evidence) : null
  const fixed = observed === undefined ? undefined
    : sha256(encode({ initial: evidence.initialDigest, manifest: evidence.manifest, observed }))
  try {
    done.assessment = checked(await driver.assess({
      ...structuredContext(context), receipt: { ...receipt }, evidence,
    }))
    if (!receipt.complete && done.assessment.status === 'pass')
      done.assessment = { status: 'uncertain', reason: '证据覆盖不足。', usage: done.assessment.usage }
    if (fixed) done.conditionDigest = sha256(encode({ fixed, observed: done.assessment.conditionDigest }))
  } catch {
    done.assessment = { status: 'uncertain', reason: '评分未完成。' }
  }
  return done
}

function structuredContext<C>(context: Context<C>) {
  return { side: context.side, task: structuredClone(context.task), attempt: { ...context.attempt } }
}

export async function runSuite<C>(request: SuiteRequest<C>, driver: SuiteDriver<C>) {
  const { root, projectId, suiteId, signal, concurrency = 1 } = request
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('并行数必须为正整数。')
  const store = new EnvironmentStore(root, projectId)
  const controller = new AbortController()
  const name = key(root, projectId, suiteId)
  const stop = () => pauseSuite(root, projectId, suiteId)
  try {
    tables(store)
    const callbacks = { execute: driver.execute.bind(driver), assess: driver.assess.bind(driver) }
    const frozen = freeze(store, request, driver)
    if (!frozen) return inspectSuite(root, projectId, suiteId)
    const { plan, generation } = frozen
    const controllers = active.get(name) ?? new Set<AbortController>()
    controllers.add(controller)
    active.set(name, controllers)
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    const read = store.db.prepare('SELECT body FROM environment_jobs WHERE suite=? AND position=?')
    const save = store.db.prepare('UPDATE environment_jobs SET body=? WHERE suite=? AND position=?')
    const state = store.db.prepare('SELECT generation,paused FROM environment_suites WHERE id=?')
    const engine = new EnvironmentEngine(root, projectId)
    let next = 0
    const work = async () => {
      while (!controller.signal.aborted && next < plan.cases.length * 2) {
        const position = next++
        const job = store.transaction(() => {
          const suite = state.get(suiteId)!
          if (suite.paused || suite.generation !== generation) return false
          const current = JSON.parse(String(read.get(suiteId, position)!.body)) as Job
          if (current.phase === 'done' || (current.phase !== 'queued' && !request.resume)) return
          current.phase = 'running'
          current.startedAt ??= Date.now()
          save.run(encode(current), suiteId, position)
          return current
        })
        if (job === false) return
        if (!job) continue
        const attempt = {
          root, projectId, operationId: job.operationId, attemptId: job.operationId,
          version: plan[job.side], signal: controller.signal,
        }
        const context = { attempt, task: plan.cases[Math.floor(position / 2)], side: job.side }
        const result = await evaluate(engine, context, job, callbacks)
        store.transaction(() => {
          const current = JSON.parse(String(read.get(suiteId, position)!.body)) as Job
          if (current.phase !== 'done' && state.get(suiteId)!.generation === generation)
            save.run(encode(result), suiteId, position)
        })
      }
    }
    try {
      const workers = Array.from({ length: Math.min(concurrency, plan.cases.length * 2) }, work)
      const results = await Promise.allSettled(workers)
      for (const result of results) if (result.status === 'rejected') throw result.reason
    } finally {
      engine.dispose()
    }
    return inspectSuite(root, projectId, suiteId)
  } finally {
    signal?.removeEventListener('abort', stop)
    const controllers = active.get(name)
    controllers?.delete(controller)
    if (!controllers?.size) active.delete(name)
    store.db.close()
  }
}
