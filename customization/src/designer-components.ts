import type { CatalogEntry, Harness, Skill } from '../contract.ts'
import { isNodeHelper } from './bundle-files.ts'
import { componentKinds, type ComponentFields, type ComponentRequirement } from './component-contract.ts'
import { componentDigest, DependencySelectionError } from './components.ts'
import { supportsHarness } from './component-selection.ts'
import { isEditableScript, readAttachments, readScripts } from './designer-scripts.ts'
import { mcpScript } from './designer-mcp.ts'

export const componentSchema = {
  kind: {
    type: 'string',
    enum: componentKinds,
    description:
      'skill 按需触发的操作步骤（默认）。tool 共享命令行 Python 脚本。instruction 对所有任务生效的项目规则，body 会写入 AGENTS.md，无 entry 和脚本。' +
      'reference 只读资料或映射表，template 可复用的空白模板，用 files 提交文本，无脚本。mcp 仅 Codex，使用本地标准库 Python stdio 工具服务。',
  },
  entry: {
    type: 'string',
    description:
      '与 files 键一致的入口路径。tool 或 mcp 用 scripts/*.py，reference 用 references/，template 用 assets/。只有一个附件时省略。skill 和 instruction 不填。',
  },
  handler: {
    type: 'string',
    description:
      '仅 mcp。推荐直接给出完整的纯 Python 函数，例如 def handle(text):\n    return text.strip().upper()。输入为字符串，返回文本或 JSON 值。禁止打印、联网、调用外部程序。系统生成 run(input) 服务，省略 files 和配置。',
  },
  requires: {
    type: 'array',
    description:
      '依赖的组件名称。正文写明如何用 .agents/skills/<组件名>/<entry> 读取资料或模板、用 python3 调用 tool 或直接调用 MCP 工具。可选依赖要说明回退办法。更新依赖时重新声明，省略 sha256 自动固定。',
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
    description: '新写脚本请使用 Python 3 标准库。派生版本沿用导入组件已核对的第三方包，不安装新依赖。',
    properties: {
      harness: { type: 'string', enum: ['codex', 'pi'] },
      python: { type: 'string', description: '如 3 或 >=3.9。' },
      packages: { type: 'array', items: { type: 'string' }, description: '必需的第三方包名，标准库无需写。' },
    },
  },
  deriveFrom: {
    type: 'string',
    description:
      '基于已有包改写时，填完整目录 ID 或上次有来源的组件名。选新名称，写完整新版正文和改动摘要。系统保留出处、历史、许可及适用附件。传 files 可整体替换该类型的附件。',
  },
}

// Resolve a required component only when the proposal did not provide it.
// Never guess between multiple catalog releases with the same name.
export function dependencyResolver(
  previous: Map<string, Skill>,
  entries: CatalogEntry[],
  load: (id: string) => Skill,
  harness: Harness = 'codex',
) {
  const compatible = (component?: ComponentFields) => supportsHarness(component, harness)
  const cached = new Map<string, Skill>()
  function read(id: string) {
    const skill = cached.get(id) ?? load(id)
    cached.set(id, skill)
    return skill
  }
  return ({ name, sha256 }: ComponentRequirement) => {
    const prior = previous.get(name)
    if (prior && compatible(prior) && (!sha256 || componentDigest(prior) === sha256)) return prior
    const named = entries.filter((entry) => entry.name === name && (!entry.historical || !!sha256))
    const eligible = named.filter((entry) => compatible(entry.component))
    const current = eligible.filter((entry) => !entry.historical)
    let choices = current
    if (sha256) {
      const matches = (entry: CatalogEntry) =>
        (entry.componentSha256 ?? componentDigest(read(entry.id))) === sha256
      choices = current.filter(matches)
      if (!choices.length) {
        // Historical releases are newest first. Archive-only changes can
        // yield the same installable bytes several times in one series.
        const series = new Map<string, CatalogEntry>()
        for (const entry of eligible) {
          const source = entry.id.split('@')[0]
          if (entry.historical && !series.has(source) && matches(entry)) series.set(source, entry)
        }
        choices = [...series.values()]
      }
    }
    if (choices.length === 1) return read(choices[0].id)
    if (choices.length > 1)
      throw new DependencySelectionError(
        `目录有多个名为 ${name} 的组件，请用 catalogIds 明确选择一个版本。可选 ` +
          choices.map((entry) => entry.id).join('、') + '。',
      )
    const blocked = named.some(
      (entry) =>
        !compatible(entry.component) && (!sha256 || entry.componentSha256 === sha256 || !eligible.length),
    )
    if (blocked || (prior && !compatible(prior) && !eligible.length)) {
      const target = harness === 'pi' ? 'Codex' : 'Pi'
      throw new DependencySelectionError(
        `依赖组件 ${name} 需要 ${target}，当前底座是 ${harness}。请选择兼容版本或修改使用方的依赖。`,
      )
    }
    // A provider with unpinned dependencies acquires its final digest only
    // during bottom-up assembly. Never fall back to an unrelated old version.
    if (current.length === 1 && current[0].component?.requires?.some((edge) => !edge.sha256))
      return read(current[0].id)
    if (sha256 && (prior || eligible.length))
      throw new DependencySelectionError(
        `${name} 的版本锁冲突，找不到匹配摘要 ${sha256} 的组件。请核对使用方的依赖。`,
      )
    return undefined
  }
}

type Draft = Pick<ComponentFields, 'kind' | 'entry' | 'runtime' | 'requires'> & {
  files?: unknown
  deriveFrom?: string
  handler?: string
}

function dataEntry(
  skill: Skill,
  body: string,
  draft: Draft,
  base: Skill | undefined,
  directory: 'references/' | 'assets/',
) {
  const previous = Object.fromEntries(
    Object.entries(base?.files ?? {}).filter(([path]) => path.startsWith(directory)),
  )
  const files = readAttachments(draft.files === undefined ? previous : draft.files, directory)
  const paths = Object.keys(files)
  const mentioned = paths.filter((path) => body.includes(path))
  let entry = draft.entry
  if (entry === undefined) {
    if (paths.length === 1) entry = paths[0]
    else if (mentioned.length === 1) entry = mentioned[0]
    else if (base?.entry && Object.hasOwn(files, base.entry)) entry = base.entry
  }
  if (typeof entry !== 'string' || !Object.hasOwn(files, entry))
    throw new Error('请在 files 提供 ' + directory + ' 下的文本，entry 需指向其中一个实际文件。')
  const path = '.agents/skills/' + skill.name + '/' + entry
  const reference = directory === 'references/'
  const guidance = /\p{Script=Han}/u.test(body)
    ? reference
      ? '从以下只读资料查阅适用规则。'
      : '读取以下只读模板，将填好的内容另行输出，保留原模板。'
    : reference
      ? 'Consult the following read-only reference.'
      : 'Read this template and write the completed output separately.'
  return { files, entry, note: body.includes(path) ? '' : '\n' + guidance + ' `' + path + '`\n' }
}

function service(skill: Skill, body: string, description: string, draft: Draft, base?: Skill) {
  const generated = draft.handler !== undefined
  if (generated && draft.files !== undefined)
    throw new Error('MCP 请选择 handler 或 files 中的一种，不能同时提交。')
  const file =
    draft.entry === undefined
      ? ((base?.kind === 'mcp' ? base.entry : undefined) ?? 'scripts/server.py')
      : draft.entry
  const supplied = generated ? { [file]: mcpScript(skill.name, description, draft.handler!) } : draft.files
  // Inherited services can include read-only helpers outside scripts/. Only
  // Python under scripts/ can be authored or selected as the service entry.
  const files =
    supplied === undefined && base?.kind === 'mcp' ? { ...base.files } : readAttachments(supplied, 'scripts/')
  const paths = Object.keys(files).filter(isEditableScript)
  const entry =
    draft.entry === undefined
      ? paths.length === 1
        ? paths[0]
        : base?.kind === 'mcp'
          ? base.entry
          : undefined
      : draft.entry
  if (typeof entry !== 'string' || !paths.includes(entry))
    throw new Error(
      'MCP 需要明确的 Python stdio 服务端入口。请用 entry 指定 scripts/ 下的文件，或改用 handler。',
    )
  const id = 'hg_' + skill.name.replaceAll('-', '_')
  const note = /\p{Script=Han}/u.test(body)
    ? '通过 Codex 调用 MCP 服务 `' + id + '`。' + (generated ? '使用工具 `run`，参数 `input` 为字符串。' : '')
    : 'Call the Codex MCP service `' +
      id +
      '`.' +
      (generated ? ' Use its `run` tool with a string `input` argument.' : '')
  return { files, entry, note: body.includes(note) ? '' : '\n' + note + '\n' }
}

export function authorComponent(
  skill: Skill,
  body: string,
  description: string,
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
  if (draft.handler !== undefined && kind !== 'mcp') throw new Error('仅 mcp 组件使用 handler。')
  const requires = draft.requires === undefined ? base?.requires : draft.requires
  let runtime = draft.runtime === undefined && kind === base?.kind ? base?.runtime : draft.runtime
  const approved = base?.runtime?.packages ?? []
  if (Array.isArray(runtime?.packages) && runtime.packages.some((item) => !approved.includes(item)))
    throw new Error('新写脚本仅用 Python 标准库，不可自行添加第三方包。')
  if (approved.length) runtime = { ...runtime, packages: approved }
  // Preserve upstream notices without making licenses editable by the model.
  const attachments = Object.entries(base?.files ?? {})
  if (attachments.some(([path]) => isNodeHelper(path)) && (kind ?? 'skill') !== (base?.kind ?? 'skill'))
    throw new Error('请保留含只读 Node.js 脚本的原组件类型。')
  const files = Object.fromEntries(attachments.filter(([path]) => !path.includes('/')))
  let entry = draft.entry
  let note = ''
  if (kind === 'instruction') {
    if (entry !== undefined || draft.files !== undefined)
      throw new Error('instruction 只需要在 body 提供项目指令，请省略 entry 和 files。')
  } else if (kind === 'reference' || kind === 'template' || kind === 'mcp') {
    if (kind === 'mcp') {
      if (
        runtime !== undefined &&
        (!runtime ||
          typeof runtime !== 'object' ||
          Array.isArray(runtime) ||
          (runtime.harness !== undefined && runtime.harness !== 'codex'))
      )
        throw new Error('MCP 仅支持 Codex 底座。')
      runtime = { ...runtime, harness: 'codex' }
    }
    const authored =
      kind === 'mcp'
        ? service(skill, body, description, draft, base)
        : dataEntry(skill, body, draft, base, kind === 'reference' ? 'references/' : 'assets/')
    Object.assign(files, authored.files)
    note = authored.note
    entry = authored.entry
  } else {
    const supplied =
      draft.files === undefined && draft.deriveFrom !== undefined
        ? Object.fromEntries(attachments.filter(([path]) => isEditableScript(path)))
        : draft.files
    if (kind === 'tool' && entry === undefined && base?.kind === 'tool') entry = base.entry
    const scripts = readScripts(supplied, body, skill.name, base, entry)
    const paths = Object.keys(scripts.files)
    if (entry === undefined && kind === 'tool' && paths.length === 1) entry = paths[0]
    Object.assign(
      files,
      Object.fromEntries(attachments.filter(([path]) => !isEditableScript(path))),
      scripts.files,
    )
    note = scripts.note
  }
  const result: Skill = {
    ...skill,
    markdown: skill.markdown + note,
    ...(kind !== undefined && { kind }),
    ...(entry !== undefined && { entry }),
    ...(requires !== undefined && { requires }),
    ...(runtime !== undefined && { runtime }),
    ...(base?.dependencies && { dependencies: base.dependencies }),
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
