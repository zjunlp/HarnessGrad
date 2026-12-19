import { execFile, type ExecFileException } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { OperationFacts, TaskReport } from '../../contract.ts'
import { pythonVersion } from '../dependency-runtime.ts'
import { fixedFileDigest } from '../fixed-runtime.ts'
import { nativeBubblewrap } from '../sandbox-launcher.ts'
import { ActorUnavailable } from '../trial-failure.ts'
import { analysisLimits } from '../resource-limits.ts'
import { ComponentInputError, type TaskProvider } from './component.ts'
import { EnvironmentIntegrityError } from './protocol.ts'
import { checksum, portablePath, requireRuntime, RuntimeIssue, runtimeTree } from './runtime-files.ts'

type Runtime = 'data' | 'native' | 'python' | 'node'
type Input = { source: string; sha256: string }
type Config = Input & {
  version: string
  runtime: Runtime
  entry?: string
  dependencies?: (Input & { name: string })[]
  produce?: string
  probe?: { args: string[]; expected: string; stdin?: string }
}
type Resource = ReturnType<typeof runtimeTree>
type Spec = {
  format: 1
  version: string
  runtime: Runtime
  entry?: string
  platform: 'linux'
  arch: string
  interpreter?: { version: string; sha256: string }
  payload: Resource
  dependencies: (Resource & { name: string })[]
}
export type RuntimeLock = Spec & { id: string; sha256: string }

const invalid = '运行时配置无效，请检查组件名称、版本、类型、来源、入口和固定摘要。'
const mismatch = '运行时与固定摘要不一致，请复核文件和执行权限。'
const idValid = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value) && portablePath(value)
const hashValid = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const fields = (value: unknown, keys: string[]) =>
  value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k))

function validate(config: Config) {
  requireRuntime(fields(config, ['source', 'sha256', 'version', 'runtime', 'entry', 'dependencies', 'probe', 'produce']) &&
    typeof config.source === 'string' && hashValid(config.sha256) &&
    typeof config.version === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(config.version) &&
    portablePath(config.version) && ['data', 'native', 'python', 'node'].includes(config.runtime) &&
    (config.entry === undefined || portablePath(config.entry)), invalid)
  const deps = config.dependencies ?? []
  requireRuntime(Array.isArray(deps) && deps.every(d => fields(d, ['name', 'source', 'sha256']) &&
    idValid(d.name) && hashValid(d.sha256) && typeof d.source === 'string') &&
    new Set(deps.map(d => d.name)).size === deps.length, '运行时依赖配置或摘要无效，依赖名不能重复。')
  if (config.produce !== undefined)
    requireRuntime(config.runtime !== 'data' && portablePath(config.produce), invalid)
  const probe = config.probe
  if (probe !== undefined) requireRuntime(config.runtime !== 'data' && fields(probe, ['args', 'expected', 'stdin']) &&
    Array.isArray(probe.args) && probe.args.every(a => typeof a === 'string' && !a.includes('\0')) &&
    typeof probe.expected === 'string' && (probe.stdin === undefined || typeof probe.stdin === 'string'),
  '工具验收需要参数数组和预期标准输出。')
}

export function interpreter(runtime: Runtime) {
  if (runtime !== 'node' && runtime !== 'python') return
  try {
    const version = runtime === 'node' ? process.versions.node : pythonVersion()
    if (!version) throw new Error()
    return { version, sha256: fixedFileDigest(runtime === 'node' ? process.execPath : '/usr/bin/python3') }
  } catch {
    throw new RuntimeIssue('无法确认运行时所需的解释器或版本。')
  }
}

function inspect(config: Config, directory?: string): Spec {
  const { runtime, version, entry } = config
  requireRuntime(process.platform === 'linux', '运行时组件仅支持 Linux。')
  const payload = runtimeTree(config.source, directory && join(directory, 'payload'))
  requireRuntime(payload.sha256 === config.sha256, mismatch)
  requireRuntime(payload.directory ? !!entry || runtime === 'data' : entry === undefined, invalid)
  if (entry || runtime === 'native') {
    try {
      const info = statSync(entry ? join(config.source, entry) : config.source)
      if (!info.isFile() || (runtime === 'native' && !(info.mode & 0o111))) throw new Error()
    } catch {
      throw new RuntimeIssue('运行时入口缺失或不可执行。')
    }
  }
  if (directory && config.dependencies?.length) mkdirSync(join(directory, 'deps'), { mode: 0o700 })
  const dependencies = (config.dependencies ?? []).map(dep => {
    try {
      const data = runtimeTree(dep.source, directory && join(directory, 'deps', dep.name))
      requireRuntime(data.sha256 === dep.sha256, mismatch)
      return { name: dep.name, ...data }
    } catch {
      throw new RuntimeIssue('运行时依赖 ' + dep.name + ' 缺失、不可用或摘要不符。')
    }
  }).sort((a, b) => a.name < b.name ? -1 : 1)
  const engine = interpreter(runtime)
  return {
    format: 1, version, runtime, ...(entry && { entry }), platform: 'linux', arch: process.arch,
    ...(engine && { interpreter: engine }), payload, dependencies,
  }
}

function lock(id: string, spec: Spec): RuntimeLock {
  requireRuntime(idValid(id), invalid)
  return { id, ...spec, sha256: checksum(JSON.stringify({ id, ...spec })) }
}

export function runtimeLock(id: string, config: Record<string, unknown>, directory?: string) {
  validate(config as Config)
  return lock(id, inspect(config as Config, directory))
}

// Interpret stored evidence as data only. Never let a report provide host
// sources, private smoke test arguments, command lines or extra attachments.
export function readRuntimeLock(value: unknown): RuntimeLock {
  const item = value as RuntimeLock
  const resource = (r: Resource) => {
    requireRuntime(r && hashValid(r.sha256) && typeof r.directory === 'boolean' &&
      Number.isSafeInteger(r.files) && r.files > 0 && Number.isSafeInteger(r.bytes) && r.bytes >= 0, invalid)
    return { sha256: r.sha256, directory: r.directory, files: r.files, bytes: r.bytes }
  }
  requireRuntime(item?.format === 1 && item.platform === 'linux' && idValid(item.arch) &&
    Array.isArray(item.dependencies), invalid)
  const { version, runtime, entry, platform, arch, interpreter: engine } = item
  const dependencies = item.dependencies.map(d => ({ name: d?.name, ...resource(d) }))
  const payload = resource(item.payload)
  validate({ version, runtime, entry, source: '', sha256: payload.sha256,
    dependencies: dependencies.map(({ name, sha256 }) => ({ name, sha256, source: '' })) })
  if (engine) requireRuntime(typeof engine.version === 'string' && /^\d+\.\d+\.\d+$/.test(engine.version) &&
    hashValid(engine.sha256), invalid)
  requireRuntime(!!engine === (runtime === 'python' || runtime === 'node'), invalid)
  const result = lock(item.id, {
    format: 1, version, runtime, ...(entry && { entry }), platform, arch,
    ...(engine && { interpreter: { version: engine.version, sha256: engine.sha256 } }), payload, dependencies,
  })
  requireRuntime(result.sha256 === item.sha256, mismatch)
  return result
}

export function runtimeManifest(report?: TaskReport): RuntimeLock[] {
  return (report?.components ?? []).flatMap(component => {
    if (component.type !== 'runtime') return []
    const result = readRuntimeLock(component.details?.lock)
    requireRuntime(result.id === component.id, invalid)
    return [result]
  })
}

function command(item: RuntimeLock) {
  const entry = join('/tools', item.id, 'payload', item.entry ?? '')
  if (item.runtime === 'python') return ['/bin/python3', '-EBS', entry]
  if (item.runtime === 'node') return ['/bin/node', entry]
  return [entry]
}

function instructions(item: RuntimeLock) {
  return [
    (item.runtime === 'data' ? '只读数据路径 ' : '终端工具入口 ') + command(item).join(' '),
    ...item.dependencies.map(d => '只读依赖 ' + d.name + ' 位于 /tools/' + item.id + '/deps/' + d.name),
  ].join('\n')
}

const launch = promisify(execFile)
async function execute(directory: string, item: RuntimeLock, input: { args: string[]; stdin?: string }, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const limits = analysisLimits()
  const child = launch(nativeBubblewrap(), [
    '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
    '--disable-userns', '--cap-drop', 'ALL', '--clearenv', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind-try', '/usr/lib64', '/usr/lib64',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', '../bin', '/usr/bin',
    '--ro-bind', '/usr/bin/python3', '/bin/python3', '--ro-bind', process.execPath, '/bin/node',
    '--proc', '/proc', '--dev', '/dev', '--size', String(limits.scratch), '--tmpfs', '/tmp', '--chdir', '/tmp',
    '--ro-bind', directory, '/tools/' + item.id, '--remount-ro', '/', '--', ...command(item), ...input.args,
  ], { signal, cwd: '/', env: {}, timeout: limits.timeout, maxBuffer: limits.output, killSignal: 'SIGKILL', encoding: 'buffer' })
  child.child.stdin?.on('error', () => {}).end(input.stdin ?? '')
  return (await child).stdout
}

async function verify(directory: string, item: RuntimeLock, probe: NonNullable<Config['probe']>, signal?: AbortSignal) {
  try {
    const bytes = await execute(directory, item, probe, signal)
    if (!bytes.equals(Buffer.from(probe.expected))) throw new Error()
  } catch {
    signal?.throwIfAborted()
    throw new RuntimeIssue('工具隔离验收未通过，请检查 Bubblewrap、入口、依赖、资源限制和预期输出。')
  }
}

function argumentsFor(input: unknown) {
  const params = input as { args: string[]; stdin?: string }
  if (!fields(input, ['args', 'stdin']) || !Array.isArray(params.args) ||
      params.args.some(a => typeof a !== 'string' || a.includes('\0')) ||
      (params.stdin !== undefined && typeof params.stdin !== 'string'))
    throw new ComponentInputError('请提供 args 字符串数组和可选的 stdin 文本。',
      { effect: 'blocked', reason: 'invalid_input', recovery: ['run'] })
  return params
}

// A managed command runs offline with only ephemeral writable storage.
// Report the failure class, never stderr, stdin, paths or the command line.
function commandError(error: unknown) {
  const { code, signal, killed } = error as ExecFileException
  const issue = (reason: string, message: string) =>
    new ComponentInputError(message, { effect: 'none', reason, recovery: ['run'] })
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return issue('command_output_limit', '受管命令输出过大，请减少输出后重试。')
  if (killed && signal === 'SIGKILL' && analysisLimits().timeout)
    return issue('command_timeout', '受管命令执行超时，请减少单次处理量后重试。')
  if (signal) return issue('command_signalled', '受管命令被信号中断，请检查输入和资源占用。')
  if (typeof code === 'number')
    return issue('command_failed', '受管命令退出码为 ' + code + '，请核对参数、标准输入和依赖。')
  return error
}

export const runtimeProvider: TaskProvider = options => {
  const config = structuredClone(options) as Config
  validate(config)
  const spec = inspect(config)
  const { produce } = config
  return {
    ...(produce && { requiredOutputs: [produce] }),
    identity: { ...spec, ...((produce || config.probe) && { limits: analysisLimits(), sandbox: fixedFileDigest(nativeBubblewrap()) }), ...(config.probe && { probeDigest: checksum(JSON.stringify(config.probe)) }) },
    async open({ id, signal }) {
      signal?.throwIfAborted()
      const item = lock(id, spec)
      let directory: string | undefined
      try {
        directory = mkdtempSync(join(realpathSync(tmpdir()), 'hg-runtime-'))
        const root = directory
        const current = runtimeLock(id, config, root)
        requireRuntime(item.sha256 === current.sha256, mismatch)
        const products = new Set<string>()
        const snapshot = runtimeTree(root).sha256
        if (config.probe) await verify(root, item, config.probe, signal)
        signal?.throwIfAborted()
        return {
          mounts: [{ source: root, target: '/tools/' + id }],
          instructions: instructions(item),
          ...(produce && {
            tools: { run: '必须通过下列受管命令生成 ' + produce +
              '。参数为 {"args":["参数"],"stdin":"可选输入"}，仅传入口之后的参数。把 JSON 参数放在单引号内，命令末尾追加 ' +
              '--bytes > /tmp/' + id + '.out && cat /tmp/' + id + '.out > /work/' + produce +
              '。失败时查看标准错误中的提示。只在终端直接运行工具无法提供调用凭据。' },
            facts: (_tool: string, result: unknown): OperationFacts => ({
              effect: 'none',
              ...(result && typeof result === 'object' && 'dataBase64' in result && typeof result.dataBase64 === 'string'
                ? { outputBytes: Buffer.byteLength(result.dataBase64, 'base64') } : {}),
            }),
            async invoke(_tool: string, value: unknown) {
              const input = argumentsFor(value)
              try {
                const bytes = await execute(root, item, input, signal)
                products.add(checksum(bytes))
                return { dataBase64: bytes.toString('base64') }
              } catch (error) {
                signal?.throwIfAborted()
                throw commandError(error)
              }
            },
          }),
          async finish(answer) {
            if (runtimeTree(root).sha256 !== snapshot) throw new EnvironmentIntegrityError()
            const details = { lock: item, probe: config.probe ? 'pass' : 'not-configured' }
            if (produce) {
              const file = answer.artifacts?.[produce]
              const digest = typeof file === 'string' && checksum(Buffer.from(file,
                answer.artifactEncodings?.[produce] === 'base64' ? 'base64' : 'utf8'))
              const matched = !!digest && products.has(digest)
              return {
                status: matched ? 'pass' : 'fail',
                reason: matched ? '已核对工具、依赖和交付文件的输出摘要。' : '缺少与交付文件内容匹配的受管工具调用。',
                details: { ...details, artifact: produce, outputs: [...products], matched },
              }
            }
            return {
              status: 'pass',
              reason: config.probe ? '运行时摘要及工具隔离验收通过。' : '运行时与依赖摘要一致，未执行工具验收。',
              details,
            }
          },
          async close() { rmSync(root, { recursive: true, force: true }) },
        }
      } catch (error) {
        if (directory) rmSync(directory, { recursive: true, force: true })
        signal?.throwIfAborted()
        throw new ActorUnavailable(error instanceof RuntimeIssue ? error : new RuntimeIssue('无法准备只读运行时。'))
      }
    },
  }
}
