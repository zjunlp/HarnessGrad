import { addSkillFile } from './skill-files.ts'
import { realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join, resolve } from 'node:path'
import type { CatalogEntry, Skill } from '../contract.ts'
import { validateSkillPath } from './bundle-files.ts'
import { componentDigest, validateStoredComponent } from './components.ts'
import { producers } from './component-reuse.ts'
import { bindRemoteGroup } from './plugins.ts'
import { declaration } from './registry-manifest.ts'
import { checkMit, readRegular as read } from './catalog-files.ts'
import type { AuthorityRecords } from './controls.ts'
import { registryCatalog, registryId, readPublished, type CatalogOptions } from './registry-store.ts'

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
    return rows.map(({ id, description, author, tags, files, licenseFile, allowPackageLookup, component: raw }) => {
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
        (allowPackageLookup !== undefined && typeof allowPackageLookup !== 'boolean') ||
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
      return { entry, root, allowPackageLookup: allowPackageLookup === true, licenseFile: licenseFile as string | undefined, files: files as string[] }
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

export function readSkill(id: string, projectId?: string, records?: AuthorityRecords): Skill {
  const row = index().find((item) => item.entry.id === id)
  if (!row) {
    const installed = readPublished(id, projectId, records)
    if (!installed) throw new Error('技能不在可用目录中。请检查所选版本是否已撤回，以及来源是否仍获授权。')
    return installed
  }
  return readCatalogSkill(row)
}

// Deployment metadata outside the component may grant disclosure of its
// original package requests. A component manifest cannot grant this itself.
export function approvedPackageDeclaration(id: string) {
  const row = index().find(item => item.entry.id === id && item.allowPackageLookup)
  return row && readCatalogSkill(row)
}

function readCatalogSkill(row: ReturnType<typeof index>[number]): Skill {
  const { entry, root, licenseFile } = row
  const { name, description, tags, component, ...origin } = entry
  try {
    const dir = join(root, name)
    const markdown = decode(read(join(dir, 'SKILL.md')))
    const notice = licenseFile ?? 'LICENSE'
    const noticeDir = root === examples && !licenseFile ? repo : dir
    const license = decode(read(join(noticeDir, notice)))
    if (noticeDir !== repo) checkMit(license)
    const skill: Skill = { name, markdown, files: { [notice]: license }, summary: description, origin, ...component }
    for (const path of row.files) addSkillFile(skill, path, read(join(dir, path)))
    validateStoredComponent(skill)
    return skill
  } catch {
    throw new Error('无法加载目录技能，请核对版本、文件和许可。')
  }
}

// Only a new selection crosses this boundary. Reading an old
// execution, restoring its ZIP or resuming a locked job needs no live library.
export function checkSelection(skills: Skill[], projectId?: string, load: typeof readPublished = readPublished): Skill[] {
  const checked = new Map<string, Skill>()
  return skills.map(skill => {
    for (const { origin, digest } of producers(skill)) {
      if (!registryId(origin.id)) continue
      const original = checked.get(origin.id) ?? load(origin.id, projectId)
      if (!original || !isDeepStrictEqual(origin, original.origin) || (digest && componentDigest(original) !== digest))
        throw new Error(skill.name + ' 的目录版本已撤回或来源已变化，请重新选择可用版本。')
      checked.set(origin.id, original)
    }
    const approved = skill.origin && checked.get(skill.origin.id)
    if (!approved) return bindRemoteGroup(skill)
    // Assembly fills in hashes on previously unlocked edges. Compare all
    // other bytes and keep the publisher's explicit pins authoritative.
    const requires = approved.requires?.map(edge => edge.sha256 ? edge : {
      ...edge, sha256: skill.requires?.find(item => item.name === edge.name)?.sha256,
    })
    if (!isDeepStrictEqual(skill.plugin, approved.plugin) || !isDeepStrictEqual(skill.reuse, approved.reuse) ||
        (skill.pluginGroup !== undefined && skill.pluginGroup !== approved.pluginGroup) ||
        componentDigest(skill) !== componentDigest({ ...approved, requires }))
      throw new Error(skill.name + ' 与已发布组件内容不一致，请重新查阅目录。')
    // An older draft can acquire current grouping only on a new selection.
    return approved.pluginGroup && !skill.pluginGroup ? { ...skill, pluginGroup: approved.pluginGroup } : skill
  })
}
