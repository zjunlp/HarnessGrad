import { initializeStore, versionProblem } from './store-schema.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { CatalogEntry, Skill, Origin } from '../contract.ts'
import type { Imported } from './registry-source.ts'
import { componentDigest, validateStoredComponent } from './components.ts'
import { canExportEntry, componentSources, sourceSharingIssue, type AuthorityRecords } from './controls.ts'
import { producers, reuseSources } from './component-reuse.ts'
import { importLicense, licenseIssue, needsLicenseReview, reuseIssue } from './component-license.ts'
import { mergeListings } from './discovery-listings.ts'
import { availability, originalZip, verifyInventory } from './registry-inventory.ts'
import type { RegistryEntry, ImportInput, RegistryDetail } from './registry-contract.ts'
import { customizationHome } from './state-paths.ts'
import { deliveryGroup } from './plugins.ts'

export const importsRoot = () => resolve(process.env.HG_CUSTOMIZATION_IMPORT_DIR || join(customizationHome(), 'imports'))

function roots() {
  return {
    private: join(customizationHome(), 'library'),
    project: resolve(process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY || join(customizationHome(), 'project-library')),
  }
}

// A name controls the installation path, not the identity of its publisher.
// Include the project in the ID so a stale reference cannot cross projects.
// Updates to a tracked ref keep the same series even as the commit changes.
function sourceId(
  row: Pick<
    RegistryEntry,
    'kind' | 'name' | 'scope' | 'source' | 'projectId' | 'subdir' | 'ref' | 'upstream' | 'plugin'
  >,
  sourceProject?: string,
) {
  let source = row.source
  if (row.kind === 'github') source = source.toLowerCase()
  if (row.kind === 'run' && sourceProject)
    source = JSON.stringify([sourceProject, row.upstream?.id.replace(/@[^/@]+$/, '')])
  const fields = [row.scope, row.projectId, row.kind, source, row.ref, row.subdir, row.name]
  if (row.plugin) fields.push(row.plugin.id)
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 24)
}

type StoredRegistryEntry = RegistryEntry & { sourceRunId?: string }

export function sourceRunIdOf(entry: StoredRegistryEntry): string | undefined {
  return entry.sourceRunId ?? (entry.kind === 'run' ? entry.source : undefined)
}

// Only the built-in, single-user project library is owner-local. An
// externally configured library may be accessible to other operators.
export function projectLibraryUse() {
  return process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY ? 'project' as const : 'self' as const
}

export function registryScope(scope: RegistryEntry['scope']) {
  return scope === 'private' ? 'private' : projectLibraryUse() === 'self' ? 'download' : 'project'
}

export function checkEntrySourcePermission(
  entry: StoredRegistryEntry,
  records: AuthorityRecords | undefined,
  targetScope?: 'private' | 'download' | 'project' | 'public',
  metadataOnly = false,
): { allowed: true } | { allowed: false; reason: string } {
  const scope = targetScope ?? registryScope(entry.scope)
  if (
    scope !== 'private' &&
    (entry.trialOnly || entry.upstream?.trialOnly || entry.component?.derivedFrom?.trialOnly)
  ) {
    return { allowed: false, reason: '该组件或其派生来源仅限隔离试用，禁止下载、向项目成员共享或公开发布。' }
  }
  if (!entry.componentSha256) return { allowed: false, reason: '请核对组件摘要。' }
  const purpose = scope === 'private' ? 'trial' : scope === 'download' ? 'self' : scope
  const reason = licenseIssue(portable(entry), entry.componentSha256, records, purpose)
  if (reason) return { allowed: false, reason }
  for (const source of entry.component?.reuse ?? []) {
    const issue = reuseIssue(source, records, purpose)
    if (issue) return { allowed: false, reason: source.origin.id + ' · ' + source.files[0].path + ' ' + issue }
  }
  if (scope === 'public' || scope === 'project') {
    // Explicitly reviewed local work may supply its license on release.
    // Do not let a catalog wrapper replace restrictions from a third party.
    const source = entry.kind === 'github' || entry.kind === 'index' ? entry.source : undefined
    const own = { license: entry.license, licensePending: entry.licensePending, source }
    for (const grant of [own, entry.upstream, entry.component?.derivedFrom, ...(entry.component?.reuse ?? []).map(s => s.origin)]) {
      if (!grant || needsLicenseReview(grant)) continue
      if (scope === 'project' && 'id' in grant && reviewedLocalSource(grant, entry.projectId)) continue
      const issue = sourceSharingIssue(grant, entry.name, scope)
      if (issue) return { allowed: false, reason: issue }
    }
  }
  const runId = sourceRunIdOf(entry)
  if (!runId && entry.kind !== 'run') return { allowed: true }
  const sourceRun = runId && records?.get?.(runId)
  if (
    !sourceRun ||
    sourceRun.id !== runId ||
    sourceRun.stage !== 'ready' ||
    !sourceRun.delivery?.archiveSha256 ||
    (!metadataOnly && !records?.archive?.(sourceRun.id, sourceRun.delivery.archiveSha256))
  ) {
    return { allowed: false, reason: '无法核实来源版本或原包，已暂停该操作。' }
  }
  const use = scope === 'private' || scope === 'download' ? 'self' : scope
  return canExportEntry(sourceRun, records, use, entry.componentSha256, metadataOnly)
}

type GitComponent = Pick<RegistryEntry, 'scope' | 'projectId' | 'source' | 'commit' | 'name' | 'subdir' | 'componentSha256' | 'discovery'>

// Branch names distinguish update streams. Restrictions follow the verified
// files at a particular commit, even if another stream imported them first.
function gitEvidence(db: DatabaseSync, table: 'entries' | 'history', component: GitComponent) {
  const { name, source, scope, projectId, commit, subdir, componentSha256 } = component
  let known = component.discovery
  if (!commit || !componentSha256) return known
  const matches = db.prepare(`SELECT metadata->>'discovery' AS receipt FROM ${table}
    WHERE name=? AND metadata->>'kind'='github' AND metadata->>'scope'=? AND metadata->>'projectId' IS ?
      AND lower(metadata->>'source')=? AND metadata->>'commit'=? AND metadata->>'subdir' IS ?
      AND metadata->>'componentSha256'=? AND metadata->>'discovery' IS NOT NULL
    ORDER BY metadata->>'createdAt', key`)
  for (const row of matches.iterate(name, scope, projectId ?? null, source.toLowerCase(), commit, subdir ?? null, componentSha256)) {
    const prior = JSON.parse(row.receipt as string)
    known = known ? mergeListings(known, prior) : prior
  }
  return known
}

function metadata(value: unknown, db?: DatabaseSync, table: 'entries' | 'history' = 'entries'): StoredRegistryEntry {
  const entry: StoredRegistryEntry = JSON.parse(value as string)
  if (!/^[a-f0-9]{24}$/.test(entry.sourceId)) throw new Error('组件缺少有效的来源编号。')
  if (!db || entry.kind !== 'github') return entry
  const discovery = gitEvidence(db, table, entry)
  if (!discovery || isDeepStrictEqual(discovery.listings, entry.discovery?.listings)) return entry
  const row = db.prepare(`SELECT skill FROM ${table} WHERE key=?`).get(entry.key)
  if (!row) throw new Error('无法核对当前组件的来源声明。')
  const skill = JSON.parse(row.skill as string) as Skill
  const { license: _, trialOnly: _trial, licensePending: _pending, ...identity } = entry
  return { ...identity, discovery, ...importLicense({ skill, discovery }, true) }
}

function portable(entry: RegistryEntry): Origin {
  const { id, version, author, license } = entry
  const source =
    entry.kind === 'github'
      ? entry.source.toLowerCase() +
        '/tree/' +
        entry.commit +
        (entry.subdir ? '/' + entry.subdir.split('/').map(encodeURIComponent).join('/') : '')
      : entry.kind === 'run' && !entry.upstream && entry.component?.reuse?.length
        ? undefined : (entry.upstreamSource ?? 'library/' + id)
  const upstreamVersion = entry.commit ?? entry.upstream?.upstreamVersion ??
    entry.component?.derivedFrom?.upstreamVersion ?? entry.upstreamVersion
  const trialOnly = Boolean(
    entry.trialOnly || entry.upstream?.trialOnly || entry.component?.derivedFrom?.trialOnly,
  )
  return {
    id,
    version,
    ...(source && { source }),
    ...(author !== undefined && { author }),
    ...(license !== undefined && { license }),
    ...(entry.upstream && { upstreamId: entry.upstream.id }),
    ...(entry.licensePending && { licensePending: true }),
    ...(entry.noAdaptation && { noAdaptation: true }),
    ...(upstreamVersion && { upstreamVersion }),
    ...(trialOnly && { trialOnly: true }),
  }
}

function publicEntry(entry: RegistryEntry): CatalogEntry {
  const { name, description, component } = entry
  return {
    ...portable(entry),
    name,
    description,
    componentSha256: entry.componentSha256,
    tags: [entry.scope],
    ...(entry.plugin && { plugin: entry.plugin, catalogGroup: entry.catalogGroup }),
    component,
  }
}

export class LibraryUnavailableError extends Error {
  readonly scope: 'private' | 'project'
  constructor(scope: 'private' | 'project', message: string) {
    super(message)
    this.name = 'LibraryUnavailableError'
    this.scope = scope
  }
}

function published<T>(
  projectId: string | undefined,
  query: (db: DatabaseSync, scope: string, project: string | null) => T[],
): T[] {
  const paths = roots()
  return (projectId ? (['private', 'project'] as const) : (['private'] as const)).flatMap((scope) => {
    const file = join(paths[scope], 'library.sqlite')
    if (!existsSync(file)) return []
    let db: DatabaseSync
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
    } catch {
      throw new LibraryUnavailableError(
        scope,
        scope === 'project'
          ? '无法连接外置或项目组件库，仅暂停依赖该项目库许可的操作。'
          : '无法打开私人组件库，请检查目录和访问权限。',
      )
    }
    try {
      const problem = versionProblem(db, scope === 'private' ? 'library' : 'shared')
      if (problem) throw new LibraryUnavailableError(scope, problem)
      return query(db, scope, scope === 'private' ? null : projectId!)
    } finally {
      db.close()
    }
  })
}

const live = "state='published' AND metadata->>'scope'=? AND metadata->>'projectId' IS ?"

// Both the original publisher IDs and today's per-source IDs belong to
// the registry. A saved copy cannot establish current publication.
export function registryId(id: string) {
  return /^hg-(?:private|project)(?:-[a-f0-9]{24})?\//.test(id)
}

// A previously reviewed local component may be edited and shared with the
// same project. The catalog's own attribution is not an external license.
// Match the recorded origin even after withdrawal of that earlier listing.
function reviewedLocalSource(origin: Origin, projectId?: string) {
  if (!projectId || origin.license || origin.licensePending || origin.trialOnly || origin.upstreamId ||
      !registryId(origin.id) || origin.source !== 'library/' + origin.id) return false
  return published(projectId, (db, scope, project) => {
    if (scope !== 'project') return []
    const row = db.prepare("SELECT metadata FROM entries WHERE id=? AND metadata->>'projectId'=?")
      .get(origin.id, project)
    if (!row) return []
    const entry = metadata(row.metadata)
    return entry.kind === 'local' && !entry.upstream && !entry.trialOnly && !entry.license && !entry.licensePending &&
      entry.discovery?.signals?.license !== 'CONFLICT' && entry.version === origin.version ? [true] : []
  }).length === 1
}

export type CatalogOptions = { includeHistory?: boolean; records?: AuthorityRecords }

export function registryCatalog(projectId?: string, { includeHistory = false, records }: CatalogOptions = {}) {
  return published(projectId, (db, scope, project) => {
    // Only metadata is read. Distinct sources may offer the same Skill.
    const seen = new Set<string>()
    const entries: CatalogEntry[] = []
    const rows = db
      .prepare('SELECT metadata FROM entries WHERE ' + live + ' ORDER BY name, revision DESC')
      .iterate(scope, project)
    for (const row of rows) {
      const entry = metadata(row.metadata, db)
      // A blocked release must not silently promote an older revision.
      const historical = seen.has(entry.sourceId)
      if (historical && !includeHistory) continue
      seen.add(entry.sourceId)
      if (availability(entry).status === 'blocked') continue
      if (!checkEntrySourcePermission(entry, records, undefined, true).allowed) continue
      const item = publicEntry(entry)
      if (historical) item.historical = true
      entries.push(item)
    }
    return entries
  })
}

// The public origin deliberately omits internal run IDs. Bind a selected
// registry version to its producing run before executing or packaging it.
export function registryComponentSources(skills: Skill[], projectId: string, records: AuthorityRecords): ReturnType<typeof componentSources> {
  return skills.flatMap(skill => producers(skill).flatMap(({ origin, digest: pinned }) => {
    const id = origin.id
    if (!id || !registryId(id)) return []
    const [entry] = published(projectId, (db, scope, project) => {
      const row = db.prepare('SELECT metadata FROM entries WHERE id=? AND ' + live).get(id, scope, project)
      return row ? [metadata(row.metadata, db)] : []
    })
    const digest = entry?.componentSha256
    if (!entry || !digest || !isDeepStrictEqual(portable(entry), origin))
      throw new Error('无法核实所选组件的当前发布记录或组件摘要。')
    if (skill.origin) {
      // Assembly can fill empty dependency locks but cannot rename a
      // requirement, make it optional, or change a publisher's pin.
      const requires = skill.requires?.map(edge => {
        const original = entry.component?.requires?.find(item => item.name === edge.name)
        return original && !original.sha256 ? { ...edge, sha256: undefined } : edge
      })
      if (digest !== componentDigest({ ...skill, requires }))
        throw new Error('所选组件与已发布的组件摘要不匹配。')
    } else if (pinned ? pinned !== digest : !skill.history?.some(revision => revision.sha256 === digest)) {
      throw new Error('无法核实派生组件的原始版本。')
    }
    const permission = checkEntrySourcePermission(entry, records)
    if (!permission.allowed) throw new Error(permission.reason)
    const producerId = sourceRunIdOf(entry)
    if (!producerId) return []
    const source = records.get?.(producerId)
    const original = (source?.skills ?? (source?.skill ? [source.skill] : [])).find(item => componentDigest(item) === digest)
    const refs = source && original && componentSources([original], source)
    if (!refs?.length) throw new Error('组件与已发布的来源版本不匹配。')
    return refs.map(ref => ({ ...ref, selectedSha256: componentDigest(skill) }))
  }))
}

export function readPublished(id: string, projectId?: string, records?: AuthorityRecords): Skill | undefined {
  return publishedComponent(id, projectId, records)?.skill
}

export function publishedComponent(id: string, projectId?: string, records?: AuthorityRecords) {
  return published<{ skill: Skill; entry: StoredRegistryEntry }>(projectId, (db, scope, project) => {
    const row = db
      .prepare('SELECT metadata,skill FROM entries WHERE id=? AND ' + live)
      .get(id, scope, project)
    if (!row) return []
    const entry = metadata(row.metadata, db)
    const status = availability(entry)
    if (status.status === 'blocked') throw new Error(status.reasons.join(' '))
    const perm = checkEntrySourcePermission(entry, records)
    if (!perm.allowed) throw new Error(perm.reason)
    const skill: Skill = JSON.parse(row.skill as string)
    if (entry.kind === 'github') skill.origin = portable(entry)
    validateStoredComponent(skill)
    if (entry.componentSha256 !== componentDigest(skill))
      throw new Error('已发布组件与审核时的内容摘要不一致。')
    if (skill.plugin) skill.pluginGroup = deliveryGroup(entry)
    return [{ skill, entry }]
  })[0]
}

// Only the importing user's private database can contribute uninstalled
// files. A peer with access to the shared publication sees its approved files.
export function publishedOriginals(id: string, projectId?: string, records?: AuthorityRecords) {
  const { entry } = publishedComponent(id, projectId, records) ?? {}
  if (!entry?.inventory) return
  const [originals] = published(projectId, (db, scope) => {
    if (scope !== 'private') return []
    const row = db.prepare('SELECT inventory,archive FROM private_files WHERE key=? AND sourceId=?')
      .get(entry.key, entry.sourceId)
    return row ? [{
      inventory: JSON.parse(String(row.inventory)) as NonNullable<RegistryEntry['inventory']>,
      ...(row.archive && { archive: JSON.parse(String(row.archive)) as Record<string, string> }),
    }] : []
  })
  return { subdir: entry.subdir ?? '', ...originals ?? { inventory: entry.inventory } }
}

// Private drafts belong to the owner and shared versions to a specific project.
const visible =
  "(metadata->>'scope'='private' OR (metadata->>'scope'='project' AND metadata->>'projectId'=?))"
const versionId = (scope: string, sourceId: string, name: string, version: string) =>
  'hg-' + scope + '-' + sourceId + '/' + name + '@' + version

export class Registry {
  private db: DatabaseSync
  private records?: AuthorityRecords
  constructor(records?: AuthorityRecords) {
    this.records = records
    const paths = roots()
    for (const path of Object.values(paths)) mkdirSync(path, { recursive: true, mode: 0o700 })
    if (realpathSync(paths.private) === realpathSync(paths.project))
      throw new Error('项目目录和私人目录不能相同。')
    this.db = new DatabaseSync(join(paths.private, 'library.sqlite'), { timeout: 5000 })
    try {
      this.db.prepare('ATTACH DATABASE ? AS shared').run(join(paths.project, 'library.sqlite'))
      for (const schema of ['main', 'shared'] as const)
        initializeStore(this.db, schema === 'main' ? 'library' : 'shared', `
      CREATE TABLE IF NOT EXISTS ${schema}.entries(
        key TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL,
        state TEXT NOT NULL, metadata TEXT NOT NULL, skill TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ${schema}.live ON entries(name,state,revision);
      CREATE INDEX IF NOT EXISTS ${schema}.series ON entries((metadata->>'sourceId'),revision);
      ${schema === 'main' ? `CREATE TABLE private_files(
        key TEXT PRIMARY KEY, sourceId TEXT NOT NULL, inventory TEXT NOT NULL, archive TEXT
      ) STRICT;` : ''}
      `)
      this.db.exec(`CREATE TEMP VIEW history AS SELECT * FROM main.entries UNION ALL
      SELECT * FROM shared.entries WHERE metadata->>'scope'='project' AND state!='draft'`)
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  close() {
    this.db.close()
  }

  private localMetadata(value: unknown, records = this.records): StoredRegistryEntry {
    const entry = metadata(value, this.db, 'history')
    const row = this.db
      .prepare(
        'SELECT inventory,archive IS NOT NULL AS present FROM main.private_files WHERE key=? AND sourceId=?',
      )
      .get(entry.key, entry.sourceId)
    return this.describe(entry, row, records)
  }

  private describe(
    entry: StoredRegistryEntry,
    row?: { inventory?: unknown; present?: unknown },
    records = this.records,
    metadataOnly = false,
  ) {
    if (typeof row?.inventory === 'string') {
      entry.inventory = JSON.parse(row.inventory)
      if (row.present) entry.hasOriginals = true
    }
    entry.availability = availability(entry)
    const perm = checkEntrySourcePermission(entry, records, undefined, metadataOnly)
    if (!perm.allowed) {
      entry.availability = {
        status: 'blocked',
        reasons: [perm.reason, ...entry.availability.reasons],
      }
    }
    return entry
  }

  list(projectId?: string, records = this.records): RegistryEntry[] {
    return this.db
      .prepare(
        `SELECT h.metadata, f.inventory, f.archive IS NOT NULL AS present
           FROM history h LEFT JOIN main.private_files f
             ON h.key=f.key AND h.metadata->>'sourceId'=f.sourceId
           WHERE ` +
          visible +
          " ORDER BY metadata->>'createdAt' DESC, revision DESC",
      )
      .all(projectId ?? null)
      .map((row) => this.describe(metadata(row.metadata, this.db, 'history'), row, records, true))
  }

  get(key: string, projectId?: string, records = this.records): RegistryDetail | undefined {
    const row = this.db
      .prepare('SELECT metadata,skill FROM history WHERE key=? AND ' + visible)
      .get(key, projectId ?? null)
    if (row) {
      const entry = this.localMetadata(row.metadata, records)
      const skill: Skill = JSON.parse(row.skill as string)
      if (entry.kind === 'github') skill.origin = portable(entry)
      if (componentDigest(skill) !== entry.componentSha256)
        entry.availability = { status: 'blocked', reasons: ['组件与审核时的内容摘要不一致。'] }
      return { entry, skill }
    }
  }

  originals(key: string, projectId?: string, records = this.records) {
    const current = this.get(key, projectId, records)
    if (!current?.entry.hasOriginals) return
    const row = this.db
      .prepare('SELECT archive FROM main.private_files WHERE key=? AND sourceId=?')
      .get(key, current.entry.sourceId)
    if (!row?.archive) return
    return { entry: current.entry, archive: originalZip(current.entry, JSON.parse(row.archive as string)) }
  }

  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private last(series: string, name: string, projectId?: string) {
    const row = this.db
      .prepare(
        `SELECT revision,metadata,skill FROM history WHERE name=? AND ${visible}
         AND metadata->>'sourceId'=? ORDER BY revision DESC LIMIT 1`,
      )
      .get(name, projectId ?? null, series)
    if (row) return {
      entry: this.localMetadata(row.metadata), skill: JSON.parse(row.skill as string) as Skill, revision: Number(row.revision),
    }
  }

  draft(input: ImportInput, items: Imported[], project?: string, sourceProject?: string) {
    const scope = input.scope ?? 'private'
    const projectId = scope === 'project' ? project : undefined
    if (scope === 'project' && !projectId) throw new Error('项目共享需要指定本次定制所属项目。')
    const created: string[] = []
    this.transaction(() => {
      for (const { skill, archive, inventory, upstreamGroup, pluginChild: _child, ...origin } of items) {
        // An imported group can partition one delivery, never join another
        // publisher. Preserve the original namespace for ungrouped archives.
        const source = input.kind === 'github' ? origin.source.toLowerCase() : (sourceProject ?? origin.source)
        const namespace = [scope, projectId, input.kind, source, origin.ref]
        if (upstreamGroup) namespace.push(upstreamGroup)
        const catalogGroup = skill.plugin
          ? createHash('sha256').update(JSON.stringify(namespace)).digest('hex').slice(0, 24)
          : undefined
        validateStoredComponent(skill)
        verifyInventory(skill, inventory, archive)
        const componentSha256 = componentDigest(skill)
        if (origin.componentSha256 && origin.componentSha256 !== componentSha256)
          throw new Error('导入组件与记录的内容摘要不一致。')
        const {
          name,
          summary,
          kind,
          entry: command,
          requires,
          runtime,
          dependencies,
          derivedFrom,
          history,
        } = skill
        const component = {
          kind: kind ?? 'skill',
          entry: command,
          requires,
          runtime,
          dependencies,
          derivedFrom,
          history,
        }
        const sourceRunId = input.kind === 'run' ? input.source : undefined
        const series = sourceId({
          ...origin, scope, projectId, name, kind: input.kind, plugin: skill.plugin, upstream: origin.upstream ?? derivedFrom,
        }, sourceProject)
        const prior = this.last(series, name, projectId)
        // Updates read the repository directly. Keep known declarations for
        // the same component and immutable release, never a different pin.
        if (input.kind === 'github') {
          origin.discovery = gitEvidence(this.db, 'history', { ...origin, name, scope, projectId, componentSha256 })
        } else if (prior?.entry.discovery && origin.sha256 &&
            prior.entry.commit === origin.commit && prior.entry.sha256 === origin.sha256 &&
            prior.entry.upstreamVersion === origin.upstreamVersion) {
          origin.discovery = origin.discovery
            ? mergeListings(prior.entry.discovery, origin.discovery)
            : prior.entry.discovery
        }
        // A folder or ZIP can contain third-party files. Use the same
        // project attribution here and at publication. Completed runs
        // have a live producing record.
        const external = input.kind === 'github' || input.kind === 'index' || Boolean(origin.discovery) ||
          (input.kind !== 'run' && [origin.upstream, skill.origin, derivedFrom].some(
            source => source && !reviewedLocalSource(source, projectId),
          ))
        // This service already verified the selected run's exact archive.
        // A local composition has no additional third-party publisher. Its
        // upstream scopes are checked individually, including revocations.
        const grant = input.kind === 'run' && !origin.upstream && skill.reuse?.length
          ? { license: undefined } : importLicense({ ...origin, skill }, external)
        const base = {
          ...origin,
          ...grant,
          componentSha256,
          name,
          scope,
          kind: input.kind,
          projectId,
          ...(sourceRunId && { sourceRunId }),
          ...(skill.plugin && { plugin: skill.plugin, catalogGroup }),
        }
        if (prior?.skill.kind && prior.skill.kind !== 'skill' && kind === undefined)
          throw new Error('上游已移除组件声明，请核实类型并补充 component.json 后重新导入。')
        if (
          prior &&
          prior.entry.state !== 'withdrawn' &&
          sourceRunIdOf(prior.entry) === sourceRunId &&
          prior.entry.commit === origin.commit &&
          prior.entry.license === base.license &&
          prior.entry.licensePending === grant.licensePending &&
          prior.entry.trialOnly === grant.trialOnly &&
          prior.entry.noAdaptation === grant.noAdaptation &&
          prior.entry.catalogGroup === catalogGroup &&
          prior.entry.sha256 === origin.sha256 &&
          prior.entry.upstreamVersion === origin.upstreamVersion &&
          isDeepStrictEqual(prior.entry.discovery?.listings, origin.discovery?.listings) &&
          isDeepStrictEqual(prior.entry.upstream, origin.upstream) &&
          isDeepStrictEqual(prior.entry.inventory, inventory) &&
          isDeepStrictEqual({ ...prior.skill, origin: undefined }, { ...skill, origin: undefined })
        )
          continue
        const revision = (prior?.revision ?? -1) + 1
        const version = '1.0.' + revision
        const entry: StoredRegistryEntry = {
          ...base,
          key: randomUUID(),
          sourceId: series,
          component,
          description: summary,
          createdAt: Date.now(),
          state: 'draft',
          version,
          // Other project members only see the files approved for installation.
          ...(inventory && {
            inventory: { ...inventory, related: undefined, files: inventory.files.filter((f) => f.action === 'install') },
          }),
          id: versionId(scope, series, name, version),
        }
        if (inventory && (inventory.related?.length || inventory.files.some((f) => f.action !== 'install')))
          this.db
            .prepare('INSERT INTO main.private_files VALUES(?,?,?,?)')
            .run(
              entry.key,
              series,
              JSON.stringify(inventory),
              archive && Object.keys(archive).length ? JSON.stringify(archive) : null,
            )
        // Metadata-only catalog reads still enforce the exact same sub-scopes.
        const reused = skill.reuse ?? reuseSources({ ...skill, origin: portable(entry) }).filter(source => source.componentSha256)
        if (reused.length) entry.component!.reuse = reused.map(({ origin, sha256, componentSha256, files }) =>
          ({ origin, sha256, componentSha256, files }))
        const payload = { ...skill, origin: portable(entry) }
        // All drafts, including proposed project releases, are private.
        this.db
          .prepare('INSERT INTO main.entries VALUES(?,?,?,?,?,?,?)')
          .run(
            entry.key,
            entry.id,
            name,
            revision,
            entry.state,
            JSON.stringify(entry),
            JSON.stringify(payload),
          )
        created.push(entry.key)
      }
    })
    return created
  }

  change(key: string, state: 'published' | 'withdrawn', projectId?: string) {
    let changed = false
    this.transaction(() => {
      const current = this.get(key, projectId)
      if (!current) return
      const { availability, hasOriginals, ...entry } = current.entry
      if (entry.state === 'withdrawn' || (state === 'published' && entry.state !== 'draft')) return
      if (state === 'published') {
        if (availability?.status === 'blocked' || !checkEntrySourcePermission(entry, this.records).allowed ||
            componentDigest(current.skill) !== entry.componentSha256) return
        validateStoredComponent(current.skill)
      }
      if (entry.inventory)
        entry.inventory = {
          ...entry.inventory,
          related: undefined,
          files: entry.inventory.files.filter((f) => f.action === 'install'),
        }
      const shared = entry.scope === 'project' && entry.state === 'published'
      entry.state = state
      if (entry.scope === 'project' && state === 'published') {
        // Concurrent peer drafts can claim the same version. Allocate under the write lock.
        if (this.db.prepare('SELECT 1 FROM shared.entries WHERE id=?').get(entry.id)) {
          const next = this.last(entry.sourceId, entry.name, projectId)!.revision + 1
          entry.version = '1.0.' + next
          entry.id = versionId(entry.scope, entry.sourceId, entry.name, entry.version)
          this.db
            .prepare('UPDATE main.entries SET revision=?, id=?, skill=? WHERE key=?')
            .run(next, entry.id, JSON.stringify({ ...current.skill, origin: portable(entry) }), key)
        }
        this.db
          .prepare(
            `INSERT INTO shared.entries SELECT key,id,name,revision,?,?,skill
          FROM main.entries WHERE key=?`,
          )
          .run(state, JSON.stringify(entry), key)
        this.db.prepare('DELETE FROM main.entries WHERE key=?').run(key)
      } else {
        this.db
          .prepare('UPDATE ' + (shared ? 'shared' : 'main') + '.entries SET state=?, metadata=? WHERE key=?')
          .run(state, JSON.stringify(entry), key)
      }
      changed = true
    })
    return changed
  }
}
