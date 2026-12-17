import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CatalogEntry, Skill } from '../contract.ts'
import { validateSkillPath } from './bundle-files.ts'
import { validateComponent } from './components.ts'
import { declaration } from './registry-manifest.ts'
import { checkMit, readRegular as read } from './catalog-files.ts'
import { registryCatalog, readPublished, type CatalogOptions } from './registry-store.ts'

const repo = resolve(import.meta.dirname, '../..')
const examples = join(repo, 'customization/examples/catalog')
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes)

function label(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !!value.trim() && !/[\0\r\n]/.test(value)
}

function index() {
  try {
    const path = process.env.HG_CUSTOMIZATION_CATALOG_DIR
    if (!path) return []
    const root = realpathSync(path)
    const rows = JSON.parse(decode(read(join(root, 'index.json'))))
    if (!Array.isArray(rows)) throw new Error()
    const seen = new Set<string>()
    return rows.map(({ id, description, author, tags, files, licenseFile, component: raw }) => {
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
        (licenseFile !== undefined && !['LICENSE', 'LICENSE.md', 'LICENSE.txt'].includes(licenseFile)) ||
        !Array.isArray(files) ||
        new Set(files).size !== files.length
      )
        throw new Error()
      const [, name, version] = parts
      seen.add(name)
      const component = raw === undefined ? undefined : declaration(raw, name)
      if (component?.entry && !files.includes(component.entry)) throw new Error()
      const kind = component?.kind ?? 'skill'
      if (root !== examples && (kind === 'mcp' || kind === 'tool')) throw new Error()
      for (const file of files) {
        if (typeof file !== 'string') throw new Error()
        validateSkillPath(file)
        if (file.startsWith('scripts/')) {
          if (root !== examples || !['skill', 'tool', 'mcp'].includes(kind)) throw new Error()
        } else if (!file.startsWith('references/') && !file.startsWith('assets/')) throw new Error()
      }
      const entry: CatalogEntry = {
        id,
        name,
        version,
        author,
        description,
        tags,
        license: 'MIT',
        source: root === examples ? 'customization/examples/catalog/' + name : undefined,
        ...(component && { component }),
      }
      return { entry, root, licenseFile: licenseFile as string | undefined, files: files as string[] }
    })
  } catch {
    throw new Error('无法读取技能目录，请检查 index.json 及目录配置。')
  }
}

export function catalog(): CatalogEntry[] {
  return index().map((row) => row.entry)
}

export function searchSkills(query: string, projectId?: string, options?: CatalogOptions): CatalogEntry[] {
  return matchSkills(query, [...catalog(), ...registryCatalog(projectId, options)])
}

export function matchSkills(query: string, entries: CatalogEntry[]): CatalogEntry[] {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
  const text = normalize(query).trim()
  if (!text) return entries
  // Preserve adjacent terms such as CSV変換. Keep kana together so a single
  // common syllable in an unrelated description cannot match a whole query.
  const continuous = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}ー]+/u
  const boundary = new RegExp(continuous, 'gu')
  const tokens = (value: string) =>
    new Set(value.replace(boundary, ' $& ').match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu))
  const words = tokens(text)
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
      const terms = tokens(fields)
      const hits = [...words].filter(
        (word) => terms.has(word) || (continuous.test(word) && fields.includes(word)),
      ).length
      const matched = tags.filter((tag) => text.includes(tag)).length
      return { entry, score: entry.id === text || entry.name === text ? Infinity : hits + matched }
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((row) => row.entry)
}

export function readSkill(id: string, projectId?: string): Skill {
  const row = index().find((item) => item.entry.id === id)
  if (!row) {
    const installed = readPublished(id, projectId)
    if (!installed) throw new Error('技能不在可用目录中。')
    return installed
  }
  const { entry, root, licenseFile } = row
  const { name, description, tags, component, ...origin } = entry
  try {
    const dir = join(root, name)
    const markdown = decode(read(join(dir, 'SKILL.md')))
    const notice = licenseFile ?? 'LICENSE'
    const noticeDir = root === examples && !licenseFile ? repo : dir
    const license = decode(read(join(noticeDir, notice)))
    if (noticeDir !== repo) checkMit(license)
    const files = {
      [notice]: license,
      ...Object.fromEntries(row.files.map((path) => [path, decode(read(join(dir, path)))])),
    }
    const skill = { name, markdown, files, summary: description, origin, ...component }
    validateComponent(skill)
    return skill
  } catch {
    throw new Error('无法加载目录技能，请核对版本、文件和许可。')
  }
}
