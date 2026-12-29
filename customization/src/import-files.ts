import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { compiledPath, encodeSkillFile, ignoredPath, privatePath, programBytes } from './skill-files.ts'
import {
  isHostConfig, pythonStartup, scriptControl, skillRuntimeFields, validateSkillPath,
} from './bundle-files.ts'
import { nodeManifest, testSource, unsupportedScript } from './import-dependencies.ts'
import type { ImportFile } from './import-contract.ts'
import { privateContent } from './planner-data.ts'
import { sensitiveAttachment } from './component-content.ts'
import { OutboundBlockedError } from './research-client.ts'

export { sensitiveAttachment } from './component-content.ts'
export { classify as classifyImport, notice as noticeFile }

const notice = /^(?:licen[sc]e|notice|copying|copyright)(?:\.(?:md|txt))?$/i

function classify(path: string): ImportFile {
  if (path === 'SKILL.md') return { path, action: 'install' }
  if (ignoredPath.test(path) || privatePath.test(path) || isHostConfig(path) || scriptControl(path))
    return { path, action: 'exclude', reason: '隐藏文件、宿主配置、缓存或敏感文件，不读取内容。' }
  if (nodeManifest.test(path))
    return { path, action: 'archive', reason: '不加载 Node.js 安装清单、依赖锁或生命周期命令。' }
  if (pythonStartup.test(path)) return { path, action: 'exclude', reason: 'Python 启动钩子，不读取内容。' }
  if (compiledPath.test(path)) return { path, action: 'exclude', reason: '编译产物或二进制程序，不读取内容。' }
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
    if (inherited) {
      row.reason = '继承上级目录的许可或署名文件。'
      row.sourcePath = source
    }
    result.push({ source, ...row })
  }
  for (const source of files.keys()) {
    if (!source.startsWith(prefix)) continue
    const path = source.slice(prefix.length)
    if (
      /[\\:\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some((part) => !part || ['.', '..', '__proto__'].includes(part)) ||
      privateContent(path)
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

export function sourceFileProblem(error: unknown) {
  if (error instanceof OutboundBlockedError || (error instanceof Error && error.name === 'AbortError')) throw error
  return error instanceof Error && /^\p{Script=Han}/u.test(error.message) && !privateContent(error.message)
    ? error.message : '未能读取文件，请核对来源版本、格式与访问权限。'
}

export async function collectFiles(plan: PlannedFile[], read: (source: string) => Promise<Uint8Array>) {
  const attachments: Record<string, string> = {}
  const fileEncodings: Record<string, 'base64'> = {}
  const archive: Record<string, string> = {}
  const inventory = plan.map(({ source, ...file }) => file)
  const optional = (file: ImportFile) => file.action === 'archive' && file.path !== 'component.json'
  const order = plan.map((_, i) => i).sort((a, b) => Number(optional(plan[a])) - Number(optional(plan[b])))
  for (const index of order) {
    const file = inventory[index]
    const { source } = plan[index]
    if (file.action === 'exclude') continue
    let bytes
    try { bytes = await read(source) }
    catch (error) {
      if (!optional(file)) throw error
      file.reason = sourceFileProblem(error)
      file.missing = true
      continue
    }
    if (programBytes(bytes) && file.path !== 'SKILL.md' && file.path !== 'component.json') {
      file.action = 'exclude'
      file.reason = '文件内容可能为编译程序或可加载模块，未保存原件。'
      continue
    }
    // Scan a lossy, NUL-stripped view too. A bad UTF-8 byte must not move
    // recognizable secrets into the private archive.
    if (sensitiveAttachment(file.path, Buffer.from(bytes).toString('utf8').replaceAll('\0', ''))) {
      if (file.path === 'SKILL.md' || file.path === 'component.json')
        throw new Error('组件声明疑似包含凭证。')
      file.action = 'exclude'
      file.reason = '文件疑似包含凭证，未保存原件。'
      continue
    }
    if (file.action === 'install' && file.path !== 'SKILL.md') {
      try {
        const encoded = encodeSkillFile(file.path, bytes)
        attachments[file.path] = encoded.content
        if (encoded.encoding) fileEncodings[file.path] = encoded.encoding
      } catch (error) {
        file.action = 'archive'
        file.reason = (error instanceof Error ? error.message : '无法安装附件。') + '仅保留原始字节。'
      }
    }
    file.bytes = bytes.byteLength
    file.sha256 = createHash('sha256').update(bytes).digest('hex')
    if (file.action === 'archive') archive[file.path] = Buffer.from(bytes).toString('base64')
  }
  return { attachments, inventory, ...(Object.keys(fileEncodings).length && { fileEncodings }), ...(Object.keys(archive).length && { archive }) }
}
