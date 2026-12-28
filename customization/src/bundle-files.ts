import { dirname } from 'node:path'
import { sensitiveAttachment } from './component-content.ts'
import { privateContent } from './planner-data.ts'
import type { Skill } from '../contract.ts'
import { HARNESSES, mcpPaths } from './harness.ts'

const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const reference = /^.+\.(?:md|txt|csv|tsv|json|jsonl|ya?ml|rst|toml)$/i
const notice = /^(?:licen[sc]e|notice|copying|copyright)(?:\.(?:md|txt))?$/i

const hostConfigs = new Set([
  'agents.md', 'claude.md', 'gemini.md', 'plugin.json', 'manifest.json', 'mcp.json', 'opencode.json',
  'cordis.patch.yml', 'cordis.patch.yaml', 'harnessgrad-mcp.yml',
  ...HARNESSES.flatMap((harness) => Object.values(mcpPaths(harness))),
])

export function isHostConfig(path: string) {
  return hostConfigs.has(path.toLowerCase())
}

const config = /^(?:component\.json|pyproject\.toml|package(?:-lock)?\.json|config\.toml)$/i
const managed = /^(?:scripts|hooks|commands|agents|tests?|node_modules|__pycache__|venv)\//i
export const pythonStartup = /(?:^|\/)(?:sitecustomize|usercustomize)(?:\.py$|\/)/i
const scriptData = /\.(?:txt|csv|tsv|json)$/i
const settings =
  /(?:^|[._-])(?:auth(?:orization)?|permissions?|allowed[-_]?tools|settings?|config(?:uration)?|hooks?|mcp|credentials?|secrets?|tokens?|passwords?)(?:[._-]|$)/i

// Adjacent tables and dictionaries are inert data. Don't bring host settings
// or tool permissions into the package as a script resource.
export function scriptControl(path: string) {
  return (
    /^scripts\//i.test(path) &&
    !/\.py$/i.test(path) &&
    path
      .split('/')
      .slice(1)
      .some((part) => isHostConfig(part) || config.test(part) || settings.test(part))
  )
}

function validPart(part: string) {
  return (
    /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_.-]*$/u.test(part) &&
    !part.endsWith('.') &&
    !reserved.test(part) &&
    part.toLowerCase() !== 'skill.md'
  )
}

// Common Python flags that do not consume a following operand. The project
// launcher and invocation evidence both preserve the script's position.
export const pythonFlags = 'bBdEIOqRsSuv'

// Match direct python3 invocation in the probe and the installed launcher.
// run_path(relative) leaves __file__ relative, while run_path(absolute)
// changes argv[0]. Keep the original operand and load an absolute filename.
export const pythonScriptMain = [
  'from importlib.machinery import SourceFileLoader',
  'from types import ModuleType',
  'filename = os.path.abspath(sys.argv[0])',
  'sys.path.insert(0, os.path.dirname(filename))',
  'main = sys.modules["__main__"] = ModuleType("__main__")',
  'main.__file__ = filename',
  'main.__loader__ = SourceFileLoader("__main__", filename)',
  'main.__loader__.exec_module(main)',
].join('\n')

// Keep imported helpers in their original directories so sibling imports and
// paths relative to __file__ still work. No directory is added to PYTHONPATH.
export function isPythonHelper(path: string) {
  return (
    /^(?:scripts|lib|src|helpers)\/.+\.py$/.test(path) &&
    !pythonStartup.test(path) &&
    path.split('/').every(validPart)
  )
}

// Without an interpreter line a shell may try to execute Python source
// as shell commands. Never transfer an arbitrary archive mode or interpreter.
export function isExecutableScript(path: string, source: string) {
  return path.startsWith('scripts/') && isPythonHelper(path) &&
    /^#![ \t]*\/(?:(?:usr\/)?bin\/python3|usr\/bin\/env[ \t]+python3)[ \t]*\n/.test(source)
}

// Avoid .js, whose interpretation changes with package.json and the host.
export function isNodeHelper(path: string) {
  return (
    /^(?:scripts|lib|src|helpers)\/.+\.[mc]js$/.test(path) &&
    !scriptControl(path) &&
    path.split('/').every(validPart)
  )
}

// Paths are relative to one Skill. Keep nested references and Python helpers
// portable across case-insensitive filesystems and out of host config paths.
export function validateSkillPath(path: string): void {
  if (isPythonHelper(path) || isNodeHelper(path)) return
  const data = reference.test(path) && !isHostConfig(path) && !config.test(path) && !managed.test(path)
  const resource = path.startsWith('scripts/') && scriptData.test(path) && !scriptControl(path)
  if (!(data || resource || notice.test(path)) || !path.split('/').every(validPart))
    throw new Error('技能附件路径无效，请检查数据资料、scripts 和许可文件。')
}

export function validText(value: string) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

function headerLines(markdown: string) {
  const fields = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown)?.[1]
  return fields?.split(/\r?\n/) ?? []
}

export function skillField(text: string, field: string) {
  const lines = headerLines(text)
  const index = lines.findIndex(line => line.slice(0, field.length + 1).toLowerCase() === field + ':')
  if (index === -1) return
  const value = lines[index].slice(field.length + 1).trim()
  if (/^[>|][-+]?$/.test(value)) {
    const body = []
    for (const line of lines.slice(index + 1)) {
      if (line && !/^\s/.test(line)) break
      if (line.trim()) body.push(line.trim())
    }
    return body.join(' ')
  }
  return value.replace(/^(['"])(.*)\1$/, '$2')
}

// Never turn a source repository's tool permissions into local permissions.
export function skillRuntimeFields(markdown: string) {
  // Only top-level fields configure the host. In particular, an indented
  // example inside a multiline description is part of that description.
  const lines = headerLines(markdown).filter(line => line.trim() && !/^\s*#/.test(line))
  return lines.flatMap((line, i) => {
    const match = /^["']?(hooks|mcp-servers|allowed-tools|context|agent|<<)["']?[ \t]*:(.*)$/i.exec(line)
    if (!match) return []
    const value = match[2].trim()
    const block = /^(?:\s|-\s)/.test(lines[i + 1] ?? '')
    if (!block && /^(?:\[\s*\]|\{\s*\}|''|""|~|null)?\s*(?:#.*)?$/i.test(value)) return []
    return [match[1].toLowerCase()]
  })
}

// Keep original line endings and whitespace for exact edits and comparisons.
export function skillHeader(markdown: string) {
  return /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown)?.[0]
}

export function skillBody(markdown: string) {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/)
  const end = lines.indexOf('---', 1)
  return end < 1
    ? ''
    : lines
        .slice(end + 1)
        .join('\n')
        .trim()
}

function validateMarkdown(name: string, markdown: string) {
  const lines = validText(markdown) ? markdown.replace(/^\uFEFF/, '').split(/\r?\n/) : []
  const end = lines.indexOf('---', 1)
  const header = lines.slice(1, end)
  const field = (key: string) =>
    header
      .filter((line) => line.startsWith(key + ':'))
      .map((line) =>
        line
          .slice(key.length + 1)
          .trim()
          .replace(/^(['"])(.*)\1$/, '$2'),
      )
  const declared = field('name')
  const descriptions = field('description')
  if (
    lines[0] !== '---' ||
    end < 1 ||
    declared.length !== 1 ||
    declared[0] !== name ||
    descriptions.length !== 1 ||
    !descriptions[0].trim() ||
    !lines
      .slice(end + 1)
      .join('\n')
      .trim()
  )
    throw new Error('请检查 SKILL.md 的名称、描述和正文。')
}

export function validateBundle(skills: Skill[]): void {
  if (!Array.isArray(skills) || !skills.length) throw new Error('请至少选择一个技能。')
  const names = new Set<string>()
  for (const skill of skills) {
    const { name, markdown, files = {}, ...metadata } = skill
    if (privateContent([name, markdown])) throw new Error('技能含受保护的字段或凭据。')
    if (privateContent(metadata)) throw new Error('技能来源或元数据含受保护的字段或凭据。')
    if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || reserved.test(name))
      throw new Error('技能名称不能作为目录名。')
    if (names.has(name)) throw new Error('技能名称重复，请为每个组件使用独立的名称。')
    names.add(name)
    validateMarkdown(name, markdown)

    if (!files || typeof files !== 'object' || Array.isArray(files))
      throw new Error('技能附件必须按路径提供文本。')
    const paths = new Set<string>()
    for (const [path, content] of Object.entries(files)) {
      validateSkillPath(path)
      if (!validText(content)) throw new Error('技能附件必须是有效文本。')
      if (privateContent(path) || sensitiveAttachment(path, content)) throw new Error('技能附件含受保护的字段或凭据。')
      const key = path.normalize().toLowerCase()
      if (paths.has(key)) throw new Error('技能附件路径重复。')
      paths.add(key)
    }
    for (const path of paths) {
      for (let parent = dirname(path); parent !== '.'; parent = dirname(parent))
        if (paths.has(parent)) throw new Error('技能附件与目录同名。')
    }
  }
}
