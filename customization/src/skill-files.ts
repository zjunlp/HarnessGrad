import { createHash } from 'node:crypto'
import { basename, dirname, extname } from 'node:path'
import type { Skill } from '../contract.ts'
import { sensitiveAttachment } from './component-content.ts'
import { privateContent } from './planner-data.ts'
import { HARNESSES, mcpPaths } from './harness.ts'

export const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const reference = /^.+\.(?:md|txt|csv|tsv|json|jsonl|ya?ml|rst|toml|xml|svg|css|html?|j2|jinja2?|tmpl|tpl|mustache|hbs|tex)$/i
const notice = /^(?:licen[sc]e|notice|copying|copyright)(?:\.(?:md|txt))?$/i

const hostConfigs = new Set([
  'agents.md', 'claude.md', 'gemini.md', 'plugin.json', 'manifest.json', 'mcp.json', 'opencode.json',
  'cordis.patch.yml', 'cordis.patch.yaml', 'harnessgrad-mcp.yml',
  ...HARNESSES.flatMap((harness) => Object.values(mcpPaths(harness))),
])

export function isHostConfig(path: string) {
  return hostConfigs.has(path.toLowerCase())
}

const config = /^(?:component\.json|pyproject\.toml|package(?:-lock)?\.json|config\.toml)$/i
const managed = /^(?:scripts|hooks|commands|agents|tests?|node_modules|__pycache__|venv)\//i
export const pythonStartup = /(?:^|\/)(?:sitecustomize|usercustomize)(?:\.py$|\/)/i
const scriptData = /\.(?:txt|csv|tsv|json|xml|j2|jinja2?|tmpl|tpl|mustache|hbs)$/i
const dataType = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|ttf|otf|ttc|woff2?|wav|sqlite3?|db|parquet|arrow|feather|nc|h5|hdf5)$/i
const rawData = /^(?:assets|data|resources|references|scripts|shared|templates)\/.+\.(?:bin|dat)$/i
const binaryPath = (path: string) => dataType.test(path) || rawData.test(path)

const settings =
  /(?:^|[._-])(?:auth(?:orization)?|permissions?|allowed[-_]?tools|settings?|config(?:uration)?|hooks?|mcp|credentials?|secrets?|tokens?|passwords?)(?:[._-]|$)/i

// Adjacent tables and dictionaries are inert data. Don't bring host settings
// or tool permissions into the package as a script resource.
export function scriptControl(path: string) {
  return (
    /^scripts\//i.test(path) &&
    !/\.py$/i.test(path) &&
    path
      .split('/')
      .slice(1)
      .some((part) => isHostConfig(part) || config.test(part) || settings.test(part))
  )
}

function validPart(part: string, data = false) {
  return (
    /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_. -]*$/u.test(part) &&
    !/[. ]$/.test(part) &&
    (data || !part.includes(' ')) &&
    !reserved.test(part) &&
    part.toLowerCase() !== 'skill.md'
  )
}

// Keep imported helpers in their original directories so sibling imports and
// paths relative to __file__ still work. No directory is added to PYTHONPATH.
export function isPythonHelper(path: string) {
  return (
    /^(?:scripts|lib|src|helpers)\/.+\.py$/.test(path) &&
    !pythonStartup.test(path) &&
    path.split('/').every(part => validPart(part))
  )
}

// Without an interpreter line a shell may try to execute script source
// as shell commands. Never transfer an arbitrary archive mode or interpreter.
export function isExecutableScript(path: string, source: string) {
  if (!path.startsWith('scripts/')) return false
  const interpreter = /^#![ \t]*\/(?:(?:usr\/)?bin\/|usr\/bin\/env[ \t]+)(python3|node)[ \t]*\n/.exec(source)?.[1]
  return interpreter === 'python3' ? isPythonHelper(path) : interpreter === 'node' && isNodeHelper(path)
}

// Avoid .js, whose interpretation changes with package.json and the host.
export function isNodeHelper(path: string) {
  return (
    /^(?:scripts|lib|src|helpers)\/.+\.[mc]js$/.test(path) &&
    !scriptControl(path) &&
    path.split('/').every(part => validPart(part))
  )
}

// Paths are relative to one Skill. Keep nested references and Python helpers
// portable across case-insensitive filesystems and out of host config paths.
export function validateSkillPath(path: string): void {
  if (isPythonHelper(path) || isNodeHelper(path)) return
  const data = (reference.test(path) || binaryPath(path)) && !isHostConfig(path) && !config.test(path) && !managed.test(path)
  const resource = path.startsWith('scripts/') && (scriptData.test(path) || binaryPath(path)) && !scriptControl(path)
  const terms = notice.test(basename(path)) && !scriptControl(path)
  if (!(data || resource || terms) || !path.split('/').every(part => validPart(part, true)))
    throw new Error('技能附件路径无效，请检查数据资料、scripts 和许可文件。')
}

export function validText(value: string) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

type Attachments = Pick<Skill, 'files' | 'fileEncodings'>
type EncodedFile = { content: string; encoding?: 'base64' }
const invalid = '组件附件编码或内容无效，请按原始文件类型提供数据。'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Refuse executable formats even under a data extension. A non-executable
// file mode does not stop a runtime from loading a compiled module.
export const compiledPath = /\.(?:exe|com|dll|dylib|so(?:\.\d+)*|pyd|py[co]|wasm|class|jar|node|o|a|whl|pth)$/i
export const privatePath = /(?:^|\/)(?:credentials?|secrets?|id_rsa|id_ed25519|token|passwords?)(?:[.\/]|$)|\.(?:pem|pfx|key|p12|keystore)$/i
export const ignoredPath = /(?:^|\/)(?:\.[^/]+|node_modules|__pycache__|venv|hooks|agents|commands)(?:\/|$)/i

export function programBytes(bytes: Uint8Array) {
  const prefix = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(8, bytes.length)).toString('hex')
  return /^(?:7f454c46|4d5a[0-9a-f]{2}00|0061736d|cafebabe|feedfa(?:ce|cf)|(?:ce|cf)faedfe|[0-9a-f]{4}0d0a0[013]000000)/.test(prefix)
}

// Check both names on a copy. Moving a shared Python helper into scripts/
// may enable a known interpreter, but renaming data must never do so.
export function encodeSkillFile(path: string, bytes: Uint8Array, sourcePath?: string): EncodedFile {
  validateSkillPath(path)
  const script = isPythonHelper(path) || isNodeHelper(path)
  if (sourcePath !== undefined) {
    if (ignoredPath.test(sourcePath) || privatePath.test(sourcePath) || compiledPath.test(sourcePath) ||
        sourcePath.split('/').some(part => !part || part === '.' || part === '..') || sourcePath.includes('\\') ||
        pythonStartup.test(sourcePath) || isHostConfig(basename(sourcePath)) || config.test(basename(sourcePath)) ||
        (script && extname(sourcePath) !== extname(path)) ||
        (!script && /\.(?:py|[mc]?js|tsx?|sh|bash|ps1|cmd|bat)$/i.test(sourcePath)))
      throw new Error('上游文件类型或来源路径不允许按该用途安装。')
  }
  if (privateContent(path) || privatePath.test(path) || ignoredPath.test(path) || programBytes(bytes))
    throw new Error('组件附件含受保护路径、可执行文件或可加载模块。')
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
  const scanned = raw.toString().replaceAll('\0', '')
  if (sensitiveAttachment(path, scanned) || (sourcePath && sensitiveAttachment(sourcePath, scanned)))
    throw new Error('技能附件含受保护的字段或凭据。')
  if (!binaryPath(path)) {
    try {
      const content = decoder.decode(bytes)
      if (validText(content)) return { content }
    } catch { /* Some datasets use legacy character sets. */ }
    if (!/\.(?:csv|tsv)$/i.test(path)) throw new Error(invalid)
  }
  // A ZIP can hold modules or scripts even when renamed as a data file.
  if (raw.subarray(0, 2).toString() === '#!' || raw.subarray(0, 4).toString('hex') === '504b0304')
    throw new Error('数据附件不能是脚本或压缩包。')
  return { content: raw.toString('base64'), encoding: 'base64' }
}

export function skillFileBytes(skill: Attachments & { markdown?: string }, path: string): Buffer {
  if (path === 'SKILL.md' && typeof skill.markdown === 'string') return Buffer.from(skill.markdown)
  if (!skill.files || !Object.hasOwn(skill.files, path)) throw new Error('组件缺少附件。')
  const content = skill.files[path]
  const encoding = skill.fileEncodings?.[path]
  if (typeof content !== 'string' || !content.isWellFormed() || (encoding !== undefined && encoding !== 'base64'))
    throw new Error(invalid)
  const bytes = Buffer.from(content, encoding ?? 'utf8')
  if (encoding && bytes.toString('base64') !== content) throw new Error(invalid)
  return bytes
}

export function skillFileInfo(skill: Attachments & { markdown?: string }, path: string) {
  const bytes = skillFileBytes(skill, path)
  const encoding = skill.fileEncodings?.[path]
  return {
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(encoding && { encoding }),
  }
}

export function binaryFiles(skill: Attachments) {
  const paths = Object.keys(skill.fileEncodings ?? {}).sort()
  return paths.length ? Object.fromEntries(paths.map(path => [path, skillFileInfo(skill, path)])) : undefined
}

// Binary payloads travel by reference. Present their identity, never the
// transport string as if it were editable source or observable text.
export function skillFileView(skill: Skill) {
  const binary = binaryFiles(skill)
  if (!binary) return skill
  const { fileEncodings, files, ...detail } = skill
  return {
    ...detail, binaryFiles: binary,
    files: Object.fromEntries(Object.entries(files ?? {}).filter(([path]) => !fileEncodings?.[path])),
  }
}

export function validateAttachments(skill: Attachments) {
  const { files = {}, fileEncodings = {} } = skill
  if (!files || typeof files !== 'object' || Array.isArray(files) ||
      !fileEncodings || typeof fileEncodings !== 'object' || Array.isArray(fileEncodings) ||
      Object.entries(fileEncodings).some(([path, encoding]) => !Object.hasOwn(files, path) || encoding !== 'base64'))
    throw new Error(invalid)
  const paths = new Set<string>()
  for (const path of Object.keys(files)) {
    const file = encodeSkillFile(path, skillFileBytes(skill, path))
    if (file.encoding !== fileEncodings[path] || file.content !== files[path]) throw new Error(invalid)
    const key = path.normalize().toLowerCase()
    if (paths.has(key)) throw new Error('技能附件路径重复。')
    paths.add(key)
  }
  for (const path of paths)
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent))
      if (paths.has(parent)) throw new Error('技能附件与目录同名。')
}

// Component ZIPs contain real files. Determine the representation from the
// checked path and bytes before comparing it with the manifest's claims.
export function addSkillFile(skill: Attachments, path: string, bytes: Uint8Array) {
  const file = encodeSkillFile(path, bytes)
  ;(skill.files ??= {})[path] = file.content
  if (file.encoding) (skill.fileEncodings ??= {})[path] = file.encoding
}
