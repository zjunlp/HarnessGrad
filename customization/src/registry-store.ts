import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CatalogEntry, Skill } from '../contract.ts'
import type { Imported } from './registry-source.ts'
import { validateBundle } from './delivery.ts'

import type { RegistryEntry, ImportInput } from './registry-contract.ts'

export const previewHome = () =>
  resolve(process.env.HG_PREVIEW_DIR || join(homedir(), '.local/share/harnessgrad/preview'))
export const importsRoot = () => resolve(process.env.HG_PREVIEW_IMPORT_DIR || join(previewHome(), 'imports'))

function roots() {
  return {
    private: join(previewHome(), 'library'),
    project: resolve(process.env.HG_PREVIEW_PROJECT_LIBRARY || join(previewHome(), 'project-library')),
  }
}

function publicEntry(entry: RegistryEntry): CatalogEntry {
  const { id, name, version, author, license, description } = entry
  const source =
    entry.kind === 'github'
      ? entry.source +
        '/tree/' +
        entry.commit +
        (entry.subdir ? '/' + entry.subdir.split('/').map(encodeURIComponent).join('/') : '')
      : (entry.upstreamSource ?? 'library/' + id)
  return { id, name, description, version, source, author, license, tags: [entry.scope] }
}

function published<T>(query: (db: DatabaseSync) => T[]): T[] {
  return Object.values(roots()).flatMap((root) => {
    const file = join(root, 'library.sqlite')
    if (!existsSync(file)) return []
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return query(db)
    } finally {
      db.close()
    }
  })
}

export function registryCatalog() {
  // Only the latest live release per name in each scope enters discovery.
  return published((db) =>
    db
      .prepare(
        `
    SELECT metadata FROM entries WHERE state='published'
    AND revision=(SELECT max(revision) FROM entries e WHERE e.name=entries.name AND e.state='published')
    ORDER BY name`,
      )
      .all()
      .map((row) => publicEntry(JSON.parse(row.metadata as string))),
  )
}

export function readPublished(id: string): Skill | undefined {
  if (!/^hg-(?:private|project)\//.test(id)) return
  return published<Skill>((db) => {
    const row = db.prepare("SELECT skill FROM entries WHERE id=? AND state='published'").get(id)
    if (!row) return []
    const skill: Skill = JSON.parse(row.skill as string)
    validateBundle([skill])
    return [skill]
  })[0]
}

type Snapshot = { entry: RegistryEntry; skill: Skill }

export class Registry {
  private db: DatabaseSync
  constructor() {
    const paths = roots()
    for (const path of Object.values(paths)) mkdirSync(path, { recursive: true, mode: 0o700 })
    if (realpathSync(paths.private) === realpathSync(paths.project))
      throw new Error('项目目录和私人目录不能相同。')
    this.db = new DatabaseSync(join(paths.private, 'library.sqlite'))
    this.db.prepare('ATTACH DATABASE ? AS shared').run(join(paths.project, 'library.sqlite'))
    for (const schema of ['main', 'shared'])
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${schema}.entries(
        key TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL,
        state TEXT NOT NULL, metadata TEXT NOT NULL, skill TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ${schema}.live ON entries(name,state,revision)`)
    this.db.exec(
      'CREATE TEMP VIEW history AS SELECT * FROM main.entries UNION ALL SELECT * FROM shared.entries',
    )
  }
  close() {
    this.db.close()
  }

  list(): RegistryEntry[] {
    return this.db
      .prepare("SELECT metadata FROM history ORDER BY metadata->>'createdAt' DESC, revision DESC")
      .all()
      .map((row) => JSON.parse(row.metadata as string))
  }

  get(key: string): Snapshot | undefined {
    const row = this.db.prepare('SELECT metadata,skill FROM history WHERE key=?').get(key)
    if (row) return { entry: JSON.parse(row.metadata as string), skill: JSON.parse(row.skill as string) }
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

  draft(input: ImportInput, items: Imported[]) {
    const scope = input.scope ?? 'private'
    const created: string[] = []
    this.transaction(() => {
      for (const { skill, ...origin } of items) {
        const { name, summary } = skill
        const prior = this.db
          .prepare(
            `SELECT revision,metadata,skill FROM history WHERE name=?
          AND metadata->>'scope'=? ORDER BY revision DESC LIMIT 1`,
          )
          .get(name, scope)
        if (prior) {
          const entry: RegistryEntry = JSON.parse(prior.metadata as string)
          const old: Skill = JSON.parse(prior.skill as string)
          if (
            entry.state !== 'withdrawn' &&
            entry.kind === input.kind &&
            entry.source === origin.source &&
            entry.subdir === origin.subdir &&
            entry.ref === origin.ref &&
            entry.sha256 === origin.sha256 &&
            old.markdown === skill.markdown &&
            JSON.stringify(old.files) === JSON.stringify(skill.files)
          )
            continue
        }
        const revision = Number(prior?.revision ?? -1) + 1
        const version = '1.0.' + revision
        const entry: RegistryEntry = {
          ...origin,
          key: randomUUID(),
          name,
          description: summary,
          createdAt: Date.now(),
          scope,
          kind: input.kind,
          state: 'draft',
          version,
          id: 'hg-' + scope + '/' + name + '@' + version,
        }
        const { description, tags, name: _, ...portable } = publicEntry(entry)
        const payload = { ...skill, origin: portable }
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

  change(key: string, state: 'published' | 'withdrawn') {
    let changed = false
    this.transaction(() => {
      const current = this.get(key)
      if (!current) return
      const { entry } = current
      if (entry.state === 'withdrawn' || (state === 'published' && entry.state !== 'draft')) return
      const shared = entry.scope === 'project' && entry.state === 'published'
      entry.state = state
      if (entry.scope === 'project' && state === 'published') {
        // Other operators can review a draft for this name concurrently in
        // their own private library. Allocate a free version under this lock.
        if (this.db.prepare('SELECT 1 FROM shared.entries WHERE id=?').get(entry.id)) {
          const next = this.db
            .prepare(
              "SELECT max(revision)+1 AS next FROM history WHERE name=? AND metadata->>'scope'='project'",
            )
            .get(entry.name)
          entry.version = '1.0.' + next!.next
          entry.id = 'hg-project/' + entry.name + '@' + entry.version
          const { description, tags, name: _, ...portable } = publicEntry(entry)
          this.db
            .prepare('UPDATE main.entries SET revision=?, id=?, skill=? WHERE key=?')
            .run(Number(next!.next), entry.id, JSON.stringify({ ...current.skill, origin: portable }), key)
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
