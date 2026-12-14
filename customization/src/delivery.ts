import { strToU8, unzipSync, zipSync } from 'fflate'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Skill } from '../contract.ts'

export type Reinstall = (input: {
  project: string
  name: string
  names?: string[]
  harnessBin?: string
  version?: string
  signal: AbortSignal
}) => Promise<void>

type DeliveryInfo = {
  harness?: 'codex' | 'pi'
  harnessBin?: string
  decision: string
  checked: number
  passed: number
  limitations: string[]
}

const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const reference = /^(?:references|assets)\/.+\.(?:md|txt|csv|tsv|json|jsonl|ya?ml|rst|toml)$/i
const notice = /^(?:licen[sc]e|notice|copying|copyright)(?:\.(?:md|txt))?$/i

// Paths are relative to one Skill. Keep nested references and Python helpers
// portable across case-insensitive filesystems and out of Codex's config paths.
export function validateSkillPath(path: string): void {
  const parts = path.split('/')
  if (
    !(reference.test(path) || /^scripts\/.+\.py$/.test(path) || notice.test(path)) ||
    parts.some(part => !/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_.-]*$/u.test(part) ||
      part.endsWith('.') || reserved.test(part) || part.toLowerCase() === 'skill.md')
  ) throw new Error('技能附件路径无效，请检查 references、assets、scripts 和许可文件。')
}

function text(value: string) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

function validateMarkdown(name: string, markdown: string) {
  const lines = text(markdown) ? markdown.replace(/^\uFEFF/, '').split(/\r?\n/) : []
  const end = lines.indexOf('---', 1)
  const header = lines.slice(1, end)
  const field = (key: string) => header.filter(line => line.startsWith(key + ':'))
    .map(line => line.slice(key.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2'))
  const declared = field('name')
  const descriptions = field('description')
  if (lines[0] !== '---' || end < 1 || declared.length !== 1 || declared[0] !== name ||
      descriptions.length !== 1 || !descriptions[0].trim() || !lines.slice(end + 1).join('\n').trim())
    throw new Error('请检查 SKILL.md 的名称、描述和正文。')
}

export function validateBundle(skills: Skill[]): void {
  if (!Array.isArray(skills) || !skills.length) throw new Error('请至少选择一个技能。')
  const names = new Set<string>()
  for (const { name, markdown, files = {} } of skills) {
    if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || reserved.test(name))
      throw new Error('技能名称不能作为目录名。')
    if (names.has(name)) throw new Error('技能名称重复，请为每个组件使用独立的名称。')
    names.add(name)
    validateMarkdown(name, markdown)

    if (!files || typeof files !== 'object' || Array.isArray(files))
      throw new Error('技能附件必须按路径提供文本。')
    const paths = new Set<string>()
    for (const [path, content] of Object.entries(files)) {
      validateSkillPath(path)
      if (!text(content)) throw new Error('技能附件必须是有效文本。')
      const key = path.normalize().toLowerCase()
      if (paths.has(key)) throw new Error('技能附件路径重复。')
      paths.add(key)
    }
    for (const path of paths) {
      for (let parent = dirname(path); parent !== '.'; parent = dirname(parent))
        if (paths.has(parent)) throw new Error('技能附件与目录同名。')
    }
  }
}

function instructions(names: string[], version: string, harness: 'codex' | 'pi' = 'codex') {
  const app = harness === 'pi' ? 'Pi' : 'Codex'
  return [
    '# ' + app + ' 项目技能安装说明',
    '',
    '本包已用 ' + app + ' CLI ' + version + ' 在空项目中检查技能识别和启用状态。使用前请审阅技能、附件和许可。重装检查不运行脚本，也不能保证实际答题效果。',
    '',
    '1. 在目标项目根目录创建 `.agents/skills/`。',
    '2. 按下表复制每个完整目录，保留所有子目录和文件。若有同名目录，请先备份并移走旧版，不要合并目录，以免残留旧附件。',
    '3. 在该项目重新打开 ' + app + '，检查技能列表，再用自己的输入试用。',
    '4. 卸载时只移除下列本次新增的目标目录。如有旧版备份，请还原并重新打开 ' + app + '。',
    '',
    '| 解压后的目录 | 项目内的目标目录 |',
    '| --- | --- |',
    ...names.map(name => '| `skills/' + name + '/` | `.agents/skills/' + name + '/` |'),
    '',
  ].join('\n')
}

function component({ name, files, origin }: Skill) {
  // Catalog sources may be repository-relative paths or public URLs. Keep
  // local installation paths, credentials and signed URLs out of downloads.
  const source = origin?.source
  if (source) {
    const url = URL.parse(source)
    if (url ? url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
            : /^[/~]|[\\:]|(^|\/)\.\.(\/|$)/.test(source))
      throw new Error('技能来源需使用公开链接或仓库相对路径。')
  }
  return {
    name,
    path: 'skills/' + name,
    files: ['SKILL.md', ...Object.keys(files ?? {}).sort()],
    origin: origin && {
      id: origin.id, version: origin.version, author: origin.author,
      license: origin.license, source,
    },
  }
}

async function publish(
  skills: Skill[], version: string, signal: AbortSignal, verify: Reinstall, info?: DeliveryInfo,
): Promise<Uint8Array> {
  signal.throwIfAborted()
  validateBundle(skills)
  const names = skills.map(skill => skill.name)
  const files: Record<string, Uint8Array> = { 'README.md': strToU8(instructions(names, version, info?.harness)) }
  if (info) {
    // Include only public component metadata and aggregate results. Never
    // serialize a run, planner submission, model output or local binary path.
    const { decision, checked, passed, limitations } = info
    const manifest = { harness: info.harness??'codex', harnessVersion: version, components: skills.map(component), decision, checked, passed, limitations }
    files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2) + '\n')
  }
  for (const { name, markdown, files: helpers } of skills) {
    const prefix = 'skills/' + name + '/'
    files[prefix + 'SKILL.md'] = strToU8(markdown)
    for (const [path, body] of Object.entries(helpers ?? {})) files[prefix + path] = strToU8(body)
  }

  // Round-trip the entire ZIP, including the manifest. Restore only the
  // expected project paths and only from the bytes that will be published.
  const archive = zipSync(files)
  const missing = new Set(Object.keys(files))
  const mismatch = '交付包与试用版本的文件或清单不一致。'
  const restored = unzipSync(archive, {
    filter({ name, originalSize }) {
      if (!missing.delete(name) || files[name].length !== originalSize) throw new Error(mismatch)
      return true
    },
  })
  if (missing.size) throw new Error(mismatch)
  for (const [path, expected] of Object.entries(files))
    if (!restored[path] || !Buffer.from(expected).equals(restored[path])) throw new Error(mismatch)

  const project = await mkdtemp(join(tmpdir(), 'hg-reinstall-'))
  try {
    for (const path of Object.keys(files)) {
      if (!path.startsWith('skills/')) continue
      signal.throwIfAborted()
      const target = join(project, '.agents', path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, restored[path], { flag: 'wx', mode: 0o400, signal })
    }
    signal.throwIfAborted()
    const selected = info ? { names, harnessBin: info.harnessBin, version } : {}
    await verify({ project, name: names[0], signal, ...selected })
    signal.throwIfAborted()
    return archive
  } finally {
    await rm(project, { recursive: true, force: true })
  }
}

export function deliver(skill: Skill, version: string, signal: AbortSignal, verify: Reinstall) {
  return publish([skill], version, signal, verify)
}

export function deliverBundle(
  skills: Skill[], version: string, signal: AbortSignal, verify: Reinstall, info: DeliveryInfo,
): Promise<Uint8Array> {
  return publish(skills, version, signal, verify, info)
}

// Registry exports carry provenance and files, without implying a harness test.
export function exportSkill(skill: Skill): Uint8Array {
  validateBundle([skill])
  const prefix = 'skills/' + skill.name + '/'
  const files: Record<string, Uint8Array> = {
    [prefix + 'SKILL.md']: strToU8(skill.markdown),
    'manifest.json': strToU8(JSON.stringify({ components: [component(skill)] }, null, 2) + '\n'),
    'README.md': strToU8('将 ' + prefix + ' 整个目录复制到目标项目的 .agents/skills/ 下。安装前请检查所有附件与许可。\n'),
  }
  for (const [path, body] of Object.entries(skill.files ?? {})) files[prefix + path] = strToU8(body)
  // Make re-exported bytes comparable with an existing index digest.
  return zipSync(files, { mtime: new Date(2000, 0, 1) })
}
