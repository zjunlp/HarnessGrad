import { hash } from 'node:crypto'
import { posix } from 'node:path'
import type { Skill } from '../contract.ts'
import { componentDigest } from './components.ts'
import type { ComponentOriginals, ImportFile } from './import-contract.ts'
import { noticeFile, sensitiveAttachment } from './import-files.ts'
import { sourcePath } from './import-related.ts'
import { privateContent } from './planner-data.ts'
import { skillFileBytes, skillFileInfo } from './skill-files.ts'

// For each notice name the nearest ancestor wins, as in planFiles.
export function applicable(path: string, files: { path: string }[]) {
  const selected = new Map<string, string>()
  for (let dir = posix.dirname(path);;) {
    for (const file of files) {
      const key = posix.basename(file.path).toLowerCase()
      if (!selected.has(key) && noticeFile.test(key) && posix.dirname(file.path) === dir) selected.set(key, file.path)
    }
    if (dir === '.' || dir === '/') break
    dir = posix.dirname(dir)
  }
  return [...selected.values()].sort()
}

export function originalIndex(skill: Skill, source?: ComponentOriginals) {
  const subdir = source?.subdir ?? ''
  const installed: ImportFile[] = source?.inventory.files ?? ['SKILL.md', ...Object.keys(skill.files ?? {})].map(path =>
    ({ path, action: 'install', ...skillFileInfo(skill, path) }))
  const entries = [
    ...installed.map(file => ({ file, path: sourcePath(subdir, file), key: file.path })),
    ...source?.inventory.related?.map(file => ({ file, path: file.path, key: '/' + file.path })) ?? [],
  ]
  const files = entries.map(({ file, path }) => ({
    path, ...(file.action === 'install' && { target: file.path }),
    action: file.action, sha256: file.sha256, bytes: file.bytes, reason: file.reason, missing: file.missing,
  }))
  const origin = skill.origin!
  const componentSha256 = componentDigest(skill)
  const all = new Map(entries.map(entry => [entry.path, entry]))
  if (all.size !== entries.length) throw new Error('原件路径重复，请核对目录。')
  function load(path: string) {
    const row = all.get(path)
    if (!row) throw new Error('该版本的原件清单中没有此路径，请核对原路径。')
    const { file, key } = row
    if (file.missing || !file.sha256 || file.action === 'exclude') throw new Error(file.reason ?? '未取得原件。')
    const value = source?.archive?.[key]
    if (file.action === 'archive' && typeof value !== 'string') throw new Error('已保存的原件缺失。')
    const data = file.action === 'archive' ? Buffer.from(value!, 'base64') : skillFileBytes(skill, key)
    if (file.bytes !== data.length || hash('sha256', data) !== file.sha256)
      throw new Error('已保存的原件缺失或摘要不一致。')
    if (privateContent(path) || sensitiveAttachment(path, data.toString().replaceAll('\0', '')))
      throw new Error('原件包含受保护信息，不能使用。')
    return data
  }
  function read(path: string) {
    const bytes = load(path)
    const terms = applicable(path, files)
    const common = applicable(subdir ? subdir + '/SKILL.md' : 'SKILL.md', files)
    const notices = terms.flatMap(path => {
      const sha256 = all.get(path)!.file.sha256
      if (!sha256) return []
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(load(path))
        return !text.includes('\0') ? [{ path, text, sha256 }] : []
      } catch { return [] }
    })
    const separate = terms.length !== notices.length || terms.length !== common.length || common.some((s, i) => terms[i] !== s)
    return { path, subdir, bytes, origin, componentSha256, sha256: all.get(path)!.file.sha256!, notices,
      ...(separate && { separateTerms: true as const }) }
  }
  const scope = source?.inventory.related?.length ? 'component-and-related'
    : files.some(file => file.action !== 'install') ? 'component' : 'installed'
  return { view: { subdir, files, origin, componentSha256, scope }, read }
}
