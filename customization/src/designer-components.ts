import type { CatalogEntry, Skill } from '../contract.ts'
import type { ComponentFields, ComponentRequirement } from './component-contract.ts'
import { componentDigest } from './components.ts'
import { readScripts } from './designer-scripts.ts'

export const componentSchema = {
  kind: {
    type: 'string',
    enum: ['skill', 'tool'],
    description: '默认 skill。可供多个技能直接调用的 Python 工具用 tool，写独立正文，指定 entry 并随附源码。',
  },
  entry: {
    type: 'string',
    description: '仅用于共享工具，指定公开的单个 Python 入口，例如 scripts/check.py。只有一个脚本时可省略。',
  },
  requires: {
    type: 'array',
    description:
      '依赖的组件名称。正文用 python3 .agents/skills/<工具名>/<entry> 调用共享工具。可选依赖必须说明缺失时的回退办法。更新依赖时重新声明，省略 sha256 自动固定本次内容。',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '同一组合中的组件名，必需依赖可从上版或目录自动补入。' },
        optional: { type: 'boolean', description: '缺少此组件仍可独立工作时填 true。' },
        sha256: { type: 'string', description: '已有的固定内容摘要。通常省略，切勿编造。' },
      },
    },
  },
  runtime: {
    type: 'object',
    additionalProperties: false,
    description: '仅列出实际需要的运行环境。当前只支持 Python 3 标准库，不安装第三方包。',
    properties: {
      harness: { type: 'string', enum: ['codex', 'pi'] },
      python: { type: 'string', description: '如 3 或 >=3.9。' },
      packages: { type: 'array', items: { type: 'string' }, description: '必需的第三方包名，标准库无需写。' },
    },
  },
  deriveFrom: {
    type: 'string',
    description:
      '基于已有包改写时，填完整目录 ID 或上次有来源的组件名。选新名称，写完整新版正文和改动摘要。系统保留出处、历史、许可及附件。传 files 可整体替换脚本。',
  },
}

// Resolve a required component only when the proposal did not provide it.
// Never guess between multiple catalog releases with the same name.
export function dependencyResolver(
  previous: Map<string, Skill>,
  entries: CatalogEntry[],
  load: (id: string) => Skill,
) {
  return ({ name, sha256 }: ComponentRequirement) => {
    const prior = previous.get(name)
    if (prior && (!sha256 || componentDigest(prior) === sha256)) return prior
    const choices = entries.filter((entry) => entry.name === name)
    if (!choices.length) return prior
    if (choices.length === 1) return load(choices[0].id)
    if (sha256) {
      const matching = choices
        .map((entry) => load(entry.id))
        .filter((skill) => componentDigest(skill) === sha256)
      if (matching.length === 1) return matching[0]
    }
    throw new Error('目录有多个名为 ' + name + ' 的组件，请用 catalogIds 明确选择版本。')
  }
}

type Draft = Pick<ComponentFields, 'kind' | 'entry' | 'runtime' | 'requires'> & {
  files?: unknown
  deriveFrom?: string
}

export function authorComponent(
  skill: Skill,
  body: string,
  draft: Draft,
  previous: Map<string, Skill>,
  load: (id: string) => Skill,
): Skill {
  const prior = previous.get(skill.name)
  let base = prior
  if (draft.deriveFrom !== undefined) {
    const id = draft.deriveFrom
    if (typeof id !== 'string' || !id.trim()) throw new Error('需要明确派生来源。')
    const source = previous.get(id) ?? load(id)
    const origin = source.origin ?? source.derivedFrom
    if (!origin || source.name === skill.name) throw new Error('请选用带来源的组件，并为派生版本另取名称。')
    if (prior && prior.derivedFrom?.id !== origin.id)
      throw new Error('同名组件已有其他来源，请换用新名称，保留原有历史。')
    base = prior ?? source
  }
  const origin = base?.origin ?? base?.derivedFrom
  const kind = draft.kind === undefined ? base?.kind : draft.kind
  const explicitEntry = draft.entry === undefined && kind === 'tool' ? base?.entry : draft.entry
  const requires = draft.requires === undefined ? base?.requires : draft.requires
  const runtime = draft.runtime === undefined ? base?.runtime : draft.runtime
  // Only authored code is replaceable. Preserve license notices, data and
  // references, including when a derivative is revised again by name.
  const attachments = Object.entries(base?.files ?? {})
  const inherited = Object.fromEntries(attachments.filter(([path]) => !path.startsWith('scripts/')))
  const supplied =
    draft.files === undefined && draft.deriveFrom !== undefined
      ? Object.fromEntries(attachments.filter(([path]) => path.startsWith('scripts/')))
      : draft.files
  const { files: scripts, note } = readScripts(supplied, body, skill.name, base, explicitEntry)
  const paths = Object.keys(scripts)
  const entry =
    explicitEntry === undefined && kind === 'tool' && paths.length === 1 ? paths[0] : explicitEntry
  const files = { ...inherited, ...scripts }
  const result: Skill = {
    ...skill,
    markdown: skill.markdown + note,
    ...(kind !== undefined && { kind }),
    ...(entry !== undefined && { entry }),
    ...(requires !== undefined && { requires }),
    ...(runtime !== undefined && { runtime }),
    ...(Object.keys(files).length && { files }),
  }
  if (base && origin) {
    result.derivedFrom = { ...origin }
    result.history = [
      ...(base.history ?? []),
      {
        name: base.name,
        sha256: componentDigest(base),
        summary: skill.summary,
      },
    ]
  }
  return result
}
