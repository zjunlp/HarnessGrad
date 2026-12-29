import { hash } from 'node:crypto'
import { posix } from 'node:path'
import { applicable } from './component-originals.ts'
import { noticeFile } from './import-files.ts'
import type { Origin, Skill } from '../contract.ts'
import type { ReusedSource } from './component-contract.ts'
import { skillField, skillHeader } from './bundle-files.ts'
import { sourceComponentDigest } from './components.ts'
import { skillFileBytes } from './skill-files.ts'

type Original = {
  target: string; path: string; sha256: string; origin: Origin; componentSha256: string
  notices: { path: string; sha256: string; text: string }[]
  separateTerms?: true
  subdir?: string
}

const fileHash = (skill: Skill, path: string) => hash('sha256', skillFileBytes(skill, path))

// Scope by the fixed component and its applicable notices. A separately
// licensed asset must not inherit the component's default permission.
function termsDigest(component: string, notices: Original['notices'], subdir = '') {
  const pins = notices.map(n => [posix.relative(subdir, n.path), n.sha256]).sort()
  return hash('sha256', JSON.stringify([component, pins]))
}

// A local edit keeps its upstream scopes even as its candidate digest changes.
export function reuseSources(skill: Skill): ReusedSource[] {
  const sources = [...(skill.reuse ?? [])]
  for (const origin of [!skill.reuse?.length && skill.derivedFrom, skill.origin]) {
    if (!origin) continue
    const derived = origin !== skill.origin
    const component = derived && skill.history?.length ? skill.history[0].sha256 : sourceComponentDigest(skill)
    const manifest = skillField(skill.markdown, 'license')
    const declarations = { ...skill.plugin?.licenses, ...(manifest && { 'SKILL.md': manifest }) }
    const paths = Object.keys(skill.files ?? {})
    const notices = paths.filter(path => noticeFile.test(posix.basename(path))).map(path =>
      ({ path, sha256: fileHash(skill, path), text: skill.files![path] }))
    const nested = !skill.reuse && notices.some(n => n.path.includes('/'))
    const common = notices.filter(n => !n.path.includes('/'))
    const groups = new Map<string, ReusedSource>()
    for (const path of ['SKILL.md', ...paths]) {
      if (noticeFile.test(posix.basename(path))) continue
      const relevant = nested ? applicable(path, notices) : undefined
      const terms = relevant ? notices.filter(n => relevant.includes(n.path)) : common
      const separate = terms.some(n => n.path.includes('/'))
      const sha256 = separate ? termsDigest(component, terms) : component
      let group = groups.get(sha256)
      if (!group) {
        group = { origin, sha256, files: [], ...(separate && { componentSha256: component }),
          ...(terms.length && { notices: Object.fromEntries(terms.map(n => [n.path, n.text])) }),
          ...(Object.keys(declarations).length && { declarations }),
        }
        groups.set(sha256, group)
      }
      group.files.push({ path, target: path, sha256: fileHash(skill, path), ...(derived && { adapted: true }) })
    }
    sources.unshift(...groups.values())
  }
  return sources
}

// Relocating a Skill can alter its reserved name and installation prefix.
// Only these host transformations preserve an unchanged upstream instruction.
function relocated(base: Skill, skill: Skill) {
  if (base.name === skill.name) return skill.markdown === base.markdown
  const header = skillHeader(base.markdown)
  return !!header && skill.markdown === header.replace(/^name:.*$/m, 'name: ' + skill.name) +
    base.markdown.slice(header.length).replaceAll('.agents/skills/' + base.name + '/', '.agents/skills/' + skill.name + '/')
}

// A published component has its own producer. A local composition may
// depend on several publishers, including files outside its primary source.
export function producers(skill: Skill) {
  if (skill.origin) return [{ origin: skill.origin, digest: undefined }]
  if (skill.reuse?.length) return skill.reuse.map(s => ({ origin: s.origin, digest: s.componentSha256 ?? s.sha256 }))
  return skill.derivedFrom ? [{ origin: skill.derivedFrom, digest: undefined }] : []
}

export function bindReuse(skill: Skill, base?: Skill, originals: Original[] = []) {
  const replaced = new Set(originals.map(item => item.target))
  const sources: ReusedSource[] = []
  if (base) for (const source of reuseSources(base)) {
    const files: ReusedSource['files'] = []
    for (const file of source.files) {
      const { target, adapted, ...original } = file
      if (replaced.has(target) || (target !== 'SKILL.md' && !Object.hasOwn(skill.files ?? {}, target))) continue
      const same = fileHash(skill, target) === original.sha256 ||
        (target === 'SKILL.md' && !adapted && relocated(base, skill))
      files.push({ ...original, target, ...(!same && { adapted: true }) })
    }
    if (files.length) sources.push({ ...source, files })
  }
  for (const item of originals) {
    const { origin, notices, componentSha256, path, target } = item
    const sha256 = item.separateTerms ? termsDigest(componentSha256, notices, item.subdir) : componentSha256
    let source = sources.find(s => s.sha256 === sha256 && s.origin.id === origin.id && s.origin.version === origin.version)
    if (!source) {
      source = {
        origin, ...(item.separateTerms && { componentSha256 }),
        sha256, files: [], notices: Object.fromEntries(notices.map(n => [n.path, n.text])),
      }
      sources.push(source)
    }
    source.files.push({ path, target, sha256: item.sha256, ...(fileHash(skill, target) !== item.sha256 && { adapted: true }) })
  }
  if (sources.length) skill.reuse = sources
  else delete skill.reuse
  return skill
}
