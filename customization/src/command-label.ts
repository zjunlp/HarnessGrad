import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { Answer, Skill } from '../contract.ts'
import { isExecutableScript, isNodeHelper, isPythonHelper, pythonFlags } from './bundle-files.ts'

// A bare activity label comes from this fixed vocabulary. A script path or
// any other detail belongs to the run and may be private.
const labels = new Set(['python3', 'cat', 'sed', 'grep', 'rg', 'ls', 'head', 'tail', 'wc', 'pwd', 'node', 'shell'])

export function isGenericCommandLabel(value: string) {
  return labels.has(value)
}

// Both harnesses still require a paired result containing the complete entry.
// Exclude shell expansions, pipelines, redirects and additional file operands.
export function directReadPath(raw: string, workdir = '/work') {
  const command = raw.trim()
  if (/[\r\n]/.test(command)) return
  const reader = /^(?:\/(?:usr\/)?bin\/)?(?:cat|(?:head|tail)(?:[ \t]+-n[ \t]*\d+)?|sed[ \t]+-n[ \t]+(['"]?)\d+(?:,\d+)?p\1)[ \t]+(?:--[ \t]+)?/
  const prefix = reader.exec(command)
  if (!prefix) return
  const file = command.slice(prefix[0].length).match(/^(['"]?)([\p{L}\p{M}\p{N}._/-]+)\1$/u)?.[2]
  if (file && !file.startsWith('-')) return resolve('/work', workdir, file)
}

// The exit code belongs to the script only if this is the entire command.
// A quoted heredoc is opaque data. An unquoted one can run substitutions or
// fold a backslash-newline into an earlier terminator.
function scriptHeader(command: string) {
  const newline = command.indexOf('\n')
  if (newline < 0) return command
  if (newline === command.length - 1) return command.slice(0, newline)
  const line = command.slice(0, newline)
  const input = /<<[ \t]*(['"]?)([A-Za-z_][A-Za-z_0-9]*)\1[ \t]*$/.exec(line)
  if (!input) return
  const header = line.slice(0, input.index)
  if (/[ \t][0-9]+$/.test(header)) return // Explicit file descriptor.
  const data = command.slice(newline, command.endsWith('\n') ? -1 : undefined)
  const end = '\n' + input[2]
  if (!data.endsWith(end) || data.includes(end + '\n')) return
  if (!input[1] && /[$`]|\\\n/.test(data)) return
  return header
}

// Used only in memory to match a relative-path command with its workdir.
export function commandId(command: string) {
  return createHash('sha256').update(command.replace(/^[ \t]+/, '')).digest('hex')
}

type Installed = Pick<Skill, 'name' | 'files'>[]

export function scriptKind(tool: string, path: string) {
  if (tool === 'python3' && isPythonHelper(path)) return 'python'
  if (tool === 'node' && isNodeHelper(path)) return 'node'
}

export function commandLabel(raw: string, skills: Installed) {
  return commandEvidence(raw, skills).command
}

// Recognize only unambiguous literal interpreter options. Do not interpret
// code, module names, stdin, quoted option values or unknown switches as paths.
const pythonOptions = new RegExp(`^(?:(?:-[${pythonFlags}]+|-[WX][ \\t]*[a-zA-Z0-9_:.,=+-]+)[ \\t]+)*(?:--[ \\t]+)?`)

// Codex renders a shell invocation as e.g. /bin/bash -lc 'python3 …'.
// Attribute literal script operands and directly executable installed files.
// Never copy arguments, inline code or output into the public activity log.
export function commandEvidence(raw: string, skills: Installed): { command: string, relative?: string } {
  const shell = { command: 'shell' }
  const wrapper = raw.match(/^\/(?:usr\/)?bin\/(?:bash|sh) -l?c (['"])([\s\S]*)\1$/)
  let inner = (wrapper?.[2] ?? raw).replace(/^[ \t]+/, '')
  // Accept a single shell word as the wrapper payload. Codex escapes JSON
  // quotes when it renders a command containing a single-quoted delimiter.
  if (wrapper?.[1] === "'" && inner.includes("'")) return shell
  if (wrapper?.[1] === '"') {
    if (/["\\$`]/.test(inner.replace(/\\["\\]/g, ''))) return shell
    inner = inner.replace(/\\(["\\])/g, '$1')
  }
  // A pipeline or list has one shell result. Even its first program cannot
  // be credited with that result. Ignore only unambiguous literal arguments.
  const header = scriptHeader(inner)
  if (!header || /[^\p{L}\p{M}\p{N}._/+=:@%,\t -]/u.test(header.replace(/'[^']*'|"[^"\\$`]*"/g, ''))) return shell
  const tool = header.match(/^(?:\/(?:usr\/)?bin\/)?([^ \t\n]+)(?=[ \t]|$)/)?.[1]
  const named = tool && isGenericCommandLabel(tool)
  const generic = named ? { command: tool } : shell
  if (named && tool !== 'python3' && tool !== 'node' && tool !== 'cat') return generic
  const args = named ? header.replace(/^[^ \t]+[ \t]+/, '') : header
  const direct = tool === 'python3' ? args.replace(pythonOptions, '') : args
  const operand = direct.split(/[ \t]+/, 1)[0].replace(/^(['"])(.+)\1$/, '$2')
  if (!operand) return generic
  const match = operand.match(/^(?:\/work\/|\.\/)?\.agents\/skills\/([a-z0-9-]+)\/(.+)$/)
  if (!match) return generic
  const [, name, file] = match
  const skill = skills.find(item => item.name === name)
  if (!skill) return generic
  let program = tool
  if (!named) {
    const source = skill.files?.[file]
    if (!source || !isExecutableScript(file, source)) return shell
    program = isPythonHelper(file) ? 'python3' : 'node'
  } else if (tool === 'cat') {
    if (file !== 'SKILL.md' || !directReadPath(header)) return generic
  } else if (!scriptKind(tool, file) || !Object.hasOwn(skill.files ?? {}, file)) return generic
  const command = program + ' ' + skill.name + '/' + file
  return operand.startsWith('/work/') ? { command } : { command, relative: commandId(inner) }
}

type Execution = NonNullable<Answer['executions']>[number]

export function commandStatus(code: number | null, failed: boolean): Execution['status'] {
  if (failed) return 'failed'
  if (!Number.isSafeInteger(code)) return 'unknown'
  return code === 0 ? 'succeeded' : 'failed'
}

// commandEvidence has already reduced the command to an installed, literal
// script operand. Never include argv, tool output or the original command.
export function scriptExecution(label: string, code: number | null, failed: boolean): Execution | undefined {
  const match = label.match(/^(python3|node) ([a-z0-9-]+)\/(.+)$/)
  if (!match) return
  const [, tool, component, entry] = match
  const kind = scriptKind(tool, entry)
  if (!kind) return
  return { kind, component, entry, status: commandStatus(code, failed) }
}
