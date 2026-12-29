import { privateContent } from './planner-data.ts'
import type { Skill } from '../contract.ts'
import { reserved, validText, validateAttachments } from './skill-files.ts'

export {
  isExecutableScript, isHostConfig, isNodeHelper, isPythonHelper, pythonStartup, scriptControl,
  validateSkillPath, validText,
} from './skill-files.ts'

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
    const { name, markdown, files, fileEncodings, ...metadata } = skill
    if (privateContent([name, markdown])) throw new Error('技能含受保护的字段或凭据。')
    if (privateContent(metadata)) throw new Error('技能来源或元数据含受保护的字段或凭据。')
    if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || reserved.test(name))
      throw new Error('技能名称不能作为目录名。')
    if (names.has(name)) throw new Error('技能名称重复，请为每个组件使用独立的名称。')
    names.add(name)
    validateMarkdown(name, markdown)

    validateAttachments({ files, fileEncodings })
  }
}
