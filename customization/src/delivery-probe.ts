import { analysisLimits } from './resource-limits.ts'
import { execFile, type ExecFileException } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { Harness, Skill } from '../contract.ts'
import type { Install } from './delivery.ts'
import type { BoundScript } from './delivery-bindings.ts'
import type { ComponentFixture, DeliveryEntry, DeliveryReport } from './delivery-contract.ts'
import { gradeFiles, validateFileTask } from './file-task.ts'
import { privateContent } from './planner-data.ts'
import { researchSecret } from './research-privacy.ts'
import { mcpServerId, portableMcpConfig } from './mcp.ts'
import { check } from './delivery-report.ts'
import { probeTerminal, terminalCommand } from './delivery-terminal.ts'

type Script = Exclude<ComponentFixture, { tool: string }> & { component: string; entry: string; argv?: string[] }
type Mcp = Extract<ComponentFixture, { tool: string }> & { component: string }
export type Probe = Script | Mcp
export type InstallProbe = (Probe | BoundScript) & {
  sha256?: string
  source?: DeliveryEntry['source']
  executionId?: string
}

export function protectedVector(value: unknown, ...keys: (string | undefined)[]) {
  return researchSecret(value) || keys.some(key => key && privateContent(value, key))
}

export function parseProbes(value: unknown, report: DeliveryReport, ...keys: (string | undefined)[]): Probe[] {
  const invalid = new Error('请按部署文档提供每个已登记入口的独立探针和预期结果。')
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
          typeof row.expectedText !== 'string' || !row.arguments || typeof row.arguments !== 'object' ||
          Array.isArray(row.arguments)) throw invalid
    } else {
      if (Object.keys(row).some(key => !['component', 'entry', 'argv', 'inputs', 'outputs', 'evaluators', 'encodings'].includes(key)) ||
          (row.argv !== undefined && (!Array.isArray(row.argv) ||
            row.argv.some((arg: unknown) => typeof arg !== 'string' || !/^[\p{L}\p{M}\p{N}_.\/@%+=:-]+$/u.test(arg))))) throw invalid
      validateFileTask({ inputs: row.inputs, outputs: row.outputs, evaluators: row.evaluators, encodings: row.encodings })
      if (!Object.keys(row.outputs).length) throw invalid
      for (const path of Object.keys(row.encodings ?? {})) {
        const data = Object.hasOwn(row.inputs, path) ? row.inputs[path] : row.outputs[path]
        if (protectedVector(Buffer.from(data, 'base64').toString('utf8').replaceAll('\0', ''), ...keys))
          throw invalid
      }
    }
  }
  return value
}

// Configuration bytes were already checked against the complete restored
// collection. Derive the same portable argv without accepting user commands.
function portableArgs(skill: Skill, harness: Harness): string[] {
  const config = portableMcpConfig([skill], harness)
  const name = mcpServerId(skill.name, harness)
  if (harness === 'codex') return JSON.parse(config.match(/^args = (.+)$/m)![1])
  const json = JSON.parse(config)
  if (harness === 'deepseek-harness') return json[0].insert[0].config.args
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

function isolated(input: Install, args: string[], target: { canary: string } | { request: string }) {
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

async function probeMcp(input: Install, args: string[], probe: Mcp) {
  const calls = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'delivery', version: '1' } } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: probe.tool, arguments: probe.arguments } },
  ]
  const data = calls.map(call => JSON.stringify({ jsonrpc: '2.0', ...call })).join('\n') + '\n'
  const output = await isolated(input, args, { request: data })
  const rows = output.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.id !== undefined)
  const reply = (id: number) => rows.find(row => row.id === id)?.result
  const result = reply(3)
  return rows.length === 3 && rows.every(row => row.jsonrpc === '2.0' && !row.error) &&
    reply(1)?.protocolVersion && reply(2)?.tools?.some((tool: {name: string}) => tool.name === probe.tool) &&
    result && !result.isError && result.content?.length === 1 && result.content[0].type === 'text' &&
    result.content[0].text === probe.expectedText
}

export async function probeEntries(input: Install, report: DeliveryReport, probes: InstallProbe[] = []) {
  await probeTerminal(input, report)
  for (const row of report.entries) {
    input.signal.throwIfAborted()
    const probe = probes.find(p => p.component === row.component && ('tool' in p || p.entry === row.entry))
    if (probe) {
      row.required = true
      row.probeSha256 = probe.sha256 ?? createHash('sha256').update(JSON.stringify(probe)).digest('hex')
      row.source = probe.source ?? 'operator'
      if (probe.executionId) row.executionId = probe.executionId
    }
    const skill = input.skills!.find(s => s.name === row.component)!
    if (row.kind === 'mcp') {
      const args = portableArgs(skill, report.target.harness)
      row.permissions = await checkedMcp(() => probeMcpBoundary(input, skill, args),
        '便携 MCP 命令允许读取组件，禁止改写、读取其他项目文件和创建网络套接字。',
        '便携 MCP 隔离探针失败，已停止该服务的工具检查。')
      input.signal.throwIfAborted()
      if (row.permissions.status !== 'pass' || !probe || !('tool' in probe)) continue
      row.tool = await checkedMcp(() => probeMcp(input, args, probe),
        '已通过便携 stdio 命令调用 MCP 工具 ' + probe.tool + ' 并核对返回文本。',
        'MCP 工具调用失败。')
    } else {
      row.permissions = { ...report.permissions, detail: '共享终端。' + report.permissions.detail }
      if (!probe || !('entry' in probe) || report.permissions.status !== 'pass') continue
      const command = [row.kind === 'node' ? 'node' : 'python3',
        '.agents/skills/' + row.component + '/' + row.entry, ...(probe.argv ?? [])].join(' ')
      // Only expose the public file contract to the terminal. Reuse the same
      // host-side comparators as normal grading for the expected artifacts.
      const files = 'files' in probe ? probe.files
        : { inputs: probe.inputs, outputs: Object.keys(probe.outputs), encodings: probe.encodings }
      const answer = await terminalCommand(input, files, () => command, report.target).catch(() => undefined)
      input.signal.throwIfAborted()
      const calls = answer?.executions?.filter(call => call.kind === row.kind &&
        call.component === row.component && call.entry === row.entry)
      if (!answer || !calls?.length || calls.some(call => call.status !== 'succeeded')) {
        row.tool = check('fail', '未确认底座成功调用指定脚本。')
      } else {
        const status = 'verifyArtifacts' in probe ? await probe.verifyArtifacts(answer).catch(() => 'uncertain' as const)
          : gradeFiles({ fileTask: probe }, answer).status
        input.signal.throwIfAborted()
        row.tool = check(status, {
          pass: '底座已调用脚本，输出文件逐一匹配。',
          fail: '底座已调用脚本，输出文件未通过核对。',
          uncertain: '底座已调用脚本，未能确认全部文件的核对结果。',
        }[status])
      }
    }
    input.signal.throwIfAborted()
  }
}
