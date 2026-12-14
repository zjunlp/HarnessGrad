import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { unzipSync } from 'fflate'
import type { CatalogEntry, Skill } from '../contract.ts'
import { validateSkillPath } from './bundle-files.ts'
import { validateComponent } from './components.ts'
import { declaration } from './registry-manifest.ts'
import { checkMit, libraryRoot, localCatalog, readLocalSkill, readRegular as read } from './local-library.ts'
import { registryCatalog, readPublished } from './registry-store.ts'

export { localCatalog }

const repo = resolve(import.meta.dirname, '../..')
const bundled = join(repo, 'customization/catalog')
const water = 'harnessgrad/ocean-water-level-qc@0.1.0'
const helper = 'scripts/inspect_levels.py'
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function label(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !!value.trim() && !/[\0\r\n]/.test(value)
}

function index() {
  try {
    const root = realpathSync(process.env.HG_PREVIEW_CATALOG_DIR || bundled)
    const rows = JSON.parse(decode(read(join(root, 'index.json'))))
    if (!Array.isArray(rows)) throw new Error()
    const seen = new Set<string>()
    return rows.map(({ id, description, author, tags, files, component: raw }) => {
      const parts =
        label(id) && /^[a-z0-9]+(?:-[a-z0-9]+)*\/([a-z0-9]+(?:-[a-z0-9]+)*)@(\d+\.\d+\.\d+)$/.exec(id)
      if (
        !parts ||
        seen.has(parts[1]) ||
        parts[1].length > 64 ||
        !label(description) ||
        !label(author) ||
        !Array.isArray(tags) ||
        !tags.every(label) ||
        !Array.isArray(files) ||
        new Set(files).size !== files.length
      )
        throw new Error()
      const [, name, version] = parts
      seen.add(name)
      const plugin = root === bundled && id === water
      const component = raw === undefined ? undefined : declaration(raw, name)
      if (component?.entry && !files.includes(component.entry)) throw new Error()
      const executable = component?.kind === 'mcp' || component?.kind === 'tool'
      if (executable && root !== bundled) throw new Error()
      for (const file of files) {
        if (typeof file !== 'string') throw new Error()
        validateSkillPath(file)
        if (file.startsWith('scripts/')) {
          if (!executable && !(plugin && file === helper)) throw new Error()
        } else if (!file.startsWith('references/') && !file.startsWith('assets/')) throw new Error()
      }
      if (plugin && (files.length !== 1 || files[0] !== helper)) throw new Error()
      const source = plugin
        ? 'harnessgrad/plugins/sources/' + name
        : root === bundled
          ? 'customization/catalog/' + name
          : undefined
      const entry: CatalogEntry = {
        id,
        name,
        version,
        author,
        description,
        tags,
        license: 'MIT',
        source,
        ...(component && { component }),
      }
      return { entry, root, plugin, files: files as string[] }
    })
  } catch {
    throw new Error('无法读取技能目录，请检查 index.json 及目录配置。')
  }
}

export function catalog(): CatalogEntry[] {
  return index().map((row) => row.entry)
}

export function searchSkills(query: string, projectId?: string): CatalogEntry[] {
  return matchSkills(query, [...catalog(), ...localCatalog(), ...registryCatalog(projectId)])
}

export function matchSkills(query: string, entries: CatalogEntry[]): CatalogEntry[] {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
  const text = normalize(query).trim()
  if (!text) return entries
  // Match tags inside unsegmented Chinese requests as well as individual search terms.
  const words = new Set(text.match(/[a-z][a-z0-9]*|\p{Script=Han}+/gu))
  return entries
    .map((entry) => {
      const tags = (entry.tags ?? []).map(normalize)
      const component = entry.component
      const fields = normalize(
        [
          entry.name,
          entry.description,
          entry.plugin?.id,
          entry.plugin?.name,
          component?.kind ?? 'skill',
          component?.entry,
          component?.runtime?.harness,
          ...(component?.requires ?? []).map((edge) => edge.name),
          ...tags,
        ].join(' '),
      )
      const terms = new Set(fields.match(/[a-z][a-z0-9]*/g))
      const hits = [...words].filter(
        (word) => terms.has(word) || (/^\p{Script=Han}/u.test(word) && fields.includes(word)),
      ).length
      const matched = tags.filter((tag) => text.includes(tag)).length
      return { entry, score: entry.id === text || entry.name === text ? Infinity : hits + matched }
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((row) => row.entry)
}

// HarnessGrad stores a deterministic ZIP plus a separate shared license. Only
// the reviewed archive is eligible, even if another local package claims its ID.
function installedWater() {
  const library = libraryRoot()
  if (!library) return
  const dir = join(library, 'harnessgrad/ocean-water-level-qc/0.1.0')
  const archive = join(dir, 'package.zip')
  if (!existsSync(archive)) return
  const metadata = JSON.parse(decode(read(join(dir, 'metadata.json'))))
  const notice = '82ae945b07c46324863ffea0c5b269d2cebf724bbb3377e2b2786219430bd02d'
  if (
    metadata.schema !== 2 ||
    metadata.ref !== water ||
    metadata.network !== false ||
    metadata.external_knowledge !== false ||
    metadata.licenses?.LICENSE !== notice ||
    metadata.sha256 !== 'ca8cff080261ae7822e90d9a77a1ebe3b3c92488b85f01eb523e7dfd9a0fe3e5'
  )
    throw new Error()
  const zip = read(archive)
  const license = read(join(library, '.licenses', notice))
  if (
    digest(zip) !== '8ce0f8af60758a4ac3154091aa12004e1c241b4d67bd0eb7e750e16724aef0f3' ||
    digest(license) !== notice
  )
    throw new Error()
  const content = unzipSync(zip)
  return {
    markdown: decode(content['SKILL.md']),
    files: { LICENSE: decode(license), [helper]: decode(content[helper]) },
  }
}

export function readSkill(id: string, projectId?: string): Skill {
  const row = index().find((item) => item.entry.id === id)
  if (!row) {
    const installed = /^hg-(?:private|project)(?:-|\/)/.test(id)
      ? readPublished(id, projectId)
      : readLocalSkill(id)
    if (!installed) throw new Error('技能不在可用目录中。')
    return installed
  }
  const { entry, root, plugin } = row
  const { name, description, tags, component, ...origin } = entry
  try {
    const installed = plugin ? installedWater() : undefined
    const dir = entry.source ? join(repo, entry.source) : join(root, name)
    const markdown = installed?.markdown ?? decode(read(join(dir, 'SKILL.md')))
    const files = installed?.files ?? {
      LICENSE: decode(read(join(!plugin && root === bundled ? repo : dir, 'LICENSE'))),
      ...Object.fromEntries(row.files.map((path) => [path, decode(read(join(dir, path)))])),
    }
    if (root !== bundled) checkMit(files.LICENSE)
    const skill = { name, markdown, files, summary: description, origin, ...component }
    validateComponent(skill)
    return skill
  } catch {
    throw new Error('无法加载目录技能，请核对版本、文件和许可。')
  }
}
