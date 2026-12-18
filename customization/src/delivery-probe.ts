import { analysisLimits } from './resource-limits.ts'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { FileTask, Harness, Skill } from '../contract.ts'
import type { Install } from './delivery.ts'
import type { BoundScript } from './delivery-bindings.ts'
import type { DeliveryEntry, DeliveryReport } from './delivery-contract.ts'
import { gradeFiles, validateFileTask } from './file-task.ts'
import { mcpServerId, portableMcpConfig } from './mcp.ts'
import { check } from './delivery-report.ts'
import { probeTerminal, terminalCommand } from './delivery-terminal.ts'

type Script = Pick<FileTask, 'inputs' | 'outputs' | 'evaluators' | 'encodings'> & {
  component: string
  entry: string
  argv?: string[]
}
type Mcp = { component: string; tool: string; arguments: Record<string, unknown>; expectedText: string }
export type Probe = Script | Mcp
export type InstallProbe = Probe | BoundScript

export function parseProbes(value: unknown, report: DeliveryReport): Probe[] {
  const invalid = new Error('请按部署文档提供每个已登记入口的独立探针和预期结果。')
  if (!Array.isArray(value) || !value.length || value.length > report.entries.length) throw invalid
  const used = new Set<DeliveryEntry>()
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw invalid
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
            row.argv.some((arg: unknown) => typeof arg !== 'string' || !/^[a-zA-Z0-9_.\/@%+=:-]+$/.test(arg))))) throw invalid
      validateFileTask({ inputs: row.inputs, outputs: row.outputs, evaluators: row.evaluators, encodings: row.encodings })
      if (!Object.keys(row.outputs).length) throw invalid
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

function isolated(input: Install, args: string[], cwd: string, stdin = '') {
  const { signal, launcher } = input
  if (!launcher || !isAbsolute(launcher)) throw new Error('缺少已校验的 Bubblewrap。')
  signal.throwIfAborted()
  const limits = analysisLimits()
  return new Promise<string>((resolve, reject) => {
    const child = execFile('/usr/bin/prlimit', [
      '--as=' + limits.memory, '--nproc=2048', '--', launcher, ...args,
    ], {
      cwd, signal, env: {}, encoding: 'utf8', timeout: limits.timeout, maxBuffer: limits.output, killSignal: 'SIGKILL',
    }, (error, output) => error ? reject(error) : resolve(output))
    child.stdin?.on('error', reject)
    child.stdin?.end(stdin)
  })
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
    return (await isolated(input, args, project)).trim() === marker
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
  const output = await isolated(input, args, input.project, data)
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
    if (probe) row.probeSha256 = 'sha256' in probe ? probe.sha256
      : createHash('sha256').update(JSON.stringify(probe)).digest('hex')
    const skill = input.skills!.find(s => s.name === row.component)!
    if (row.kind === 'mcp') {
      const args = portableArgs(skill, report.target.harness)
      const safe = await probeMcpBoundary(input, skill, args).catch(() => false)
      input.signal.throwIfAborted()
      row.permissions = safe ? check('pass', '便携 MCP 命令允许读取组件，禁止改写、读取其他项目文件和创建网络套接字。')
        : check('fail', '便携 MCP 隔离探针失败，已停止该服务的工具检查。')
      if (!safe || !probe || !('tool' in probe)) continue
      const passed = await probeMcp(input, args, probe).catch(() => false)
      input.signal.throwIfAborted()
      row.tool = passed
        ? check('pass', '已通过便携 stdio 命令调用 MCP 工具 ' + probe.tool + ' 并核对返回文本。')
        : check('fail', 'MCP 工具 ' + probe.tool + ' 调用失败或返回文本不符。')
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
