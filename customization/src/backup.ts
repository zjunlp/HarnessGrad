import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { constants as system } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run, Source } from '../contract.ts'
import { acceptanceSourceDirectory } from './acceptance-resources-contract.ts'
import { CliError, home, privateDirectory } from './cli-client.ts'
import type {
  EvidenceManifest,
  Manifest,
  OperationStatus,
  SealReceipt,
  SessionRef,
} from './environments/protocol.ts'
import { sha256 } from './environments/store.ts'
import type { Execution } from './project-contract.ts'
import type { RestoreContinuity } from './material-groups.ts'
import { versionProblem, type Store } from './store-schema.ts'
import { lockAddress, runDatabase } from './state-paths.ts'

const usage = `node customization/src/backup.ts create <新备份目录>
node customization/src/backup.ts verify <备份目录>
node customization/src/backup.ts restore <备份目录> <新状态目录> [--mode snapshot|continuous]`
const stores = new Map<string, Store>([
  [runDatabase, 'runs'],
  ['knowledge.sqlite', 'knowledge'],
  ['library/library.sqlite', 'library'],
  ['project-library/library.sqlite', 'shared'],
])
const environmentDatabase = /^environments\/[a-f0-9]{64}\/journal\.sqlite$/
const environmentObject = /^environments\/[a-f0-9]{64}\/objects\/([a-f0-9]{64})$/
const cooperationDatabase = /^cooperation\/[a-f0-9]{64}\.sqlite$/
const knownDatabase = (path: string) => stores.has(path) || environmentDatabase.test(path) || cooperationDatabase.test(path)
const brokenSeal = '任务环境日志或封存证据缺失、损坏，或与操作记录不符。'
const brokenReceipt = '答卷回执与任务环境封存结果不符，或缺少对应的操作记录。'
const unsafe = '只允许当前用户拥有的普通文件和目录，请排除符号链接、硬链接及特殊文件。'
const mismatch = '备份的文件清单、大小或 SHA-256 不匹配，请使用完整且可信的备份。'
const exists = '目标已存在，请另选未使用的目录名。'
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const uid = process.getuid?.()
type Entry = { path: string; bytes?: number; sha256?: string }

function ensure(value: unknown, message = unsafe): asserts value {
  if (!value) throw new CliError(message)
}

function owned(path: string, directory: boolean, strict: boolean) {
  const info = lstatSync(path)
  ensure(info.uid === uid && (directory ? info.isDirectory() : info.isFile() && info.nlink === 1))
  if (strict) ensure(!(info.mode & 0o077), '备份应仅允许当前用户访问。')
}

function directory<T>(path: string, action: (fd: number) => T): T {
  const fd = openSync(path, flags | constants.O_DIRECTORY)
  try {
    return action(fd)
  } finally {
    closeSync(fd)
  }
}

// A single pass can verify a snapshot or restore it into a private staging
// directory. No path from the manifest is ever used to access the filesystem.
function transfer(path: string, src: string, dst?: string, checksum = true): Entry {
  const input = openSync(src, flags)
  try {
    const before = fstatSync(input, { bigint: true })
    ensure(before.isFile() && before.nlink === 1n && Number(before.uid) === uid)
    const hash = checksum ? createHash('sha256') : undefined
    const output = dst ? openSync(dst, 'wx', path.startsWith('sources/') ? 0o400 : 0o600) : undefined
    try {
      const buf = Buffer.allocUnsafe(64 * 1024)
      let bytes = 0
      for (;;) {
        const count = readSync(input, buf)
        if (!count) break
        bytes += count
        const chunk = buf.subarray(0, count)
        hash?.update(chunk)
        if (output !== undefined) writeFileSync(output, chunk)
      }
      const after = fstatSync(input, { bigint: true })
      ensure(
        before.ctimeNs === after.ctimeNs && after.size === BigInt(bytes),
        '读取期间文件已改变，请停止写入后重试。',
      )
      if (output !== undefined) fsyncSync(output)
      return { path, bytes, sha256: hash?.digest('hex') }
    } finally {
      if (output !== undefined) closeSync(output)
    }
  } finally {
    closeSync(input)
  }
}

function inventory(root: string, initial: boolean, destination?: string) {
  const entries: Entry[] = []
  function walk(src: string, prefix: string) {
    owned(src, true, !initial)
    directory(src, (fd) => {
      const pinned = '/proc/self/fd/' + fd
      for (const name of readdirSync(pinned).sort()) {
        const path = prefix + name
        const from = join(pinned, name)
        const to = destination && join(destination, path)
        if (
          /^environments(?:\/[a-f0-9]{64}(?:\/objects)?)?$/.test(path) ||
          /^(?:cooperation|library|project-library|sources(?:\/[a-zA-Z0-9_-]+(?:\/[a-f0-9-]+)?)?)$/.test(path)
        ) {
          if (to) mkdirSync(to, { mode: 0o700 })
          entries.push({ path })
          walk(from, path + '/')
          continue
        }
        const db = path.replace(/-(wal|shm|journal)$/, '')
        const sidecar = knownDatabase(db) && db !== path
        if (initial && /^environments\/[a-f0-9]{64}\/objects\/\.tmp-[a-f0-9-]+$/.test(path)) {
          owned(from, false, true)
          continue
        }
        const research = /^sources\/[a-zA-Z0-9_-]+\/[a-f0-9-]+\/(original|text\.txt)$/.test(path)
        if (!knownDatabase(path) && !environmentObject.test(path) && !research && !(initial && sidecar)) {
          // Never copy service.json, environment files, import staging,
          // Console settings or unrelated runs from the live data directory.
          ensure(initial && !prefix, mismatch)
          const info = lstatSync(from)
          ensure(info.isDirectory() || (info.isFile() && info.nlink === 1))
          continue
        }
        owned(from, false, !initial)
        if (sidecar) {
          ensure(!path.endsWith('-journal'), '发现 SQLite 回滚日志，请先让服务完成恢复并正常停止。')
          if (path.endsWith('-shm')) continue // Rebuilt from WAL on the private copy.
        }
        entries.push(transfer(path, from, to, !initial))
      }
    })
    if (destination) directory(join(destination, prefix), fsyncSync)
  }
  walk(root, '')
  ensure(
    entries.some((entry) => entry.path === runDatabase),
    '找不到运行数据库 customization.sqlite。',
  )
  return entries
}

// Only the temporary copy is opened for writing. A stopped or interrupted
// service can leave committed SQLite pages in the WAL.
function checkpoint(root: string, entries: Entry[]) {
  for (const { path } of entries) {
    if (!path.endsWith('-wal')) continue
    const file = path.slice(0, -4)
    ensure(
      entries.some((row) => row.path === file),
      '发现缺少主数据库的 SQLite 日志。',
    )
    const db = new DatabaseSync(join(root, file))
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      ensure(row?.busy === 0 && row.log === 0, '无法合并 SQLite 日志，请检查源数据库。')
    } finally {
      db.close()
    }
  }
}

function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}

function sameSession(seal: SealReceipt, other: Partial<SessionRef>) {
  const keys = ['operationId', 'attemptId', 'sessionId', 'requestDigest', 'version'] as const
  return keys.every((key) => typeof seal[key] === 'string' && seal[key] && seal[key] === other[key])
}

function sameSeal(seal: SealReceipt, receipt: SealReceipt) {
  return (
    sameSession(seal, receipt) &&
    seal.evidenceDigest === receipt.evidenceDigest &&
    seal.complete === receipt.complete
  )
}

// Opening an EnvironmentEngine would create tables and WALs in a snapshot.
// Read only files already admitted by inventory, including seals committed
// immediately before a crash that prevented the Run from recording a receipt.
function validateJournal(
  root: string,
  path: string,
  db: DatabaseSync,
  files: Map<string, Entry>,
  submissions: Map<string, SealReceipt>,
) {
  const project = dirname(path)
  ensure(!db.prepare('PRAGMA foreign_key_check').get(), brokenSeal)
  for (const row of db.prepare('SELECT id, attempt, record FROM operations').iterate()) {
    const op = JSON.parse(String(row.record)) as OperationStatus & { manifest: Manifest }
    const seal = op.seal
    ensure(op.operationId === row.id && op.attemptId === row.attempt, brokenSeal)
    if (seal === undefined) {
      ensure(['reserved', 'active', 'issued'].includes(op.phase), brokenSeal)
      continue
    }
    ensure(seal && ['sealed', 'collected', 'closed'].includes(op.phase) && sameSession(seal, op), brokenSeal)
    const object = files.get(project + '/objects/' + seal.evidenceDigest)
    ensure(object?.sha256 && object.sha256 === seal.evidenceDigest, brokenSeal)
    const fd = openSync(join(root, object.path), flags)
    try {
      const info = fstatSync(fd)
      ensure(info.isFile() && info.nlink === 1 && info.uid === uid && info.size === object.bytes, brokenSeal)
      const bytes = readFileSync(fd)
      ensure(sha256(bytes) === object.sha256, brokenSeal)
      const evidence = JSON.parse(bytes.toString('utf8')) as EvidenceManifest<{ output?: string }>
      ensure(
        evidence.schema === 'environment-evidence-v1' &&
          evidence.projectDigest === basename(project) &&
          sameSession(seal, evidence) &&
          evidence.reason === op.reason &&
          evidence.initialDigest === op.initialDigest &&
          isDeepStrictEqual(evidence.manifest, op.manifest) &&
          typeof seal.complete === 'boolean' &&
          evidence.complete === seal.complete,
        brokenSeal,
      )
      if (
        ['workspace', 'workspace-service', 'workspace-browser', 'task-composition'].includes(evidence.manifest.id) &&
        evidence.manifest.version === '1' &&
        evidence.reason === 'completed' &&
        evidence.complete &&
        typeof evidence.result?.output === 'string'
      ) {
        submissions.set(object.path, seal)
      }
    } finally {
      closeSync(fd)
    }
  }
  // Suite receipts live in the project journal, outside execution_receipts.
  if (!hasTable(db, 'environment_jobs')) return
  const jobs = db.prepare(`SELECT j.body->'receipt' AS receipt, o.record->'seal' AS seal,
    CASE j.body->>'side' WHEN 'original' THEN s.plan->>'original'
      WHEN 'candidate' THEN s.plan->>'candidate' END AS version
    FROM environment_jobs j JOIN environment_suites s ON j.suite=s.id
    LEFT JOIN operations o ON o.id=j.body->>'operationId'
    WHERE json_type(j.body, '$.receipt') IS NOT NULL`)
  for (const row of jobs.iterate()) {
    const seal = JSON.parse(String(row.seal)) as SealReceipt | null
    const receipt = JSON.parse(String(row.receipt)) as SealReceipt | null
    ensure(seal && receipt && seal.version === row.version && sameSeal(seal, receipt), brokenSeal)
  }
}

function validateReceipts(db: DatabaseSync, submissions: Map<string, SealReceipt>) {
  const tickets = db.prepare(`SELECT e.id, e.data, coalesce(r.data->>'projectId', r.id) AS project
    FROM execution_receipts e LEFT JOIN runs r ON r.id=e.run_id
    WHERE json_type(e.data, '$.receipt') IS NOT NULL OR
      e.data->>'status' IN ('completed','reused')`)
  for (const row of tickets.iterate()) {
    const ticket = JSON.parse(String(row.data)) as Execution
    const receipt = ticket.receipt
    ensure(receipt && row.id === ticket.id && typeof row.project === 'string', brokenReceipt)
    const seal = submissions.get('environments/' + sha256(row.project) + '/objects/' + receipt.evidenceDigest)
    ensure(
      seal &&
        sameSeal(seal, receipt) &&
        ticket.version === seal.version &&
        seal.attemptId === seal.operationId &&
        (ticket.reusedFrom || ticket.id === seal.operationId),
      brokenReceipt,
    )
  }
  if (hasTable(db, 'user_verification_executions')) {
    const uvRows = db.prepare(`SELECT u.run_id, u.execution_id, u.data, coalesce(r.data->>'projectId', r.id) AS project
      FROM user_verification_executions u LEFT JOIN runs r ON r.id=u.run_id`)
    for (const row of uvRows.iterate()) {
      const ticket = JSON.parse(String(row.data)) as Execution
      ensure(ticket.id === row.execution_id && typeof row.project === 'string', brokenReceipt)
      if (ticket.receipt || ticket.status === 'completed' || ticket.status === 'reused') {
        const receipt = ticket.receipt
        ensure(receipt, brokenReceipt)
        const seal = submissions.get('environments/' + sha256(row.project) + '/objects/' + receipt.evidenceDigest)
        ensure(
          seal &&
            sameSeal(seal, receipt) &&
            ticket.version === seal.version &&
            seal.attemptId === seal.operationId &&
            (ticket.reusedFrom || ticket.id === seal.operationId),
          brokenReceipt,
        )
      }
    }
  }
}

function validateWholeRecordIntegrity(db: DatabaseSync) {
  const allRuns = new Map<string, Partial<Run>>()
  for (const row of db.prepare('SELECT id, data FROM runs').iterate()) {
    allRuns.set(String(row.id), JSON.parse(String(row.data)) as Partial<Run>)
  }
  const execIdsByRun = new Map<string, Set<string>>()
  if (hasTable(db, 'execution_receipts')) {
    for (const row of db.prepare('SELECT run_id, id FROM execution_receipts').iterate()) {
      const runId = String(row.run_id)
      let set = execIdsByRun.get(runId)
      if (!set) {
        set = new Set<string>()
        execIdsByRun.set(runId, set)
      }
      set.add(String(row.id))
    }
  }
  const hasSharedOriginalsTable = hasTable(db, 'shared_user_originals')
  const sharedOriginalLookup = hasSharedOriginalsTable
    ? db.prepare('SELECT 1 FROM shared_user_originals WHERE share_id=?')
    : undefined
  const hasRunComponentsTable = hasTable(db, 'run_components')
  const runComponentLookup = hasRunComponentsTable
    ? db.prepare('SELECT 1 FROM run_components WHERE run_id=? AND catalog_id=?')
    : undefined

  const checkRunRef = (refId: unknown, label: string) => {
    if (typeof refId === 'string' && refId.length > 0) {
      ensure(allRuns.has(refId), `运行记录引用的关联运行不存在（${label}: ${refId}）。`)
    }
  }
  const checkComparisonRefs = (runId: string, rows?: Comparison[]) => {
    if (!rows?.length) return
    const runExecs = execIdsByRun.get(runId)
    for (const row of rows) {
      if (!row) continue
      checkRunRef(row.sourceRunId, 'comparison.sourceRunId')
      for (const [side, reuse] of Object.entries(row.reusedExecutions ?? {})) {
        if (!reuse) continue
        checkRunRef(reuse.sourceRunId, `reusedExecutions.${side}.sourceRunId`)
        ensure(execIdsByRun.get(reuse.sourceRunId)?.has(reuse.executionId), brokenReceipt)
      }
      for (const [side, execId] of Object.entries(row.executionIds ?? {})) {
        if (typeof execId === 'string' && execId.length > 0) {
          const reuse = row.reusedExecutions?.[side as 'original' | 'candidate']
          const found =
            Boolean(runExecs?.has(execId)) ||
            Boolean(reuse && reuse.executionId === execId && execIdsByRun.get(reuse.sourceRunId)?.has(execId))
          ensure(found, brokenReceipt)
        }
      }
      if (row.repetitions?.length) checkComparisonRefs(runId, row.repetitions)
    }
  }

  for (const [runId, data] of allRuns) {
    checkRunRef(data.parentId, 'parentId')
    checkRunRef(data.baselineId, 'baselineId')
    checkRunRef(data.conversation?.previousRunId, 'conversation.previousRunId')
    checkRunRef(data.conversation?.nextRunId, 'conversation.nextRunId')
    checkRunRef(data.researchGoalRunId, 'researchGoalRunId')
    checkRunRef(data.priorDeliveryReview?.runId, 'priorDeliveryReview.runId')
    for (const item of data.sharedUserMaterials ?? []) {
      checkRunRef(item.sourceRunId, 'sharedUserMaterials.sourceRunId')
      if (item.originalAvailable) {
        ensure(
          sharedOriginalLookup && sharedOriginalLookup.get(item.id),
          `共享用户核验原件缺失（shareId: ${item.id}）。`,
        )
      }
    }
    for (const item of data.developmentCases ?? []) {
      checkRunRef(item.sharedFromUserVerification?.sourceRunId, 'developmentCases.sharedFromUserVerification.sourceRunId')
    }
    for (const disc of data.discoveries ?? []) {
      if (disc.catalogId) {
        ensure(
          runComponentLookup && runComponentLookup.get(runId, disc.catalogId),
          `运行引用的已导入组件在 run_components 中缺失（${disc.catalogId}）。`,
        )
      }
    }
    checkComparisonRefs(runId, data.comparisons)
    checkComparisonRefs(runId, data.publicObservations)
    for (const attempt of data.attempts ?? []) {
      checkComparisonRefs(runId, attempt.comparisons)
    }
    for (const round of data.rounds ?? []) {
      checkComparisonRefs(runId, round.comparisons)
    }
    if (data.delivery) {
      if (data.delivery.trial) checkComparisonRefs(runId, [data.delivery.trial])
      checkComparisonRefs(runId, data.delivery.trials)
      for (const attempt of data.delivery.history ?? []) {
        checkComparisonRefs(runId, attempt.trials)
      }
    }
  }

  // Verify delivery_supplements match delivery_archives SHA-256.
  if (hasTable(db, 'delivery_supplements')) {
    ensure(hasTable(db, 'delivery_archives'), '交付补验记录缺少 delivery_archives 表。')
    const supplements = db.prepare(`
      SELECT s.run_id, s.sha256, s.data, a.sha256 AS archive_sha256
      FROM delivery_supplements s LEFT JOIN delivery_archives a ON a.run_id = s.run_id
    `)
    for (const row of supplements.iterate()) {
      ensure(typeof row.archive_sha256 === 'string' && row.sha256 === row.archive_sha256, '交付补验摘要与归档记录不一致。')
      const entry = JSON.parse(String(row.data)) as { archiveSha256?: string; report?: { archiveSha256?: string } }
      ensure(
        entry.archiveSha256 === row.sha256 &&
          (entry.report?.archiveSha256 === undefined || entry.report.archiveSha256 === row.sha256),
        '交付补验内容摘要与归档记录不一致。',
      )
    }
  }

  // Verify planner_results SHA-256 digests and contiguous 1-based sequences per (run_id, scope).
  if (hasTable(db, 'planner_results')) {
    const rows = db.prepare(`
      SELECT run_id, scope, sequence, tool, result_ref, body, digest, probe_origin, probe_ref, probe_files
      FROM planner_results
      ORDER BY run_id, scope, sequence
    `)
    const expectedSeq = new Map<string, number>()
    for (const row of rows.iterate()) {
      const runId = String(row.run_id)
      const scope = String(row.scope)
      const sequence = Number(row.sequence)
      const key = `${runId}\0${scope}`
      const next = (expectedSeq.get(key) ?? 0) + 1
      ensure(sequence === next, '规划日志序号不连续或损坏。')
      expectedSeq.set(key, next)
      const resultRef = row.result_ref === null ? undefined : String(row.result_ref)
      const probeOrigin = row.probe_origin === null ? undefined : String(row.probe_origin)
      const probeRef = row.probe_ref === null ? undefined : String(row.probe_ref)
      const probeFiles = row.probe_files === null ? undefined : String(row.probe_files)
      const identity: unknown[] = [runId, scope, sequence, String(row.tool), resultRef]
      if (probeOrigin !== undefined) identity.push(probeOrigin)
      if (probeRef !== undefined || probeFiles !== undefined) identity.push(probeRef, probeFiles)
      const expectedDigest = createHash('sha256')
        .update(JSON.stringify(identity))
        .update(String(row.body))
        .digest('hex')
      ensure(expectedDigest === String(row.digest), '规划日志 SHA-256 摘要校验未通过。')
    }
  }
}

function validateState(root: string, entries: Entry[]) {
  const files = new Map(entries.map((e) => [e.path, e]))
  const submissions = new Map<string, SealReceipt>()
  const journals: string[] = []
  for (const { path, sha256 } of entries) {
    if (environmentDatabase.test(path) || cooperationDatabase.test(path)) journals.push(path)
    const hash = environmentObject.exec(path)?.[1]
    if (hash) ensure(hash === sha256 && files.has(dirname(dirname(path)) + '/journal.sqlite'), brokenSeal)
  }
  for (const path of [...journals, ...stores.keys()]) {
    if (!files.has(path)) continue
    const url = pathToFileURL(join(root, path))
    url.search = '?immutable=1'
    const db = new DatabaseSync(url.href, { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      ensure(
        db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok',
        'SQLite 完整性检查未通过。',
      )
      ensure(
        !db.prepare('PRAGMA foreign_key_check').get(),
        'SQLite 外键完整性检查未通过。',
      )
      const store = stores.get(path)
      if (store) {
        const problem = versionProblem(db, store)
        if (problem) throw new CliError(problem)
      }
      if (environmentDatabase.test(path)) validateJournal(root, path, db, files, submissions)
      if (path !== runDatabase) continue
      validateReceipts(db, submissions)
      validateWholeRecordIntegrity(db)
      // Verify EVERY stage='ready' run has both a delivery_archives row and matching archive bytes.
      const readyCount = Number(
        db.prepare("SELECT count(*) AS n FROM runs WHERE data->>'stage' = 'ready'").get()?.n ?? 0,
      )
      if (readyCount > 0 || hasTable(db, 'delivery_archives')) {
        ensure(hasTable(db, 'delivery_archives'), '已完成交付记录缺少 delivery_archives 表。')
        const archives = db.prepare(`
          SELECT r.id, r.archive, a.sha256, r.data->>'$.delivery.archiveSha256' AS declared
          FROM runs r LEFT JOIN delivery_archives a ON a.run_id = r.id
          WHERE r.data->>'stage' = 'ready'
        `)
        for (const row of archives.iterate()) {
          ensure(typeof row.sha256 === 'string' && row.sha256.length > 0, '交付包摘要记录缺失。')
          ensure(row.archive instanceof Uint8Array && row.archive.length > 0, '交付包数据缺失或损坏。')
          const actual = createHash('sha256').update(row.archive).digest('hex')
          ensure(
            actual === row.sha256 && (row.declared == null || row.declared === row.sha256),
            '交付包 SHA-256 与数据库记录不一致。',
          )
        }
      }
      // Include both the active workspace and older revisions. A previous
      // round may be the last owner of an independently verified source.
      const references = db.prepare(`
        SELECT id, NULL AS space, data->'sources' AS sources FROM runs
        UNION ALL
        SELECT id, data->>'$.acceptance.id', data->'$.acceptance.resources.sources' FROM runs
        UNION ALL
        SELECT r.id, j.value->>'$.acceptance.id', j.value->'$.acceptance.resources.sources'
        FROM runs r, json_each(r.data, '$.rounds') j
      `)
      for (const row of references.iterate()) {
        const owner =
          row.space === null ? row.id : acceptanceSourceDirectory(String(row.id), String(row.space))
        const sources: Source[] = JSON.parse(String(row.sources)) ?? []
        for (const source of sources) {
          if (!source.id) continue
          const prefix = 'sources/' + owner + '/' + source.id + '/'
          const original = files.get(prefix + 'original')
          const text = files.get(prefix + 'text.txt')
          ensure(
            original &&
              (text || (source.sha256 && source.extraction && ['unsupported', 'failed', 'skipped'].includes(source.extraction))) &&
              (source.bytes === undefined || original.bytes === source.bytes) &&
              (!source.sha256 || source.sha256 === original.sha256) &&
              (!source.textSha256 || source.textSha256 === text?.sha256),
            '研究材料丢失或与运行记录不一致。',
          )
        }
      }
    } finally {
      db.close()
    }
  }
}

const manifestFormat = 'harnessgrad-customization-v2' as const

type BackupScope = {
  included: string[]
  excluded: string[]
  externalDependencies: string[]
}

type BackupManifest = {
  format: typeof manifestFormat
  backupId: string
  createdAt: string
  sourceInstanceId: string
  scope: BackupScope
  entries: Entry[]
}

const defaultExcluded = [
  'workbenches',
  'tryouts',
  'external-project-library',
  'service-settings-and-auth',
  'runtime-sockets-and-service-descriptor',
]

const defaultExternalDependencies = [
  'HG_CUSTOMIZATION_PROJECT_LIBRARY（如启用外置项目库需另行恢复并核对版本与授权）',
  '服务设置与模型凭据（settings 与环境变量）',
  '本机已安装的答题底座与外部任务环境依赖',
]

function scopeFor(entries: Entry[]): BackupScope {
  const included: string[] = []
  const has = (p: string) => entries.some((e) => e.path === p)
  const matches = (re: RegExp) => entries.some((e) => re.test(e.path))
  if (has(runDatabase)) included.push('运行库（customization.sqlite，含决定、证据引用、收据、用户核验、交付包）')
  if (has('knowledge.sqlite')) included.push('项目知识库（knowledge.sqlite）')
  if (has('library/library.sqlite')) included.push('私人组件库（library/library.sqlite）')
  if (has('project-library/library.sqlite')) included.push('内置项目组件库（project-library/library.sqlite）')
  if (matches(environmentDatabase)) included.push('任务环境日志与封存证据（environments/）')
  if (matches(cooperationDatabase)) included.push('协作日志（cooperation/）')
  if (matches(/^sources\//)) included.push('获准保留的研究材料原件与提取文本（sources/）')
  return {
    included,
    excluded: [...defaultExcluded],
    externalDependencies: [...defaultExternalDependencies],
  }
}

function buildManifest(entries: Entry[], sourceInstanceId: string): BackupManifest {
  return {
    format: manifestFormat,
    backupId: randomUUID(),
    createdAt: new Date().toISOString(),
    sourceInstanceId,
    scope: scopeFor(entries),
    entries,
  }
}

function parseManifest(raw: string, entries: Entry[]): BackupManifest {
  let parsed: BackupManifest
  try {
    parsed = JSON.parse(raw) as BackupManifest
  } catch {
    throw new CliError(mismatch)
  }
  ensure(
    parsed &&
      typeof parsed === 'object' &&
      parsed.format === manifestFormat &&
      typeof parsed.backupId === 'string' &&
      parsed.backupId.length > 0 &&
      typeof parsed.createdAt === 'string' &&
      Number.isFinite(Date.parse(parsed.createdAt)) &&
      typeof parsed.sourceInstanceId === 'string' &&
      parsed.sourceInstanceId.length > 0 &&
      Array.isArray(parsed.scope?.included) &&
      Array.isArray(parsed.scope?.excluded) &&
      Array.isArray(parsed.scope?.externalDependencies) &&
      isDeepStrictEqual(parsed.entries, entries),
    mismatch,
  )
  return parsed
}

function verify(snapshot: string, destination?: string): BackupManifest {
  owned(snapshot, true, true)
  ensure(readdirSync(snapshot).sort().join('/') === 'data/manifest.json', mismatch)
  const data = join(snapshot, 'data')
  const entries = inventory(data, false, destination)
  const file = join(snapshot, 'manifest.json')
  owned(file, false, true)
  const raw = readFileSync(file, 'utf8')
  const parsed = parseManifest(raw, entries)
  validateState(destination ?? data, entries)
  return parsed
}

function recordRestoreContinuity(targetDir: string, meta: BackupManifest, mode: 'snapshot' | 'continuous') {
  const dbPath = join(targetDir, runDatabase)
  if (!existsSync(dbPath)) return
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    const problem = versionProblem(db, 'runs')
    if (problem) throw new CliError(problem)
    const backupCreatedAt = Date.parse(meta.createdAt) || Date.now()
    const restoredAt = Date.now()
    if (mode === 'snapshot') {
      const runContinuity: RestoreContinuity = {
        mode: 'snapshot',
        backupId: meta.backupId,
        backupCreatedAt,
        restoredAt,
        archived: true,
        unverifiedIndependence: true,
        reason:
          '从历史时点快照恢复并归档为只读历史：排队和在途任务不恢复执行，已排除自动续跑、外发、知识召回与默认基线继承；如需复用请明确选择对象并按当前许可与外部状态核实。',
      }
      db.exec('BEGIN IMMEDIATE')
      try {
        const restoredRunIds = hasTable(db, 'runs')
          ? db.prepare('SELECT id FROM runs').all().map((row) => String(row.id))
          : []
        if (restoredRunIds.length) {
          db.prepare("UPDATE runs SET data = json_set(data, '$.restoreContinuity', json(?))").run(
            JSON.stringify(runContinuity),
          )
        }
        // Remove all restored runs from pending_runs so snapshot archives are never
        // auto-claimed or auto-resumed, while keeping each run's exact business stage intact.
        if (hasTable(db, 'pending_runs')) {
          db.prepare('DELETE FROM pending_runs').run()
        }
        const state: RestoreContinuity = {
          ...runContinuity,
          restoredRunIds,
        }
        if (hasTable(db, 'restore_state')) {
          db.prepare('INSERT OR REPLACE INTO restore_state(id, data) VALUES(1, ?)').run(JSON.stringify(state))
        }
        db.exec('COMMIT')
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    } else {
      const state: RestoreContinuity = {
        mode: 'continuous',
        backupId: meta.backupId,
        backupCreatedAt,
        restoredAt,
        archived: false,
        unverifiedIndependence: false,
        reason: '从历史连续迁移恢复：沿用已核实记录，如存在外置项目库请另行核对。',
      }
      if (hasTable(db, 'restore_state')) {
        db.prepare('INSERT OR REPLACE INTO restore_state(id, data) VALUES(1, ?)').run(JSON.stringify(state))
      }
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
  }
}

function describeScope(meta: BackupManifest) {
  return [
    `备份编号：${meta.backupId}  时间：${meta.createdAt}`,
    '实际包含：' + (meta.scope.included.join('；') || '无'),
    '未包含：' + meta.scope.excluded.join('、'),
    '需另行恢复或核对的外部依赖：' + meta.scope.externalDependencies.join('；'),
  ].join('\n')
}

// Node's rename may replace an empty directory. Linux RENAME_NOREPLACE
// publishes the entire tree in one operation even if another writer races us.
const publish = `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
old, new = map(os.fsencode, sys.argv[1:])
if libc.renameat2(3, old, 3, new, 1):
    sys.exit(ctypes.get_errno())
`

function atomic(source: string, target: string, write: (temporary: string) => void) {
  ensure(!target.startsWith(source + sep) && source !== target, '目标目录不能位于源目录中。')
  const parent = dirname(target)
  ensure(realpathSync.native(parent) === parent)
  directory(parent, (fd) => {
    const pinned = '/proc/self/fd/' + fd
    const name = basename(target)
    ensure(!lstatSync(join(pinned, name), { throwIfNoEntry: false }), exists)
    const temp = mkdtempSync(join(pinned, '.hg-backup-'))
    let done = false
    try {
      write(temp)
      directory(temp, fsyncSync)
      try {
        execFileSync('/usr/bin/python3', ['-I', '-S', '-c', publish, basename(temp), name], {
          env: {},
          stdio: ['ignore', 'ignore', 'ignore', fd],
        })
      } catch (error) {
        if ((error as { status?: number }).status === system.errno.EEXIST) throw new CliError(exists)
        throw new CliError('无法原子写入，请检查系统 Python 3、Linux renameat2 和目标目录权限。')
      }
      done = true
      fsyncSync(fd)
    } finally {
      if (!done) rmSync(temp, { recursive: true, force: true })
    }
  })
}

async function create(target: string): Promise<BackupManifest> {
  await privateDirectory(home)
  ensure(realpathSync.native(home) === home)
  const { dev, ino } = lstatSync(home, { bigint: true })
  const sourceInstanceId = sha256(`${dev}:${ino}:${home}`)
  const lock = createServer((client) => client.destroy())
  lock.listen(lockAddress(dev, ino))
  try {
    await once(lock, 'listening')
  } catch {
    throw new CliError('服务或另一备份正在使用数据目录，请先停止服务并等待备份完成。')
  }
  let created!: BackupManifest
  try {
    atomic(home, target, (temp) => {
      const data = join(temp, 'data')
      mkdirSync(data, { mode: 0o700 })
      checkpoint(data, inventory(home, true, data))
      directory(data, fsyncSync)
      const entries = inventory(data, false)
      validateState(data, entries)
      created = buildManifest(entries, sourceInstanceId)
      writeFileSync(join(temp, 'manifest.json'), JSON.stringify(created, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
    })
    return created
  } finally {
    lock.close()
  }
}

async function main(args: string[]) {
  process.umask(0o077)
  const [command, input, output, ...rest] = args
  if (command === '--help') return console.log(usage)
  ensure(process.platform === 'linux' && uid !== undefined, '请在 Linux 上执行此命令。')
  if (command === 'restore') {
    let mode: 'snapshot' | 'continuous' = 'snapshot'
    if (rest.length === 2 && rest[0] === '--mode' && (rest[1] === 'snapshot' || rest[1] === 'continuous')) {
      mode = rest[1]
    } else if (rest.length !== 0) {
      throw new CliError(usage)
    }
    ensure(input && output, usage)
    const path = resolve(input)
    ensure(realpathSync.native(path) === path)
    let meta!: BackupManifest
    atomic(path, resolve(output), (temp) => {
      meta = verify(path, temp)
      recordRestoreContinuity(temp, meta, mode)
    })
    console.log(
      [
        `已按 ${mode === 'snapshot' ? '历史时点快照（snapshot）' : '连续迁移（continuous）'} 模式恢复到新目录。`,
        describeScope(meta),
        mode === 'snapshot'
          ? '注意：历史时点快照按只读归档处理，排队与在途任务不会恢复执行，且已排除自动续跑、外发、知识召回和默认基线继承；如需复用对象，请在发起新委托或选用时明确选择并按当前许可与外部状态核实。'
          : '提示：启动前请核对 HG_CUSTOMIZATION_DIR 和外置项目库配置。',
      ].join('\n'),
    )
    return
  }
  ensure(input && args.length === 2, usage)
  const path = resolve(input)
  switch (command) {
    case 'create': {
      const meta = await create(path)
      console.log('离线备份完成。\n' + describeScope(meta))
      return
    }
    case 'verify': {
      ensure(realpathSync.native(path) === path)
      const meta = verify(path)
      console.log('备份文件、数据库、任务环境和研究材料校验通过。\n' + describeScope(meta))
      return
    }
    default:
      throw new CliError(usage)
  }
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      error instanceof CliError ? error.message : '无法处理备份，请检查目录、权限、磁盘和 SQLite 数据库。',
    )
    process.exitCode = 1
  })
