import { hash } from 'node:crypto'
import { posix } from 'node:path'
import { classifyImport, noticeFile, sensitiveAttachment, sourceFileProblem } from './import-files.ts'
import type { ImportFile } from './import-contract.ts'
import { privateContent } from './planner-data.ts'
import { programBytes } from './skill-files.ts'

export const pluginManifest = /^(?:\.(?:claude|codex)-plugin\/)?plugin\.json$/
const usual = /^(?:readme(?:\.|$)|(?:assets|data|docs|examples|fonts|lib|references|resources|scripts|shared|templates)\/)/i
const prefix = (dir: string) => dir ? dir + '/' : ''

export function sourcePath(subdir: string, file: ImportFile) {
  return file.sourcePath ?? prefix(subdir) + file.path
}

// Discover data beside a child component without treating sibling Skills or
// nested plugins as its files. Only explicitly parsed manifests may cross the
// hidden-file boundary. Nothing in this list is implicitly installed.
export function relatedFiles(
  files: ReadonlyMap<string, unknown>, subdir: string, selected: ImportFile[], pluginRoot?: string,
) {
  const root = pluginRoot ?? (subdir.match(/^(?:(.*)\/)?skills\//)?.[1] ?? '')
  const seen = new Set(selected.map(f => sourcePath(subdir, f)))
  const related: ImportFile[] = []
  for (const source of files.keys()) {
    if (!source.startsWith(prefix(root)) || /[\\:\p{Cc}]/u.test(source) || privateContent(source) ||
        source.split('/').some(s => ['', '.', '..', '__proto__', 'constructor', 'prototype'].includes(s))) continue
    const local = source.slice(prefix(root).length)
    const metadata = pluginRoot !== undefined && pluginManifest.test(local)
    if (seen.has(source) || (!metadata && source.startsWith(prefix(subdir)))) continue
    if (!metadata && [...local.matchAll(/(^|\/)/g)].some(({ index }) => {
      const dir = prefix(root) + (index ? local.slice(0, index + 1) : '')
      return files.has(dir + 'SKILL.md') || (index && ['plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']
        .some(name => files.has(dir + name)))
    })) continue
    const row = classifyImport(local)
    if (!metadata && row.action === 'exclude') {
      related.push({ ...row, path: source })
      continue
    }
    related.push({ path: source, action: 'archive', reason: '插件目录中的原件，不随所选组件安装。' })
  }
  return { root, related }
}

export function checkOriginalPaths(paths: unknown): asserts paths is string[] | undefined {
  if (paths !== undefined && (!Array.isArray(paths) || new Set(paths).size !== paths.length ||
    paths.some(p => typeof p !== 'string' || !p || privateContent(p))))
    throw new Error('请提供原件清单中的路径，不要重复。')
}

// Selected installation files have already been read. Optional data cannot
// consume their quota or turn an otherwise complete import into a failure.
export async function collectRelated(
  related: ImportFile[], root: string, read: (path: string) => Promise<Uint8Array>,
  archive: Record<string, string>, remote: boolean, paths?: string[],
  componentDir?: string,
) {
  const priority = new Set(paths)
  const important = (f: ImportFile) => noticeFile.test(posix.basename(f.path))
  const rank = (f: ImportFile) => important(f) ? 0 : priority.has(f.path) ? 1 : 2
  for (const file of [...related].sort((a, b) => rank(a) - rank(b))) {
    if (file.action === 'exclude' || file.sha256) continue
    const relative = file.path.slice(prefix(root).length)
    if (remote && !priority.has(file.path) && !important(file) && !pluginManifest.test(relative) &&
        (paths !== undefined || !usual.test(relative))) {
      file.missing = true
      file.reason = '仅取得目录条目，可指定原路径补取同版本文件。'
      continue
    }
    try {
      const value = Buffer.from(await read(componentDir === undefined ? file.path : sourcePath(componentDir, file)))
      if (programBytes(value)) {
        file.action = 'exclude'
        file.reason = '文件内容可能为编译程序或可加载模块，未保存原件。'
        delete file.missing
        continue
      }
      if (sensitiveAttachment(file.path, value.toString().replaceAll('\0', ''))) {
        file.action = 'exclude'
        file.reason = '文件疑似包含凭证，未保存原件。'
        delete file.missing
        continue
      }
      archive[componentDir === undefined ? '/' + file.path : file.path] = value.toString('base64')
      file.bytes = value.length
      file.sha256 = hash('sha256', value)
      file.reason = '已取得原件，不随所选组件安装。'
      delete file.missing
    } catch (error) {
      file.missing = true
      file.reason = sourceFileProblem(error)
    }
  }
}
