import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { pythonStartup, scriptControl, skillRuntimeFields, validateSkillPath, validText } from './bundle-files.ts'
import { nodeManifest, testSource, unsupportedScript } from './import-dependencies.ts'
import type { ImportFile } from './import-contract.ts'
import { privateContent } from './planner-data.ts'

const ignored = /(?:^|\/)(?:\.[^/]+|node_modules|__pycache__|venv|hooks|agents|commands)(?:\/|$)/i
const sensitive =
  /(?:^|\/)(?:credentials?|secrets?|id_rsa|id_ed25519|token|passwords?)(?:[.\/]|$)|\.(?:pem|pfx|key|p12|keystore)$/i
const control = /^(?:plugin\.json|manifest\.json|mcp\.json|codex-mcp\.toml|(?:agents|claude|gemini)\.md)$/i
const executable = /\.(?:exe|com|dll|dylib|so|pyd|pyc|wasm|class|jar)$/i
const notice = /^(?:licen[sc]e|notice|copying|copyright)(?:\.(?:md|txt))?$/i
const credential =
  /-----BEGIN (?:\w+ )?PRIVATE KEY-----|\bhttps?:\/\/[^\s/]+:[^\s/]+@|\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*['"]?[^\s$'"]+/i

function privateValue(text: string) {
  return (
    credential.test(text) ||
    ['HG_CUSTOMIZATION_API_KEY', 'HG_CUSTOMIZATION_ACTOR_API_KEY', 'HG_CUSTOMIZATION_SEARCH_API_KEY'].some(
      (key) => privateContent(text, process.env[key]),
    )
  )
}

// An authorization object can describe permissions in a JSON data template.
// Only a structured checklist can qualify. Check both the original text and
// the decoded values, including credentials nested inside that object.
export function sensitiveAttachment(path: string, text: string) {
  if (!/\.json$/i.test(path)) return privateValue(text)
  const group = /"authorization"\s*:\s*(?=\{)/gi
  if (privateValue(text.replace(group, ''))) return true
  try {
    const decoded = JSON.parse(text, (key, value) => {
      if (
        /^(?:token|secret|bearer|credentials?|password|api[_-]?key|(?:access|refresh|auth)[_-]?token)$/i.test(
          key,
        )
      )
        throw new Error()
      if (/^authorization$/i.test(key)) {
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          !Object.values(value).some((v) => typeof v === 'boolean') ||
          Object.keys(value).some((name) => /key|token|secret|password|cookie|header/i.test(name))
        )
          throw new Error()
      }
      if (typeof value === 'string' && (privateValue(value) || /^(?:Bearer|Basic)\s+/i.test(value)))
        throw new Error()
      return value
    })
    return privateValue(JSON.stringify(decoded).replace(group, ''))
  } catch (error) {
    return (
      !(error instanceof SyntaxError) ||
      privateValue(text) ||
      /"(?:token|secret|bearer|credentials?|password|(?:access|refresh|auth)[_-]?token)"\s*:/i.test(text)
    )
  }
}

function classify(path: string): ImportFile {
  if (path === 'SKILL.md') return { path, action: 'install' }
  if (ignored.test(path) || sensitive.test(path) || control.test(path) || scriptControl(path))
    return { path, action: 'exclude', reason: '隐藏文件、宿主配置、缓存或敏感文件，不读取内容。' }
  if (nodeManifest.test(path))
    return { path, action: 'archive', reason: '不加载 Node.js 安装清单、依赖锁或生命周期命令。' }
  if (pythonStartup.test(path)) return { path, action: 'exclude', reason: 'Python 启动钩子，不读取内容。' }
  if (executable.test(path)) return { path, action: 'exclude', reason: '编译产物或二进制程序，不读取内容。' }
  if (path === 'component.json')
    return { path, action: 'archive', reason: '组件声明用于解析元数据，保留原件。' }
  if (testSource.test(path)) return { path, action: 'archive', reason: '测试文件不随组件安装。' }
  try {
    validateSkillPath(path)
    return { path, action: 'install' }
  } catch {
    const reason = unsupportedScript(path)
    if (reason) return { path, action: 'archive', reason }
    return { path, action: 'archive', reason: '保留原件，当前安装格式不支持该路径或文件类型。' }
  }
}

export type PlannedFile = ImportFile & { source: string }

// A nested Skill is an independently selectable component. Don't fetch its
// contents through a selected ancestor. Inherit only the closest legal notices.
export function planFiles(files: ReadonlyMap<string, unknown>, dir: string) {
  const prefix = dir ? dir + '/' : ''
  const result: PlannedFile[] = []
  const keys = new Set<string>()
  function add(source: string, path: string, inherited = false) {
    const key = path.normalize().toLowerCase()
    if (inherited && keys.has(key)) return
    if (keys.has(key)) throw new Error('组件中的文件路径重复。')
    keys.add(key)
    const row = classify(path)
    if (inherited) row.reason = '继承上级目录的许可或署名文件。'
    result.push({ source, ...row })
  }
  for (const source of files.keys()) {
    if (!source.startsWith(prefix)) continue
    const path = source.slice(prefix.length)
    if (
      /[\\:\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some((part) => !part || ['.', '..', '__proto__'].includes(part)) ||
      privateValue(path)
    )
      throw new Error('组件包含不安全的文件名。')
    if (
      [...path.matchAll(/\//g)].some(({ index }) => files.has(prefix + path.slice(0, index + 1) + 'SKILL.md'))
    )
      continue
    add(source, path)
  }
  for (let parent = dir; parent;) {
    const next = posix.dirname(parent)
    parent = next === '.' ? '' : next
    const prefix = parent ? parent + '/' : ''
    for (const path of files.keys()) {
      if (path.startsWith(prefix) && notice.test(path.slice(prefix.length)))
        add(path, path.slice(prefix.length), true)
    }
  }
  return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function checkPlan(files: PlannedFile[], markdown: string) {
  if (skillRuntimeFields(markdown).some((field) => field !== 'allowed-tools'))
    throw new Error('组件的 SKILL.md 头部声明了不支持的工具或运行时能力。')
  for (const file of files) {
    if (/^component\.json$/i.test(file.path) && file.path !== 'component.json')
      throw new Error('组件声明文件名应为 component.json。')
  }
}

export function asText(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

export async function collectFiles(plan: PlannedFile[], read: (source: string) => Promise<Uint8Array>) {
  const attachments: Record<string, string> = {}
  const archive: Record<string, string> = {}
  const inventory: ImportFile[] = []
  for (const { source, ...file } of plan) {
    inventory.push(file)
    if (file.action === 'exclude') continue
    const bytes = await read(source)
    let text: string | undefined
    try {
      text = asText(bytes)
    } catch {
      // Non-text originals are never written to the executable component.
    }
    // Scan a lossy, NUL-stripped view too. A bad UTF-8 byte must not move
    // recognizable secrets into the private archive.
    if (sensitiveAttachment(file.path, (text ?? Buffer.from(bytes).toString('utf8')).replaceAll('\0', ''))) {
      if (file.path === 'SKILL.md' || file.path === 'component.json')
        throw new Error('组件声明疑似包含凭证。')
      file.action = 'exclude'
      file.reason = '文件疑似包含凭证，未保存原件。'
      continue
    }
    if (text === undefined || !validText(text)) {
      file.action = 'archive'
      file.reason = '不是有效 UTF-8 文本，仅保留原始字节。'
    }
    file.bytes = bytes.byteLength
    file.sha256 = createHash('sha256').update(bytes).digest('hex')
    if (file.action === 'archive') archive[file.path] = Buffer.from(bytes).toString('base64')
    else if (file.path !== 'SKILL.md') attachments[file.path] = text!
  }
  return { attachments, inventory, ...(Object.keys(archive).length && { archive }) }
}
