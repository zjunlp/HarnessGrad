import type { Skill } from '../contract.ts'
import type { OriginalRef } from './import-contract.ts'
import type { RunCatalog } from './run-catalog.ts'
import { encodeSkillFile, isNodeHelper, validText, validateSkillPath } from './skill-files.ts'
import { checkBytes } from './registry-source.ts'

const text = { type: 'string', minLength: 1 }
export const revisionSchema = {
  changes: {
    type: 'array',
    description: '局部编辑。对同一文件的改动都相对原文，不能重叠。可直接改刚用 copy 引入的文本。',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'before', 'after'],
      properties: {
        path: { ...text, description: 'SKILL.md 正文或已有附件的安装路径。许可和二进制文件不可改写。' },
        before: { ...text, description: '唯一匹配的连续原文，保留空格和换行。' },
        after: { type: 'string', description: '替换文本，删除片段填空字符串。' },
      },
    },
  },
  copy: {
    type: 'array',
    description: '按原件复制或替换附件，可来自不同组件。按返回的 ref 填 catalogId 和原路径 path。target 为组件内的安装位置，注意调整相对引用。二进制文件请仅用此方式。',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['catalogId', 'path', 'target'],
      properties: { catalogId: text, path: text, target: text },
    },
  },
  remove: {
    type: 'array', uniqueItems: true, items: text,
    description: '移除不再使用的附件，填写安装路径。其他文件默认保留。许可及署名不可删除。',
  },
}

type Change = { path: string; before: string; after: string }
export type Revision = Pick<Skill, 'kind'> & {
  files?: Record<string, string>
  changes?: Change[]
  remove?: string[]
  copy?: (OriginalRef & { target: string })[]
}
export type OriginalReader = RunCatalog['original']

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

function attachment(path: string) {
  if (!phrase(path) || /(?:^|\/)(?:licen[sc]e|copying|notice|copyright)(?:\.|$)/i.test(path))
    throw new Error('附件路径无效，许可和署名不可修改或移除。')
  validateSkillPath(path)
}

// Materialise a single directory. An attachment has one source; optional
// fragment edits operate on that source before the final validation.
export function reviseFiles(
  base: Skill | undefined, draft: Revision, body: string, original?: OriginalReader,
) {
  const files = { ...base?.files }
  const fileEncodings = { ...base?.fileEncodings }
  const originals: (ReturnType<OriginalReader> & { target: string })[] = []
  const selected = new Set<string>()
  function editable(path: string) {
    attachment(path)
    if (isNodeHelper(path) && (draft.kind ?? base?.kind ?? 'skill') !== 'skill')
      throw new Error('仅普通 Skill 可编辑 .mjs、.cjs 附件，请使用受支持的模块。')
  }
  function reserve(path: string) {
    editable(path)
    if (selected.has(path)) throw new Error('重复修改同一附件，请为每个目标仅选择 remove、copy 或 files 之一。')
    selected.add(path)
  }
  const { remove = [], copy = [], changes = [] } = draft
  if (!Array.isArray(remove) || !Array.isArray(copy) || !Array.isArray(changes))
    throw new Error('remove、copy 和 changes 应为数组。')
  for (const path of remove) {
    attachment(path)
    selected.add(path)
    if (!Object.hasOwn(files, path)) throw new Error('找不到要移除的附件 ' + path + '。')
    delete files[path]
    delete fileEncodings[path]
  }
  let copied = 0
  for (const item of copy) {
    if (!original || !fields(item, ['catalogId', 'path', 'target']) ||
        !phrase(item.catalogId) || !phrase(item.path))
      throw new Error('copy 需要可用的原件引用 catalogId、path 和目标路径 target。')
    const { catalogId, path, target } = item
    reserve(target)
    const source = original({ catalogId, path })
    copied += source.bytes.byteLength
    checkBytes(copied)
    const file = encodeSkillFile(target, source.bytes, source.path)
    files[target] = file.content
    if (file.encoding) fileEncodings[target] = file.encoding
    else delete fileEncodings[target]
    originals.push({ ...source, target })
  }
  if (draft.files !== undefined) {
    if (!draft.files || typeof draft.files !== 'object' || Array.isArray(draft.files) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(draft.files)))
      throw new Error('files 应按相对路径提供附件文本。')
    for (const [path, content] of Object.entries(draft.files)) {
      reserve(path)
      if (!phrase(content) || encodeSkillFile(path, Buffer.from(content)).encoding)
        throw new Error('请提供非空的文本附件或脚本源码。改用 copy 可引用原件。')
      files[path] = content
      delete fileEncodings[path]
    }
  }
  const groups = new Map<string, Change[]>()
  for (const change of changes) {
    if (!fields(change, ['path', 'before', 'after']) || !phrase(change.path) ||
        !phrase(change.before) || !validText(change.after) || change.before === change.after)
      throw new Error('每处改动需要文件 path、原文 before 和不同的替换文本 after。')
    const list = groups.get(change.path) ?? []
    list.push(change)
    groups.set(change.path, list)
  }
  for (const [path, edits] of groups) {
    if (path === 'SKILL.md') {
      body = replace(body, edits)
      continue
    }
    editable(path)
    if (!Object.hasOwn(files, path) || fileEncodings[path] || Object.hasOwn(draft.files ?? {}, path))
      throw new Error('只可编辑原有或复制的文本附件及脚本源码，请检查路径。')
    files[path] = replace(files[path], edits)
  }
  return { body, files, fileEncodings, originals }
}
