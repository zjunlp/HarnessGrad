import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import { constants as bufferConstants } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import type { Skill } from '../contract.ts'
import type { DeliveryFormat, DeliveryReport } from './delivery-contract.ts'
import { fixedFileDigest, fixedNativeDigest, nativeFiles } from './fixed-runtime.ts'
import { isPythonHelper } from './bundle-files.ts'
import { detectDependencies } from './import-dependencies.ts'
import { isHarness } from './harness.ts'

type Target = DeliveryReport['target']
// fflate emits ZIP32. Node 26's fs.readFileSync (internal/fs/utils,
// kIoMaxLength) refuses regular files larger than a signed 32-bit size.
// Do not publish archives the same verifier cannot read back.
const expandedLimit = Math.min(0xffffffff, bufferConstants.MAX_LENGTH, 2 ** 31 - 1)
export function checkExpandedSize(size: number) {
  if (size > expandedLimit) throw new Error('完整交付包超出 ZIP32 或 Node.js 单文件读取上限。')
}
export type Expanded = Exclude<DeliveryFormat, 'lightweight'>
type Plan = { node?: string; harness?: string }
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const locked = '当前资源、平台或分发许可与导出条件不符，请重新核对。'

// Nothing in an uploaded manifest can supply a source path, an approval or
// a command. Only administrators can authorize an exact installed digest.
function approval(id: string, sha256?: string): string | undefined {
  if (!sha256) return
  try {
    const row = JSON.parse(process.env.HG_CUSTOMIZATION_REDISTRIBUTION ?? '{}')[id]
    if (row?.sha256 === sha256 && typeof row.notice === 'string' && row.notice.trim() &&
        row.notice.isWellFormed() && !row.notice.includes('\0')) return row.notice
  } catch {}
}

function plan(skills: Skill[], target: Target, format: Expanded, license = approval): Plan | string {
  if (target.platform !== 'linux' || process.platform !== target.platform || process.arch !== target.arch ||
      !isHarness(target.harness)) return locked
  const result: Plan = {}
  for (const skill of skills) {
    const deps = detectDependencies(skill)
    if (skill.kind === 'mcp' || skill.runtime?.python || skill.runtime?.packages?.length ||
        Object.keys(skill.files ?? {}).some(isPythonHelper) || deps.packages.length || deps.python.length)
      return '未封存可分发的 Python 解释器、标准库与所需依赖。'
    if (deps.services.length || deps.network || deps.commands.some(cmd => cmd !== 'node') || deps.notes.length)
      return '存在未封存的外部命令、服务、网络或待复核依赖。'
    if (deps.commands.includes('node')) {
      result.node = license('node', target.nodeSha256)
      if (!result.node) return '缺少固定 Node.js 的分发授权或许可说明。'
    }
  }
  if (format === 'standalone') {
    result.harness = license(target.harness, target.harnessSha256)
    if (!result.harness) return '缺少固定底座的分发授权或许可说明。'
  }
  return result
}

export function exportOptions(skills: Skill[], report: DeliveryReport, bin?: string) {
  const target = report.target
  if (bin) target.harnessSha256 = fixedNativeDigest(target.harness, bin)
  if (skills.some(skill => detectDependencies(skill).commands.includes('node')))
    target.nodeSha256 = fixedFileDigest(process.execPath)
  report.formats = [{ format: 'lightweight', available: true, reason: '需自备兼容的底座和运行依赖。' }]
  for (const format of ['environment', 'standalone'] as const) {
    const result = plan(skills, target, format)
    report.formats.push({
      format, available: typeof result !== 'string',
      reason: typeof result === 'string' ? result : (format === 'environment'
        ? '含展开的项目环境，需自备兼容底座。目标机待复验。'
        : '附带已授权的固定底座，需自行配置凭据。目标机待复验。'),
    })
  }
}

// Repackage the actual verified lightweight ZIP, never the current registry,
// a workspace, a model response, a home directory or a complete installation.
export function expandedArchive(
  original: Uint8Array, skills: Skill[], report: DeliveryReport, format: Expanded, bin?: string,
) {
  const { target } = report
  if (report.format !== 'lightweight' || digest(original) !== report.archiveSha256 ||
      !report.formats.some(row => row.format === format && row.available)) throw new Error(locked)
  const grant = plan(skills, target, format)
  if (typeof grant === 'string') throw new Error(grant)
  return assemble(original, target, format, grant, bin)
}

function assemble(original: Uint8Array, target: Target, format: Expanded, grant: Plan, bin?: string) {
  const files: Zippable = {}
  // Stored entries, no comments or extra fields. The end record is 22
  // bytes, each file has a 30-byte local and 46-byte central header.
  let total = 22
  const hashes = new Map<string, string>()
  const add = (path: string, content: string | Uint8Array, executable = false) => {
    const bytes = typeof content === 'string' ? strToU8(content) : content
    const nameBytes = Buffer.byteLength(path)
    if (hashes.size >= 0xffff || nameBytes > 0xffff) throw new Error('文件数量或路径长度超出 ZIP32 上限。')
    total += 30 + 46 + 2 * nameBytes + bytes.byteLength
    checkExpandedSize(total)
    hashes.set(path, digest(bytes))
    files[path] = [bytes, { os: 3, attrs: (executable ? 0o100755 : 0o100644) << 16 }]
  }
  add('lightweight.zip', original)
  for (const [path, bytes] of Object.entries(unzipSync(original))) {
    if (path.startsWith('skills/')) add('project/.agents/' + path, bytes)
    if (path === 'AGENTS.md') add('project/AGENTS.md', bytes)
  }
  if (grant.node) {
    const bytes = readFileSync(process.execPath)
    if (digest(bytes) !== target.nodeSha256) throw new Error(locked)
    add('runtime/bin/node', bytes, true)
    add('licenses/node.txt', grant.node)
  }
  if (grant.harness) {
    if (!bin || fixedNativeDigest(target.harness, bin) !== target.harnessSha256) throw new Error(locked)
    const paths = new Map([
      ['executable', 'bin/' + target.harness], ['package.json', 'bin/package.json'],
      ['bwrap', 'codex-resources/bwrap'], ['rg', 'codex-path/rg'], ['code-mode-host', 'bin/codex-code-mode-host'],
    ])
    const checks = nativeFiles(target.harness, bin).map(([role, path]) => {
      const name = paths.get(role)
      if (!name) throw new Error(locked)
      const bytes = readFileSync(path)
      add('runtime/' + name, bytes, role !== 'package.json')
      return [role, statSync(path).mode & 0o7777, digest(bytes)]
    })
    if (digest(JSON.stringify(checks)) !== target.harnessSha256) throw new Error(locked)
    add('licenses/' + target.harness + '.txt', grant.harness)
  }
  const cli = grant.harness ? '"$root/runtime/bin/' + target.harness + '"' : target.harness
  add('start.sh', [
    '#!/bin/sh', 'set -eu', 'cd -P -- "$(dirname -- "$0")"', 'root=$PWD',
    'sha256sum -c --quiet SHA256SUMS', 'if [ "${1:-}" = "--check" ]; then exit 0; fi',
    ...(grant.node ? ['export PATH="$root/runtime/bin:$PATH"'] : []),
    'cd project', 'exec ' + cli + ' "$@"', '',
  ].join('\n'), true)
  add('environment.json', JSON.stringify({
    format, target: Object.fromEntries(Object.entries(target).sort()), lightweightSha256: digest(original), verification: 'integrity-only',
    requires: ['Linux', 'compatible system libraries', 'sh', 'sha256sum', 'model credentials',
      ...(grant.harness ? [] : [target.harness + ' ' + target.version])],
  }, null, 2) + '\n')
  add('README.md', [
    '# ' + (grant.harness ? '完整独立包' : '完整环境包'),
    '目标为 Linux ' + target.arch + '，使用 ' + target.harness + ' ' + target.version + '。',
    grant.harness ? '底座和许可说明随包提供。' : '请自备上述版本的兼容底座并加入 PATH。',
    '需要兼容的系统库、sh、sha256sum、用户授权和模型配置。可离线展开，未附带模型或凭据。',
    '在空目录解压，保留可执行权限。审查内容后运行 sh start.sh --check，确认完整性，再用 sh start.sh 启动。',
    '启动后请验证真实工具和公开任务。这里仅核对归档文件，不继承轻量包在受管环境中的权限和任务结论。',
    '关闭会话、备份新增工作文件后可移除本目录。保留 lightweight.zip 以便导回或重新验装。', '',
  ].join('\n'))
  add('SHA256SUMS', [...hashes].map(([path, sha]) => sha + '  ' + path + '\n').join(''))
  const bytes = zipSync(files, { level: 0, mtime: new Date(2000, 0, 1) })
  if (bytes.byteLength !== total) throw new Error(locked)
  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    if (hashes.get(path) !== digest(data)) throw new Error(locked)
    hashes.delete(path)
  }
  if (hashes.size) throw new Error(locked)
  return { bytes, sha256: digest(bytes) }
}

// Accept only the exact layout emitted by this exporter. Reproduce it with
// trusted local binaries and compare the entire ZIP, including modes and all
// directory entries. Never execute the supplied start script or native bytes.
export function readExpansion(archive: Uint8Array, format: Expanded, checkBytes: (bytes: number) => void) {
  const invalid = new Error('完整交付包与声明形式、底座或项目文件不一致。')
  checkExpandedSize(archive.byteLength)
  const sha256 = digest(archive)
  let payload = 0
  const seen = new Set<string>()
  const headers = unzipSync(archive, {
    filter({ name, size, originalSize, compression }) {
      payload += size
      if (payload > archive.byteLength || compression !== 0 || originalSize !== size || seen.has(name)) throw invalid
      seen.add(name)
      if (name === 'lightweight.zip') checkBytes(size)
      else if (/^licenses\/(node|codex|pi|opencode)\.txt$/.test(name)) {
        if (!size) throw invalid
      } else return false
      return true
    },
  })
  const original = headers['lightweight.zip']
  if (!original) throw invalid
  return {
    original, sha256,
    check(skills: Skill[], target: Target, bin: string) {
      // License notices in a received package are inert text. They can
      // reproduce the original bytes but never authorize redistribution.
      const grant = plan(skills, target, format, (id, hash) => {
        const data = headers['licenses/' + id + '.txt']
        const text = hash && data && new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
        return text?.trim() && !text.includes('\0') ? text : undefined
      })
      if (typeof grant === 'string' || assemble(original, target, format, grant, bin).sha256 !== sha256)
        throw invalid
    },
  }
}
