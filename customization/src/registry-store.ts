import { migrate } from './migrations.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { CatalogEntry, Skill, Origin } from '../contract.ts'
import type { Imported } from './registry-source.ts'
import { componentDigest, validateComponent, validateStoredComponent } from './components.ts'
import { packageSnapshot } from './dependency-runtime.ts'
import { availability, originalZip, verifyInventory } from './registry-inventory.ts'
import type { RegistryEntry, ImportInput, RegistryDetail } from './registry-contract.ts'
import { customizationHome } from './state-paths.ts'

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

function metadata(value: unknown): RegistryEntry {
  const entry: RegistryEntry = JSON.parse(value as string)
  // Old private snapshots retain their exact id, version and original files.
  entry.sourceId ??= sourceId(entry)
  return entry
}

function portable(entry: RegistryEntry): Origin {
  const { id, version, author, license } = entry
  const source =
    entry.kind === 'github'
      ? entry.source +
        '/tree/' +
        entry.commit +
        (entry.subdir ? '/' + entry.subdir.split('/').map(encodeURIComponent).join('/') : '')
      : (entry.upstreamSource ?? 'library/' + id)
  return { id, version, source, author, license, upstreamId: entry.upstream?.id }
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

function published<T>(
  projectId: string | undefined,
  query: (db: DatabaseSync, scope: string, project: string | null) => T[],
): T[] {
  const paths = roots()
  return (projectId ? (['private', 'project'] as const) : (['private'] as const)).flatMap((scope) => {
    const file = join(paths[scope], 'library.sqlite')
    if (!existsSync(file)) return []
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return query(db, scope, scope === 'private' ? null : projectId!)
    } finally {
      db.close()
    }
  })
}

const live = "state='published' AND metadata->>'scope'=? AND metadata->>'projectId' IS ?"

export type CatalogOptions = { includeHistory?: boolean }

export function registryCatalog(projectId?: string, { includeHistory = false }: CatalogOptions = {}) {
  const inspect = packageSnapshot()
  return published(projectId, (db, scope, project) => {
    // Only metadata is read. Distinct sources may offer the same Skill.
    const seen = new Set<string>()
    const entries: CatalogEntry[] = []
    const rows = db
      .prepare('SELECT metadata FROM entries WHERE ' + live + ' ORDER BY name, revision DESC')
      .iterate(scope, project)
    for (const row of rows) {
      const entry = metadata(row.metadata)
      // A blocked release must not silently promote an older revision.
      const historical = seen.has(entry.sourceId)
      if (historical && !includeHistory) continue
      seen.add(entry.sourceId)
      if (availability(entry, inspect).status !== 'ready') continue
      const item = publicEntry(entry)
      if (historical) item.historical = true
      entries.push(item)
    }
    return entries
  })
}

export function readPublished(id: string, projectId?: string): Skill | undefined {
  return published<Skill>(projectId, (db, scope, project) => {
    const row = db
      .prepare('SELECT metadata,skill FROM entries WHERE id=? AND ' + live)
      .get(id, scope, project)
    if (!row) return []
    const entry = metadata(row.metadata)
    const status = availability(entry)
    if (status.status !== 'ready') throw new Error(status.reasons.join(' '))
    const skill: Skill = JSON.parse(row.skill as string)
    validateComponent(skill)
    if (entry.componentSha256 && entry.componentSha256 !== componentDigest(skill))
      throw new Error('已发布组件与审核时的内容摘要不一致。')
    return [skill]
  })[0]
}

// Only the owner sees private drafts. Pre-project shared receipts remain in
// SQLite, but without a project binding they cannot be assigned automatically.
const visible =
  "(metadata->>'scope'='private' OR (metadata->>'scope'='project' AND metadata->>'projectId'=?))"
const versionId = (scope: string, sourceId: string, name: string, version: string) =>
  'hg-' + scope + '-' + sourceId + '/' + name + '@' + version

export class Registry {
  private db: DatabaseSync
  constructor() {
    const paths = roots()
    for (const path of Object.values(paths)) mkdirSync(path, { recursive: true, mode: 0o700 })
    if (realpathSync(paths.private) === realpathSync(paths.project))
      throw new Error('项目目录和私人目录不能相同。')
    this.db = new DatabaseSync(join(paths.private, 'library.sqlite'))
    try {
      this.db.prepare('ATTACH DATABASE ? AS shared').run(join(paths.project, 'library.sqlite'))
      for (const schema of ['main', 'shared'] as const)
        migrate(
          this.db,
          [
            `
      CREATE TABLE IF NOT EXISTS ${schema}.entries(
        key TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL,
        state TEXT NOT NULL, metadata TEXT NOT NULL, skill TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ${schema}.live ON entries(name,state,revision);
      CREATE INDEX IF NOT EXISTS ${schema}.series ON entries((metadata->>'sourceId'),revision)`,
            ...(schema === 'main'
              ? [
                  `CREATE TABLE private_files(
                key TEXT PRIMARY KEY, sourceId TEXT NOT NULL, inventory TEXT NOT NULL, archive TEXT
              ) STRICT`,
                ]
              : []),
          ],
          schema,
        )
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

  private localMetadata(value: unknown): RegistryEntry {
    const entry = metadata(value)
    const row = this.db
      .prepare(
        'SELECT inventory,archive IS NOT NULL AS present FROM main.private_files WHERE key=? AND sourceId=?',
      )
      .get(entry.key, entry.sourceId)
    return this.describe(entry, row)
  }

  private describe(
    entry: RegistryEntry,
    row?: { inventory?: unknown; present?: unknown },
    inspect = packageSnapshot(),
  ) {
    if (typeof row?.inventory === 'string') {
      entry.inventory = JSON.parse(row.inventory)
      if (row.present) entry.hasOriginals = true
    }
    entry.availability = availability(entry, inspect)
    return entry
  }

  list(projectId?: string): RegistryEntry[] {
    const inspect = packageSnapshot()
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
      .map((row) => this.describe(metadata(row.metadata), row, inspect))
  }

  get(key: string, projectId?: string): RegistryDetail | undefined {
    const row = this.db
      .prepare('SELECT metadata,skill FROM history WHERE key=? AND ' + visible)
      .get(key, projectId ?? null)
    if (row) {
      const entry = this.localMetadata(row.metadata)
      const skill: Skill = JSON.parse(row.skill as string)
      if (entry.componentSha256 && componentDigest(skill) !== entry.componentSha256)
        entry.availability = { status: 'blocked', reasons: ['组件与审核时的内容摘要不一致。'] }
      return { entry, skill }
    }
  }

  originals(key: string, projectId?: string) {
    const current = this.get(key, projectId)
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
    const prior = this.db
      .prepare(
        `SELECT revision,metadata,skill FROM history WHERE name=? AND ${visible}
      AND (metadata->>'sourceId'=? OR metadata->>'sourceId' IS NULL) ORDER BY revision DESC`,
      )
      .iterate(name, projectId ?? null, series)
    for (const row of prior) {
      const entry = this.localMetadata(row.metadata)
      if (entry.sourceId === series)
        return { entry, skill: JSON.parse(row.skill as string) as Skill, revision: Number(row.revision) }
    }
  }

  draft(input: ImportInput, items: Imported[], project?: string, sourceProject?: string) {
    const scope = input.scope ?? 'private'
    const projectId = scope === 'project' ? project : undefined
    if (scope === 'project' && !projectId) throw new Error('项目共享需要指定本次定制所属项目。')
    const created: string[] = []
    let catalogGroup: string | undefined
    // The same manifest can be republished from different projects or feeds.
    // Keep this selection key local, even when they use the same version label.
    const origin = items.find((row) => row.skill.plugin)
    if (origin) {
      const source = input.kind === 'github' ? origin.source.toLowerCase() : (sourceProject ?? origin.source)
      catalogGroup = createHash('sha256')
        .update(JSON.stringify([scope, projectId, input.kind, source, origin.ref]))
        .digest('hex')
        .slice(0, 24)
    }
    this.transaction(() => {
      for (const { skill, archive, inventory, ...origin } of items) {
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
        const base = {
          ...origin,
          componentSha256,
          name,
          scope,
          kind: input.kind,
          projectId,
          ...(skill.plugin && { plugin: skill.plugin, catalogGroup }),
        }
        const series = sourceId({ ...base, upstream: origin.upstream ?? derivedFrom }, sourceProject)
        const prior = this.last(series, name, projectId)
        if (prior?.skill.kind && prior.skill.kind !== 'skill' && kind === undefined)
          throw new Error('上游已移除组件声明，请核实类型并补充 component.json 后重新导入。')
        if (
          prior &&
          prior.entry.state !== 'withdrawn' &&
          prior.entry.sha256 === origin.sha256 &&
          prior.entry.upstreamVersion === origin.upstreamVersion &&
          isDeepStrictEqual(prior.entry.upstream, origin.upstream) &&
          isDeepStrictEqual(prior.entry.inventory, inventory) &&
          isDeepStrictEqual({ ...prior.skill, origin: undefined }, { ...skill, origin: undefined })
        )
          continue
        const revision = (prior?.revision ?? -1) + 1
        const version = '1.0.' + revision
        const entry: RegistryEntry = {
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
            inventory: { ...inventory, files: inventory.files.filter((f) => f.action === 'install') },
          }),
          id: versionId(scope, series, name, version),
        }
        if (inventory?.files.some((f) => f.action !== 'install'))
          this.db
            .prepare('INSERT INTO main.private_files VALUES(?,?,?,?)')
            .run(
              entry.key,
              series,
              JSON.stringify(inventory),
              archive && Object.keys(archive).length ? JSON.stringify(archive) : null,
            )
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
        if (availability?.status !== 'ready') return
        validateComponent(current.skill)
      }
      if (entry.inventory)
        entry.inventory = {
          ...entry.inventory,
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
