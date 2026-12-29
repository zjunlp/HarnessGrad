import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import { constants as bufferConstants } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants, closeSync, openSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { inspectZip } from './deploy-project.ts'
import type { Skill } from '../contract.ts'
import type { DeliveryFormat, DeliveryReport } from './delivery-contract.ts'
import {
  deepseekEntry, deepseekPaths, deepseekPayload, fixedFileDigest, fixedNativeDigest, nativeFiles,
} from './fixed-runtime.ts'
import { usesNode, usesPython } from './dependency-runtime.ts'
import { isExecutableScript } from './skill-files.ts'
import { detectDependencies } from './import-dependencies.ts'
import { isHarness } from './harness.ts'
import {
  archiveRuntime, deliveryProfiles, runtimeAvailability, runtimeReferences,
} from './environments/runtime-archive.ts'

type Target = DeliveryReport['target']
type Profiles = ReturnType<typeof deliveryProfiles>
const external = (profiles: Profiles) => profiles.some(p => p.components.some(c => c.type !== 'runtime'))
const needsNode = (profiles: Profiles) => profiles.some(p => p.runtimes.some(r => r.runtime === 'node'))

type Bundle = ReturnType<typeof inspectZip>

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

function plan(skills: Skill[], target: Target, format: Expanded, profiles: Profiles, license = approval): Plan | string {
  if (target.platform !== 'linux' || process.platform !== target.platform || process.arch !== target.arch ||
      !isHarness(target.harness)) return locked
  const result: Plan = {}
  if (format === 'standalone' && external(profiles))
    return '任务依赖无法随包提供的环境组件，请使用轻量包或环境包并另行配置。'
  if (needsNode(profiles)) {
    result.node = license('node', target.nodeSha256)
    if (!result.node) return '任务工具还需固定 Node.js 的分发授权和许可说明。'
  }
  for (const skill of skills) {
    const deps = detectDependencies(skill)
    if (usesPython({ ...skill, dependencies: deps }))
      return '未封存可分发的 Python 解释器、标准库与所需依赖。'
    if (deps.services.length || deps.network || deps.commands.some(cmd => cmd !== 'node') || deps.restrictions?.length)
      return '存在未封存的外部命令、服务、网络或不支持的运行要求。'
    if (deps.commands.includes('node')) {
      result.node = license('node', target.nodeSha256)
      if (!result.node) return '缺少固定 Node.js 的分发授权或许可说明。'
    }
  }
  if (format === 'standalone') {
    result.harness = license(target.harness, target.harnessSha256)
    if (!result.harness) return '缺少固定底座的分发授权或许可说明。'
    if (target.harness === 'deepseek-harness') {
      result.node = license('node', target.nodeSha256)
      if (!result.node) return 'DeepSeek Harness 需要固定 Node.js 的分发授权和许可说明。'
    }
  }
  return result
}

export function exportTarget(skills: Skill[], report: DeliveryReport, bin?: string, profiles: Profiles = []) {
  const target = report.target
  if (bin) target.harnessSha256 = fixedNativeDigest(target.harness, bin)
  if (needsNode(profiles) || skills.some(usesNode))
    target.nodeSha256 = fixedFileDigest(process.execPath)
  const dshNode = bin && target.harness === 'deepseek-harness' && fixedFileDigest(deepseekPaths(bin).node)
  if (dshNode) target.nodeSha256 ??= dshNode
  return dshNode
}

export function exportOptions(skills: Skill[], report: DeliveryReport, bin?: string, taskEnvironments?: Profiles) {
  const profiles = deliveryProfiles(taskEnvironments)
  const dshNode = exportTarget(skills, report, bin, profiles)
  const target = report.target
  const issue = runtimeAvailability(profiles)
  const note = (external(profiles) ? '另需自行提供其他任务环境组件。' : '') +
    (profiles.some(p => p.runtimes.some(r => r.runtime === 'python')) ? '需提供同版本同摘要的系统 Python 3。' : '')
  report.formats = [{ format: 'lightweight', available: true, reason: '需自备兼容的底座和运行依赖。' }]
  for (const format of ['environment', 'standalone'] as const) {
    const result = issue ?? (format === 'standalone' && dshNode && dshNode !== target.nodeSha256
      ? '底座与组件使用不同的 Node.js，当前独立包只支持同一份解释器。'
      : plan(skills, target, format, profiles))
    report.formats.push({
      format, available: typeof result !== 'string',
      reason: typeof result === 'string' ? result : (format === 'environment'
        ? '含展开的项目环境，需自备兼容底座。'
        : '附带已授权的固定底座，需自行配置凭据。') +
        '新增文件仅核对完整性。启动器和目标机环境未实测，轻量包的安装和业务结果仅适用于原受测环境。' + note,
    })
  }
}

// Only the verified lightweight ZIP can request a runtime. Resolve its exact
// lock against operator registrations and grants again on every download.
export function expandedArchive(bundle: Bundle, report: DeliveryReport, format: Expanded, bin?: string) {
  const { target } = report
  if (report.format !== 'lightweight' || bundle.sha256 !== report.archiveSha256 ||
      !report.formats.some(row => row.format === format && row.available)) throw new Error(locked)
  const grant = plan(bundle.skills, target, format, bundle.profiles)
  if (typeof grant === 'string') throw new Error(grant)
  return assemble(bundle, target, format, grant, bin)
}

function assemble(
  bundle: Bundle, target: Target, format: Expanded, grant: Plan,
  bin?: string, received?: Record<string, Uint8Array>,
) {
  const { archive: original, profiles } = bundle
  if (bundle.harness !== target.harness || bundle.harnessVersion !== target.version ||
      bundle.sha256 !== digest(original) || (bundle.harnessSha256 && bundle.harnessSha256 !== target.harnessSha256))
    throw new Error(locked)
  const files: Zippable = {}
  // Stored entries, no comments or extra fields. The end record is 22
  // bytes, each file has a 30-byte local and 46-byte central header.
  let total = 22
  const hashes = new Map<string, string>()
  const linked = new Map<string, string>()
  const add = (path: string, content: string | Uint8Array, executable = false, mode?: number) => {
    const bytes = typeof content === 'string' ? strToU8(content) : content
    const nameBytes = Buffer.byteLength(path)
    if (hashes.has(path)) throw new Error(locked)
    if (hashes.size >= 0xffff || nameBytes > 0xffff) throw new Error('文件数量或路径长度超出 ZIP32 上限。')
    total += 30 + 46 + 2 * nameBytes + bytes.byteLength
    checkExpandedSize(total)
    hashes.set(path, digest(bytes))
    files[path] = [bytes, { os: 3, attrs: (mode ?? (executable ? 0o100755 : 0o100644)) << 16 }]
  }
  add('lightweight.zip', original)
  for (const skill of bundle.skills) {
    const dir = 'skills/' + skill.name + '/'
    for (const [name, source] of Object.entries({ 'SKILL.md': skill.markdown, ...skill.files })) {
      const path = dir + name
      const mode = isExecutableScript(name, source) ? 0o100500 : undefined
      add('project/.agents/' + path, bundle.files[path], false, mode)
    }
  }
  if (bundle.files['AGENTS.md']) add('project/AGENTS.md', bundle.files['AGENTS.md'])
  const refs = runtimeReferences(profiles)
  const tools = refs.map(ref => {
    const { lock } = ref
    if (lock.runtime === 'node' && target.nodeSha256 !== lock.interpreter?.sha256) throw new Error(locked)
    checkExpandedSize(total + lock.payload.bytes + lock.dependencies.reduce((sum, r) => sum + r.bytes, 0))
    const { members, manifest } = archiveRuntime(ref, received)
    for (const { path, data, executable } of members) {
      add(path, data, executable, path.endsWith('/') ? 0o40755 : undefined)
    }
    return manifest
  })
  const python = refs.find(ref => ref.lock.runtime === 'python')?.lock.interpreter
  const isDsh = target.harness === 'deepseek-harness'
  const dsh = grant.harness && isDsh && bin ? deepseekPayload(bin) : undefined
  if (grant.node) {
    const bytes = readFileSync(dsh?.node ?? process.execPath)
    if (digest(bytes) !== target.nodeSha256) throw new Error(locked)
    add('runtime/bin/node', bytes, true, dsh ? statSync(dsh.node).mode : undefined)
    add('licenses/node.txt', grant.node)
  }
  if (grant.harness && dsh) {
    if (dsh.sha256 !== target.harnessSha256 || dsh.nodeSha256 !== target.nodeSha256) throw new Error(locked)
    // Preserve the verified npm layout including executable modes and
    // relative links. Do not include the adapter seed, npm cache or user home.
    for (const entry of dsh.entries) {
      const path = join(dsh.pkg, entry.path)
      const name = join('runtime/deepseek-harness/package', entry.path)
      if (entry.kind === 'directory') add(name + '/', '', false, entry.mode)
      else if (entry.kind === 'symlink') {
        if (readlinkSync(path) !== entry.value) throw new Error(locked)
        add(name, entry.value!, false, entry.mode)
        // sha256sum follows links on disk. The archive check below hashes
        // the original link text and Unix mode as stored in the ZIP.
        linked.set(name, fixedFileDigest(path))
      } else {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const bytes = readFileSync(fd)
          if (digest(bytes) !== entry.value) throw new Error(locked)
          add(name, bytes, false, entry.mode)
        } finally {
          closeSync(fd)
        }
      }
    }
    add('licenses/deepseek-harness.txt', grant.harness)
  } else if (grant.harness) {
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
  const cli = isDsh
    ? (dsh ? '"$root/runtime/bin/node" "$root/runtime/deepseek-harness/package/' + deepseekEntry + '"' : 'dsh') +
      ' --profile headless'
    : grant.harness ? '"$root/runtime/bin/' + target.harness + '"' : target.harness
  add('start.sh', [
    '#!/bin/sh', 'set -eu', 'cd -P -- "$(dirname -- "$0")"', 'root=$PWD',
    'sha256sum -c --quiet SHA256SUMS',
    ...(python ? ['echo "' + python.sha256 + '  /usr/bin/python3" | sha256sum -c --quiet'] : []),
    'if [ "${1:-}" = "--check" ]; then exit 0; fi',
    ...(grant.node ? ['export PATH="$root/runtime/bin:$PATH"'] : []),
    ...(tools.length ? ['export HG_TASK_TOOLS_ROOT="$root/runtime/tools"'] : []),
    'cd project', 'exec ' + cli + ' "$@"', '',
  ].join('\n'), true)
  add('environment.json', JSON.stringify({
    format, target: Object.fromEntries(Object.entries(target).sort()), lightweightSha256: bundle.sha256, verification: 'integrity-only',
    ...(tools.length && { tools }),
    requires: ['Linux', 'compatible system libraries', 'sh', 'sha256sum', 'model credentials',
      ...(python ? ['Python ' + python.version + ' ' + python.sha256] : []),
      ...(external(profiles) ? ['separate task environment services'] : []),
      ...(grant.harness ? [] : [target.harness + ' ' + target.version])],
  }, null, 2) + '\n')
  add('README.md', [
    '# ' + (grant.harness ? '完整独立包' : '完整环境包'),
    '目标为 Linux ' + target.arch + '，使用 ' + target.harness + ' ' + target.version + '。',
    grant.harness ? '底座和许可说明随包提供。' : '请自备上述版本的兼容底座并加入 PATH。',
    '需要兼容的系统库、sh、sha256sum、用户授权和模型配置。可离线展开，未附带模型或凭据。',
    ...(external(profiles) ? ['除任务工具外的环境组件需自行提供，服务配置和私有任务未随包交付。'] : []),
    ...(python ? ['请准备与环境清单中摘要一致的系统 Python ' + python.version + '。'] : []),
    ...(tools.length ? [
      '启动器设置 HG_TASK_TOOLS_ROOT，指向 runtime/tools。每个工具目录都有公开清单、许可和依赖。',
      '请审查工具后再使用。解压目录不提供受管工作区的只读隔离，工具内的固定挂载路径需要按原布局部署。',
      ...refs.map(({ lock }) => {
        const prefix = { python: '/usr/bin/python3 -EBS ', node: 'node ', data: '', native: '' }[lock.runtime]
        return (lock.runtime === 'data' ? '数据路径 ' : '工具入口 ') + prefix + '"$HG_TASK_TOOLS_ROOT/' +
          lock.id + '/payload' + (lock.entry ? '/' + lock.entry : '') + '"'
      }),
    ] : []),
    '在空目录解压，保留可执行权限。审查内容后运行 sh start.sh --check，确认完整性，再用 sh start.sh 启动。',
    '启动后请验证真实工具和公开任务。这里仅核对归档文件，不继承轻量包在受管环境中的权限和任务结论。',
    '关闭会话、备份新增工作文件后可移除本目录。保留 lightweight.zip 以便导回或重新验装。', '',
  ].join('\n'))
  add('SHA256SUMS', [...hashes].filter(([path]) => !path.endsWith('/'))
    .map(([path, sha]) => (linked.get(path) ?? sha) + '  ' + path + '\n').join(''))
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
      else if (/^licenses\/(node|codex|pi|opencode|deepseek-harness)\.txt$/.test(name)) {
        if (!size) throw invalid
      } else if (!name.startsWith('runtime/tools/')) return false
      return true
    },
  })
  const original = headers['lightweight.zip']
  if (!original) throw invalid
  return {
    original, sha256,
    check(bundle: Bundle, target: Target, bin: string) {
      if (bundle.sha256 !== digest(original)) throw invalid
      // License notices in a received package are inert text. They can
      // reproduce the original bytes but never authorize redistribution.
      const grant = plan(bundle.skills, target, format, bundle.profiles, (id, hash) => {
        const data = headers['licenses/' + id + '.txt']
        const text = hash && data && new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
        return text?.trim() && !text.includes('\0') ? text : undefined
      })
      if (typeof grant === 'string' ||
          assemble(bundle, target, format, grant, bin, headers).sha256 !== sha256)
        throw invalid
    },
  }
}
