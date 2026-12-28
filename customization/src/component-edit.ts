import type { Skill } from '../contract.ts'
import { skillBody, skillHeader, validText } from './bundle-files.ts'
import { sourceComponentDigest } from './components.ts'
import { componentSchema, updateRequirements } from './designer-components.ts'
import { isEditableScript } from './designer-scripts.ts'

const text = { type: 'string', minLength: 1 }

export const editSchema = {
  type: 'array',
  description:
    '局部修订。from 填完整目录 ID 或当前组件名。目录原件要用 name 另取新名，自编或已派生的组件沿用原名。只填改动片段，保留未改的附件、许可和依赖。其他组件仍须明确 retain 或选择。',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['from', 'summary', 'changes'],
    properties: {
      from: text,
      name: text,
      summary: text,
      requires: {
        ...componentSchema.requires,
        description: '新增的依赖。正文引用其他组件路径时必须声明。已有依赖自动保留。',
      },
      changes: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'before', 'after'],
          properties: {
            path: { ...text, description: 'SKILL.md 正文、已有 scripts/*.py、references/ 或 assets/ 文本。' },
            before: { ...text, description: '在原文件中唯一匹配的连续原文。多处改动不能重叠。' },
            after: { type: 'string', description: '替换文本，删除片段时填空字符串。' },
          },
        },
      },
    },
  },
}

type Change = { path: string; before: string; after: string }
type Edit = { from: string; name?: string; summary: string; changes: Change[]; requires?: Skill['requires'] }

function fields(value: unknown, allowed: string[]) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  )
}

function phrase(value: unknown): value is string {
  return typeof value === 'string' && validText(value) && !!value.trim()
}

// All positions refer to the unchanged file, even if a replacement creates
// another match. Using slices also keeps literal dollar signs in scripts.
function replace(source: string, changes: Change[]) {
  const spans = changes
    .map(({ before, after }) => {
      const start = source.indexOf(before)
      if (start < 0) throw new Error('未找到 before 的原文，请重新读取组件并保留原有空格和换行。')
      if (start !== source.lastIndexOf(before)) throw new Error('before 匹配多处，请补充相邻原文。')
      return { start, end: start + before.length, after }
    })
    .sort((a, b) => a.start - b.start)
  let end = 0
  const parts: string[] = []
  for (const item of spans) {
    if (end > item.start) throw new Error('多处编辑重叠，请合并为一次替换。')
    parts.push(source.slice(end, item.start), item.after)
    end = item.end
  }
  const content = parts.join('') + source.slice(end)
  if (!content.trim() || content === source) throw new Error('编辑后文件为空或内容没有变化。')
  return content
}

export function editComponent(
  value: unknown,
  available: Map<string, Skill>,
  load: (id: string) => Skill,
): Skill {
  const edit = value as Edit
  if (
    !fields(edit, ['from', 'summary', 'name', 'changes', 'requires']) ||
    !phrase(edit.from) ||
    !phrase(edit.summary) ||
    !Array.isArray(edit.changes) ||
    !edit.changes.length
  )
    throw new Error('局部修订需要 from、summary 和 changes。')
  const base = available.get(edit.from) ?? load(edit.from)
  const name = edit.name === undefined ? base.name : edit.name
  if (!phrase(name) || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
    throw new Error('请检查派生组件名称。')
  if (base.origin ? name === base.name || available.has(name) : name !== base.name)
    throw new Error('目录组件请用未占用的新名称派生；当前项目组件请沿用原名。')
  const changes = new Map<string, Change[]>()
  for (const change of edit.changes) {
    if (
      !fields(change, ['path', 'before', 'after']) ||
      !phrase(change.path) ||
      !phrase(change.before) ||
      !validText(change.after) ||
      change.before === change.after
    )
      throw new Error('每处改动需要文件 path、原文 before 和不同的替换文本 after。')
    const list = changes.get(change.path) ?? []
    list.push(change)
    changes.set(change.path, list)
  }
  const skill = structuredClone(base)
  if (edit.requires !== undefined) {
    if (!Array.isArray(edit.requires)) throw new Error('requires 应为新增依赖数组。')
    skill.requires = [...(base.requires ?? []), ...structuredClone(edit.requires)]
  }
  const header = skillHeader(base.markdown)
  if (!header) throw new Error('无法识别 SKILL.md 文件头，请用 author 重写组件。')
  let body = base.markdown.slice(header.length)
  for (const [path, edits] of changes) {
    if (path === 'SKILL.md') {
      body = replace(body, edits)
      continue
    }
    if (
      !skill.files ||
      !Object.hasOwn(skill.files, path) ||
      !(isEditableScript(path) || /^(references|assets)\//.test(path)) ||
      /(?:^|\/)(?:licen[sc]e|copying|notice|copyright)(?:\.|$)/i.test(path)
    )
      throw new Error('只可编辑 SKILL.md 正文、已有的 scripts 下 Python 文件或资料与模板，不能改许可。')
    skill.files[path] = replace(skill.files[path], edits)
  }
  skill.summary = edit.summary.trim()
  skill.markdown = header + body
  if (base.origin) {
    // Keep the original header (including description) and the pinned license.
    // Only relocate explicit installation paths in the instructions.
    skill.name = name
    skill.markdown =
      header.replace(/^name:.*$/m, 'name: ' + name) +
      body.replaceAll('.agents/skills/' + base.name + '/', '.agents/skills/' + name + '/')
    delete skill.origin
    delete skill.resolvedRequirements
    delete skill.plugin
    delete skill.pluginGroup
    skill.derivedFrom = { ...base.origin }
  }
  if (!skillBody(skill.markdown)) throw new Error('请保留组件正文。')
  if (skill.derivedFrom) {
    skill.history = [
      ...(base.history ?? []),
      {
        name: base.name,
        sha256: sourceComponentDigest(base),
        summary: skill.summary,
      },
    ]
  }
  updateRequirements(skill, base)
  return skill
}
