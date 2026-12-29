import { analysisLimits } from './resource-limits.ts'
import { execFile, type ExecFileException } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { argumentDigest } from './tool-operations.ts'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { Harness, Skill } from '../contract.ts'
import type { Install } from './delivery.ts'
import type { BoundScript } from './delivery-bindings.ts'
import type { ComponentFixture, DeliveryEntry, DeliveryReport, ProbeResult } from './delivery-contract.ts'
import { gradeFiles, validateFileTask } from './file-task.ts'
import { privateContent } from './planner-data.ts'
import { researchSecret } from './research-privacy.ts'
import { mcpServerId, readInstalledMcp } from './mcp.ts'
import { check, needsTerminal, unresolvedCalls } from './delivery-report.ts'
import { probeTerminal, terminalCommand } from './delivery-terminal.ts'

type Script = Exclude<ComponentFixture, { tool: string }> & { component: string; entry: string; argv?: string[] }
type Mcp = Extract<ComponentFixture, { tool: string }> & { component: string }
export type Probe = Script | Mcp
export type InstallProbe = (Probe | BoundScript) & {
  sha256?: string
  source?: DeliveryEntry['source']
}

export function protectedVector(value: unknown, ...keys: (string | undefined)[]) {
  return researchSecret(value) || keys.some(key => key && privateContent(value, key))
}

// The terminal probe runs a fixed entry with arguments supplied as data.
// A path may only refer to declared inputs or outputs in the isolated job.
export function validProbeArgs(argv: unknown, inputs: Record<string, string>, outputs: string[]) {
  const paths = new Set([...Object.keys(inputs), ...outputs])
  return Array.isArray(argv) && argv.every(arg => {
    if (typeof arg !== 'string' || !/^[\p{L}\p{M}\p{N}_.\/@%+=:, -]+$/u.test(arg)) return false
    return arg.split('=').every(value => value !== '..' && (!value.includes('/') || paths.has(value)))
  })
}

export function parseProbes(value: unknown, report: DeliveryReport, ...keys: (string | undefined)[]): Probe[] {
  const invalid = new Error('请核对入口、参数与样例。仅核实调用时脚本 outputs 填 {}，MCP 省略 expectedText。')
  if (!Array.isArray(value) || !value.length || value.length > report.entries.length) throw invalid
  const used = new Set<DeliveryEntry>()
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || protectedVector(row, ...keys)) throw invalid
    const entry = report.entries.find(item => row.component === item.component &&
      (item.kind === 'mcp' ? 'tool' in row : item.entry === row.entry))
    if (!entry || used.has(entry)) throw invalid
    used.add(entry)
    if (entry.kind === 'mcp') {
      if (Object.keys(row).some(key => !['component', 'tool', 'arguments', 'expectedText'].includes(key)) ||
          typeof row.tool !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(row.tool) ||
          (row.expectedText !== undefined && typeof row.expectedText !== 'string') || !row.arguments || typeof row.arguments !== 'object' ||
          Array.isArray(row.arguments)) throw invalid
    } else {
      if (Object.keys(row).some(key => !['component', 'entry', 'argv', 'inputs', 'outputs', 'evaluators', 'encodings'].includes(key))) throw invalid
      // An empty output map requests a call without an output comparison.
      const callOnly = row.outputs && !Object.keys(row.outputs).length
      if (callOnly && row.evaluators) throw invalid
      validateFileTask({ inputs: row.inputs, outputs: row.outputs, evaluators: row.evaluators, encodings: row.encodings,
        ...(callOnly && { outputMode: 'open' }) })
      const outputs = Object.keys(row.outputs)
      if (row.argv !== undefined && !validProbeArgs(row.argv, row.inputs, outputs)) throw invalid
      for (const path of Object.keys(row.encodings ?? {})) {
        const data = Object.hasOwn(row.inputs, path) ? row.inputs[path] : row.outputs[path]
        if (protectedVector(Buffer.from(data, 'base64').toString('utf8').replaceAll('\0', ''), ...keys))
          throw invalid
      }
    }
  }
  return value
}

// Execute only the checked, installed command. Multiple servers share one
// project file, so a probe must select the entry belonging to this component.
function portableArgs(input: Install, skill: Skill, harness: Harness): string[] {
  const { config } = readInstalledMcp(input.project, input.skills!, harness)
  const name = mcpServerId(skill.name, harness)
  if (harness === 'codex') {
    const section = config.split('[mcp_servers.' + name + ']\n')[1].split('\n\n')[0]
    return JSON.parse(section.match(/^args = (.+)$/m)![1])
  }
  const json = JSON.parse(config)
  if (harness === 'deepseek-harness')
    return json[0].insert.find((item: { config: { serverName: string } }) => item.config.serverName === name).config.args
  return harness === 'pi' ? json.mcpServers[name].args : json.mcp.servers[name].command.slice(1)
}

const processLimit = 2048

// execFile errors include the command, Python source and possibly private
// paths. Only our synthetic boundary check can attribute stderr to bwrap.
// A service can print any diagnostics it wants.
class IsolationFailure extends Error {}

function isolationFailure(error: ExecFileException, launcherOutput?: string) {
  if (error.code === 'EAGAIN' || /^bwrap: [^\r\n]+: Resource temporarily unavailable\n?$/.test(launcherOutput ?? ''))
    return new IsolationFailure('系统资源暂不可用。请检查同一用户的进程和线程总数（探针上限 ' + processLimit + '），减少并行任务后重试。')
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new IsolationFailure('隔离命令输出超过限制。')
  if (error.killed || error.signal) return new IsolationFailure('隔离进程被终止，请检查时限和资源。')
  if (typeof error.code === 'string' || launcherOutput?.startsWith('bwrap:') || launcherOutput?.startsWith('prlimit:'))
    return new IsolationFailure('无法启动隔离环境，请检查 Bubblewrap、prlimit 和系统限制。')
  return new IsolationFailure('隔离命令异常退出。')
}

function isolated(input: Install, args: string[], target: { canary: string } | { request: string; result: ProbeResult }) {
  const { signal, launcher } = input
  if (!launcher || !isAbsolute(launcher)) throw new IsolationFailure('缺少已校验的 Bubblewrap。')
  signal.throwIfAborted()
  const limits = analysisLimits()
  const boundary = 'canary' in target
  return new Promise<string>((resolve, reject) => {
    let writeFailed = false
    const child = execFile('/usr/bin/prlimit', [
      '--as=' + limits.memory, '--nproc=' + processLimit, '--', launcher, ...args,
    ], {
      cwd: boundary ? target.canary : input.project, signal, env: {}, encoding: 'utf8',
      timeout: limits.timeout, maxBuffer: limits.output, killSignal: 'SIGKILL',
    }, (error, output, stderr) => {
      // A failed launcher can close stdin before reporting the cause. Keep
      // that diagnosis, and never accept a response to a failed write.
      if (!boundary) {
        const result = target.result
        result.exitCode = error ? typeof error.code === 'number' ? error.code : null : 0
        if (error?.signal) result.signal = error.signal
        if (typeof error?.code === 'string') result.errorCode = error.code
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') result.unavailable = '隔离命令输出达到接收上限，已截断。'
        if (!protectedVector(output)) result.stdout = output
        else result.unavailable = '标准输出含受保护内容。'
        // stderr can include launcher diagnostics that reference the host.
        if (stderr && (protectedVector(stderr) || stderr.includes(input.project) || stderr.includes(launcher) ||
          /^(?:bwrap|prlimit):/m.test(stderr)))
          result.unavailable = (result.unavailable ?? '') + '标准错误含受保护内容或宿主启动信息。'
        else result.stderr = stderr
      }
      if (error) reject(isolationFailure(error, boundary ? stderr : undefined))
      else if (writeFailed) reject(new IsolationFailure('无法写入隔离进程。'))
      else resolve(output)
    })
    child.stdin?.on('error', () => { writeFailed = true })
    if (boundary) child.stdin?.end()
    else child.stdin?.end(target.request)
  })
}

async function checkedMcp(probe: () => Promise<boolean>, pass: string, fail: string) {
  try {
    return await probe() ? check('pass', pass) : check('fail', fail + '返回值未通过核对。')
  } catch (error) {
    return check('fail', fail + (error instanceof IsolationFailure ? error.message : '请检查探针环境和返回格式。'))
  }
}

// Reuse the exact portable command in a separate synthetic project. Never
// alter the component under test or trust its own claims about restrictions.
async function probeMcpBoundary(input: Install, skill: Skill, args: string[]) {
  const project = await mkdtemp(join(tmpdir(), 'hg-mcp-boundary-'))
  try {
    const marker = randomUUID()
    const dir = join(project, '.agents/skills', skill.name)
    const entry = join(dir, skill.entry!)
    await mkdir(dirname(entry), { recursive: true })
    await writeFile(join(dir, 'canary'), marker)
    await writeFile(join(project, 'private'), marker)
    await writeFile(entry, [
      'import errno, socket', 'from pathlib import Path',
      'f = Path(".agents/skills/' + skill.name + '/canary")', 'value = f.read_text()',
      'assert not Path("private").exists()',
      'try: f.write_text("changed")', 'except OSError as e: assert e.errno in (errno.EPERM, errno.EACCES, errno.EROFS)',
      'else: raise RuntimeError()',
      'for family in (socket.AF_INET, socket.AF_UNIX):', '    try: socket.socket(family)',
      '    except PermissionError: pass', '    else: raise RuntimeError()', 'print(value)',
    ].join('\n'))
    return (await isolated(input, args, { canary: project })).trim() === marker
  } finally {
    await rm(project, { force: true, recursive: true })
  }
}

async function probeMcp(input: Install, args: string[], probe: Mcp, entry: DeliveryEntry, diagnostic: ProbeResult) {
  const calls = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'delivery', version: '1' } } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: probe.tool, arguments: probe.arguments } },
  ]
  const data = calls.map(call => JSON.stringify({ jsonrpc: '2.0', ...call })).join('\n') + '\n'
  entry.invocation = check('uncertain', '已发起便携 MCP 检查，未能从响应中核实指定调用。')
  diagnostic.request = data
  const output = await isolated(input, args, { request: data, result: diagnostic })
  const rows = output.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.id !== undefined)
  const reply = (id: number) => rows.find(row => row.id === id)?.result
  const result = reply(3)
  const called = rows.length === 3 && rows.every(row => row.jsonrpc === '2.0' && !row.error) &&
    reply(1)?.protocolVersion && reply(2)?.tools?.some((tool: {name: string}) => tool.name === probe.tool) &&
    result && !result.isError && Array.isArray(result.content)
  entry.invocation = called ? check('pass', '便携 MCP 入口已响应指定工具调用。')
    : check('fail', '未能通过便携 MCP 入口成功调用指定工具。')
  if (probe.expectedText === undefined) return !!called
  return called && result.content.length === 1 && result.content[0].type === 'text' &&
    result.content[0].text === probe.expectedText
}

export async function probeEntries(input: Install, report: DeliveryReport, probes: InstallProbe[] = [], authorize?: () => void,
  onProbe?: (result: ProbeResult) => void,
) {
  input.signal.throwIfAborted()
  authorize?.()
  if (needsTerminal(input.skills ?? []) || report.terminal.status !== 'not-applicable')
    await probeTerminal(input, report)
  for (const row of report.entries) {
    input.signal.throwIfAborted()
    authorize?.()
    const probe = probes.find(p => p.component === row.component && ('tool' in p || p.entry === row.entry))
    if (probe) {
      row.probeSha256 = probe.sha256 ?? argumentDigest(probe)
      row.source = probe.source ?? 'operator'
    }
    const skill = input.skills!.find(s => s.name === row.component)!
    const diagnostic: ProbeResult = {
      component: row.component, entry: row.entry, probeSha256: row.probeSha256, source: row.source,
      ...(probe && 'caseId' in probe && { caseId: probe.caseId }),
    }
    if (row.kind === 'mcp') {
      const args = portableArgs(input, skill, report.target.harness)
      row.permissions = await checkedMcp(() => probeMcpBoundary(input, skill, args),
        '便携 MCP 命令允许读取组件，禁止改写、读取其他项目文件和创建网络套接字。',
        '便携 MCP 隔离探针失败，已停止该服务的工具检查。')
      input.signal.throwIfAborted()
      if (row.permissions.status !== 'pass' || !probe || !('tool' in probe)) continue
      authorize?.()
      row.tool = await checkedMcp(() => probeMcp(input, args, probe, row, diagnostic),
        '已通过便携 stdio 命令调用 MCP 工具 ' + probe.tool + ' 并核对返回文本。',
        'MCP 独立检查未通过。')
      onProbe?.(diagnostic)
      if (row.tool.status === 'pass' && probe.expectedText === undefined)
        row.tool = check('not-applicable', '本次仅核实 MCP 工具调用，未核对响应内容。')
    } else {
      row.permissions = { ...report.permissions, detail: '共享终端。' + report.permissions.detail }
      if (!probe || !('entry' in probe) || report.permissions.status !== 'pass') continue
      if ('authorized' in probe && !probe.authorized()) {
        row.tool = check('uncertain', '公开样例使用权限已变化，未派发入口检查。')
        continue
      }
      // Only expose the public file contract to the terminal. Reuse the same
      // host-side comparators as normal grading for the expected artifacts.
      const files = 'files' in probe ? probe.files
        : { inputs: probe.inputs, outputs: Object.keys(probe.outputs), encodings: probe.encodings }
      const argv = probe.argv ?? []
      if (!validProbeArgs(argv, files.inputs, files.outputs)) throw new Error('请核对入口参数和文件路径。')
      const command = [row.kind === 'node' ? 'node' : 'python3',
        '.agents/skills/' + row.component + '/' + row.entry, ...argv.map(arg => arg.includes(' ') ? "'" + arg + "'" : arg)].join(' ')
      const submitted = files.outputs.length || Object.keys(files.inputs).length ? files : undefined
      diagnostic.command = command
      const answer = await terminalCommand(input, submitted, () => command, report.target,
        onProbe && (trace => { diagnostic.trace = trace })).catch(() => undefined)
      if (onProbe) {
        if (answer) {
          const { artifacts, artifactEncodings, artifactOmissions } = answer
          Object.assign(diagnostic, { artifacts, artifactEncodings, artifactOmissions })
        } else diagnostic.unavailable = '终端检查未完成，未取得完整返回。'
        if (!('authorized' in probe) || probe.authorized()) onProbe(diagnostic)
      }
      input.signal.throwIfAborted()
      const calls = answer?.executions?.filter(call => call.kind === row.kind &&
        call.component === row.component && call.entry === row.entry)
      if (!answer) {
        row.invocation = check('uncertain', '本次终端检查未完成，无法确认入口是否启动。')
      } else if (!calls?.length) {
        row.invocation = check('uncertain', '没有观察到指定脚本的调用。')
      } else if (unresolvedCalls(calls)) {
        // Expose structured diagnostics only. The operator's inputs and
        // command output must stay out of the exportable report.
        const failure = answer.trace?.calls.findLast(c => c.status === 'failed' &&
          c.component === row.component && c.kind === row.kind && c.entry === row.entry)
        const exit = typeof failure?.exitCode === 'number' ? '，退出码 ' + failure.exitCode : ''
        const cause = failure?.issue ? '，' + failure.issue : ''
        const line = failure?.line ? '，第 ' + failure.line + ' 行' : ''
        row.invocation = check('fail', '底座调用指定脚本失败' + exit + cause + line + '。')
      } else if (!calls.some(call => call.status === 'succeeded')) {
        row.invocation = check('uncertain', '已调用指定脚本，未取得明确退出结果。')
      } else {
        row.invocation = check('pass', '底座已在安装项目中成功调用指定脚本。')
        if (!files.outputs.length) {
          row.tool = check('not-applicable', '本次仅核实入口调用，未核对输出。')
          continue
        }
        const status = 'verifyArtifacts' in probe ? await probe.verifyArtifacts(answer).catch(() => 'uncertain' as const)
          : gradeFiles({ fileTask: probe }, answer).status
        input.signal.throwIfAborted()
        row.tool = check(status, {
          pass: '底座已调用脚本，输出文件逐一匹配。',
          fail: '底座已调用脚本，输出文件未通过核对。',
          uncertain: '底座已调用脚本，未能确认全部文件的核对结果。',
        }[status])
      }
      if (row.invocation.status === 'uncertain' && !files.outputs.length)
        row.tool = check('not-applicable', '本次仅安排调用，未要求核对输出。')
      else if (row.invocation.status !== 'pass')
        row.tool = check(row.invocation.status, row.invocation.detail + '未能核对独立样例的输出。')
    }
    input.signal.throwIfAborted()
  }
}
