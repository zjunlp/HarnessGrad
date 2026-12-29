import { isDeepStrictEqual } from 'node:util'
import type { CatalogEntry, Harness, Skill } from '../contract.ts'
import { skillPackages } from './dependency-runtime.ts'
import { detectDependencies, hasDependencies, normalizePackage } from './import-dependencies.ts'
import { skillField, skillHeader, validText } from './bundle-files.ts'
import { bindReuse } from './component-license.ts'
import { reviseFiles, revisionSchema, type OriginalReader, type Revision } from './component-edit.ts'
import { skillMarkdown } from './planner-skill.ts'
import { componentKinds, type ComponentFields, type ComponentRequirement } from './component-contract.ts'
import { assembleProposal, componentDigest, DependencySelectionError, sourceComponentDigest } from './components.ts'
import { componentHarness, supportsHarness } from './component-selection.ts'
import { HARNESSES, harnessName, isHarness } from './harness.ts'
import { mcpServerId } from './mcp-id.ts'
import { isPythonEntry, scriptGuidance } from './designer-scripts.ts'
import { mcpScript } from './designer-mcp.ts'
import { packageIdentity } from './plugins.ts'

export const componentSchema = {
  ...revisionSchema,
  kind: {
    type: 'string',
    enum: componentKinds,
    description:
      'skill 按需触发的操作步骤（默认）。tool 共享命令行 Python 脚本。instruction 对所有任务生效的项目规则，body 会写入 AGENTS.md，无 entry 和脚本。' +
      'reference 只读资料或映射表，template 可复用的空白模板，用 files 提交文本，无脚本。' +
      'mcp 使用本地标准库 Python stdio 服务，用 handler 或 files 提交。',
  },
  entry: {
    type: 'string',
    description:
      '与 files 键一致的入口路径。Python 工具用 scripts/*.py，reference 用 references/，template 用 assets/。只有一个附件时省略。skill 和 instruction 不填。',
  },
  handler: {
    type: 'string',
    description:
      '仅 mcp。推荐直接给出完整的纯 Python 函数，例如 def handle(text):\n    return text.strip().upper()。输入为字符串，返回文本或 JSON 值。禁止打印、联网、调用外部程序。系统生成 run(input) 服务，省略 files 和配置。',
  },
  requires: {
    type: 'array',
    description:
      '依赖的组件名称。正文写明如何用 .agents/skills/<组件名>/<entry> 读取资料或模板、用 python3 调用 tool。mcp 通过底座提供的工具调用，不能直接运行其脚本。可选依赖要说明回退办法。更新依赖时重新声明，省略 sha256 自动固定。',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '同一组合中的组件名。跨来源且未锁定的目录依赖需另用 catalogIds 选入。' },
        optional: { type: 'boolean', description: '缺少此组件仍可独立工作时填 true。' },
        sha256: { type: 'string', description: '已有的固定内容摘要。通常省略，切勿编造。' },
      },
    },
  },
  runtime: {
    type: 'object',
    additionalProperties: false,
    description: 'Python 3 默认提供标准库。skill 和 tool 可声明所需的发行包与版本约束。宿主优先复用已核实的缓存，按部署和授权从本地 wheel 目录或 PyPI 准备整组依赖。脚本不能自行安装。省略沿用组件的运行声明，显式传入时完整替换，空对象表示无需额外声明。清单和脚本中的要求仍按实际文件解析。',
    properties: {
      harness: { type: 'string', enum: HARNESSES, description: '仅在组件依赖特定底座时填写。通用组件省略。' },
      python: { type: 'string', description: '如 3 或 >=3.9。' },
      packages: { type: 'array', items: { type: 'string' }, description: '必需的第三方包名，标准库无需写。' },
    },
  },
  deriveFrom: {
    type: 'string',
    description:
      '派生时填完整目录 ID 或已有组件名，为派生版本选用新名称。修改当前本地组件直接沿用 name。系统保留出处、历史、许可和未改附件。',
  },
}

export function componentGuidance(harness: Harness) {
  return '本次答题底座为 ' + harnessName(harness) + '。按需触发的步骤用 skill，每次都要加载的项目规则用 instruction，' +
    '复用只读资料用 reference（references/），空白输出模板用 template（assets/），共享 Python 脚本用 tool。' +
    '需要直接调用本地服务时可用 mcp，优先用 handler 提交纯 Python 函数 def handle(text)，返回文本或 JSON 值。' +
    '系统生成 run(input) 工具并按底座配置。通用服务省略 runtime.harness。禁止联网、外部程序或手填服务配置。' +
    '仅 executions 中 kind 为 mcp 且 status 为 succeeded 的记录确认服务调用成功。'
}

export function authorSchema(harness: Harness) {
  const { runtime } = componentSchema
  return {
    ...componentSchema,
    runtime: {
      ...runtime,
      properties: { ...runtime.properties, harness: { ...runtime.properties.harness, enum: [harness] } },
    },
  }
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
        (entry.componentSha256 ?? (entry.historical ? undefined : componentDigest(read(entry.id)))) === sha256
      choices = current.filter(matches)
      if (!choices.length) {
        // Never unpack an entire history to find one pin. A legacy entry
        // without a recorded digest still permits explicit selection by ID.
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
    const blocked = named
      .filter((entry) => !compatible(entry.component) && (!sha256 || entry.componentSha256 === sha256))
      .map((entry) => componentHarness(entry.component))
    if (prior && !compatible(prior) && (!sha256 || componentDigest(prior) === sha256))
      blocked.push(componentHarness(prior))
    const targets = [...new Set(blocked.filter(isHarness))]
    if (targets.length) {
      const target = targets.map(harnessName).join(' 或 ')
      throw new DependencySelectionError(
        `依赖组件 ${name} 需要 ${target}，当前底座是 ${harness}。请选择兼容版本或修改使用方的依赖。`,
      )
    }
    // A provider with unpinned dependencies acquires its final digest only
    // during bottom-up assembly. Never fall back to an unrelated old version.
    if (current.length === 1 && current[0].component?.requires?.some((edge) => !edge.sha256))
      return read(current[0].id)
    if (sha256 && (prior || named.length))
      throw new DependencySelectionError(
        `${name} 的版本锁冲突，找不到匹配摘要 ${sha256} 的组件。请核对使用方的依赖。`,
      )
    return undefined
  }
}

// Resolve the full graph before enforcing choices. A transitive digest can
// replace an earlier default. Check the original declarations, as assembly
// writes content locks even for previously unpinned name-only references.
export function assembleSelection(
  selected: Skill[],
  previous: Map<string, Skill>,
  entries: CatalogEntry[],
  load: (id: string) => Skill,
  harness: Harness,
) {
  const resolve = dependencyResolver(previous, entries, load, harness)
  const implicit = new Map<string, Skill>()
  const skills = assembleProposal(selected, harness, (edge) => {
    const provider = resolve(edge)
    if (provider) implicit.set(edge.name, provider)
    return provider
  })
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  function group(id: string) {
    const entry = byId.get(id)
    return entry && packageIdentity(entry)
  }
  const declarations = new Map(selected.map((item) => [item.name, item]))
  for (const { name } of skills) {
    const consumer = declarations.get(name) ?? implicit.get(name)!
    const origin = consumer.origin ?? consumer.derivedFrom
    for (const edge of consumer.requires ?? []) {
      // A newly authored component must not silently capture an existing
      // name-only link. This includes optional links activated by the draft.
      const draft = declarations.get(edge.name)
      if (draft && !draft.origin && previous.get(edge.name) !== draft && !edge.sha256 &&
          (origin || previous.get(name) === consumer) &&
          entries.some(entry => entry.name === edge.name && !entry.historical && supportsHarness(entry.component, harness)))
        throw new Error(name + ' 的未锁定依赖 ' + edge.name + ' 会被同名草稿替换，请改名或明确更新使用方的依赖。')
      const provider = implicit.get(edge.name)
      if (!provider || edge.sha256 || edge.optional) continue
      if (!origin && previous.get(edge.name) === provider) continue
      const parent = origin && group(origin.id)
      if (parent && provider.origin && parent === group(provider.origin.id)) continue
      const choice = previous.get(edge.name) === provider
        ? 'retain 明确保留 ' + edge.name
        : 'catalogIds 明确选入 ' + provider.origin!.id
      throw new Error(
        name + ' 未锁定跨来源依赖 ' + edge.name + '，请核对来源后用 ' + choice + '。',
      )
    }
  }
  return skills
}

export type Draft = Pick<ComponentFields, 'entry' | 'runtime' | 'requires'> & Revision & {
  name: string
  summary: string
  description?: string
  body?: string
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
  const files = Object.fromEntries(Object.entries(skill.files ?? {}).filter(([path]) => path.startsWith(directory)))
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
  return { entry, note: body.includes(path) ? '' : '\n' + guidance + ' `' + path + '`\n' }
}

function service(skill: Skill, body: string, description: string, draft: Draft, base?: Skill) {
  const generated = draft.handler !== undefined
  if (generated && draft.files !== undefined)
    throw new Error('MCP 请选择 handler 或 files 中的一种，不能同时提交。')
  const file =
    draft.entry === undefined
      ? ((base?.kind === 'mcp' ? base.entry : undefined) ?? 'scripts/server.py')
      : draft.entry
  const files = skill.files ??= {}
  if (generated) {
    if (draft.copy?.some(row => row.target === file) || draft.changes?.some(row => row.path === file))
      throw new Error('生成的 MCP 入口不能与其他附件改动重复。')
    files[file] = mcpScript(skill.name, description, draft.handler!)
  }
  const paths = Object.keys(files).filter(isPythonEntry)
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
  // A portable SKILL.md must identify the server even when a harness
  // normalizes punctuation or shortens long names.
  const chinese = /\p{Script=Han}/u.test(body)
  const ids = Map.groupBy(HARNESSES, (harness) => mcpServerId(skill.name, harness))
  const names = Array.from(ids, ([id, targets]) => {
    const label = ids.size === 1 ? '' : ' (' + targets.map(harnessName).join('/') + ')'
    return '`' + id + '`' + label
  }).join(chinese ? ' 或 ' : ' or ')
  const note = chinese
    ? '调用本地 MCP 服务 ' + names + '。' + (generated ? '使用工具 `run`，参数 `input` 为字符串。' : '')
    : 'Call the local MCP service ' + names + '.' +
      (generated ? ' Use its `run` tool with a string `input` argument.' : '')
  return { entry, note: body.includes(note) ? '' : '\n' + note + '\n' }
}

function nonempty(text: unknown): text is string {
  return typeof text === 'string' && validText(text) && !!text.trim()
}

export function authorComponent(
  draft: Draft,
  previous: Map<string, Skill>,
  load: (id: string) => Skill,
  original?: OriginalReader,
  checkReading?: (skill: Skill) => void,
): Skill {
  const { name, summary, deriveFrom } = draft
  if (!nonempty(name) || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !nonempty(summary))
    throw new Error('请提供有效的组件名称 name 和修改说明 summary。')
  const prior = previous.get(name)
  if (deriveFrom !== undefined && !nonempty(deriveFrom)) throw new Error('需要明确派生来源。')
  const base = deriveFrom === undefined ? prior : previous.get(deriveFrom) ?? load(deriveFrom)
  if (prior?.origin || (deriveFrom && (prior || base?.name === name)))
    throw new Error('不能覆盖目录或已有组件，请为派生版本另取新名称。修订本地组件请沿用 name，省略 deriveFrom。')
  if (base) checkReading?.(base)
  const header = base && skillHeader(base.markdown)
  const description = draft.description ?? (base && skillField(base.markdown, 'description'))
  const body = draft.body ?? (header && base?.markdown.slice(header.length))
  if (!nonempty(body) || !nonempty(description) || draft.description === null || draft.body === null)
    throw new Error('新建组件需要 description 和 body，派生时可从原件保留。')
  const revision = reviseFiles(base, draft, body, original)
  if (draft.body !== undefined && draft.changes?.some(item => item.path === 'SKILL.md'))
    throw new Error('请在 body 或 changes 中选择一种方式修改正文。')
  const { files, fileEncodings, originals } = revision
  const text = base && base.name !== name
    ? revision.body.replaceAll('.agents/skills/' + base.name + '/', '.agents/skills/' + name + '/')
    : revision.body
  const rewrite = !header || draft.body !== undefined || draft.description !== undefined
  const markdown = rewrite
    ? skillMarkdown(name, description, text)
    : (base?.name === name ? header : header.replace(/^name:.*$/m, 'name: ' + name)) + text
  const kind = draft.kind === undefined ? base?.kind : draft.kind
  const requires = draft.requires === undefined ? base?.requires : draft.requires
  let runtime = draft.runtime === undefined ? base?.runtime : draft.runtime
  if (Array.isArray(runtime?.packages)) {
    if (runtime.packages.length && (kind ?? 'skill') !== 'skill' && kind !== 'tool')
      throw new Error('仅 skill 或 tool 可声明第三方 Python 包。')
    runtime = { ...runtime, packages: [...new Set(runtime.packages.map(normalizePackage))] }
  }
  const result: Skill = {
    name, summary: summary.trim(), markdown,
    ...(kind !== undefined && { kind }),
    ...(requires !== undefined && { requires: structuredClone(requires) }),
    ...(runtime !== undefined && { runtime: structuredClone(runtime) }),
    ...(draft.runtime === undefined && base?.dependencies && { dependencies: base.dependencies }),
    ...(Object.keys(files).length && { files }),
    ...(Object.keys(fileEncodings).length && { fileEncodings }),
  }
  if (draft.handler !== undefined && kind !== 'mcp') throw new Error('仅 mcp 组件使用 handler。')
  let entry = draft.entry
  let note = ''
  if (kind === 'instruction') {
    if (entry !== undefined || draft.files !== undefined || draft.copy?.length)
      throw new Error('instruction 只需要在 body 提供项目指令，请省略 entry 和 files。')
  } else if (kind === 'reference' || kind === 'template' || kind === 'mcp') {
    const authored = kind === 'mcp'
      ? service(result, text, description, draft, base)
      : dataEntry(result, text, draft, base, kind === 'reference' ? 'references/' : 'assets/')
    entry = authored.entry
    note = authored.note
  } else {
    const paths = Object.keys(files).filter(isPythonEntry)
    if (kind === 'tool' && entry === undefined)
      entry = paths.length === 1 ? paths[0] : base?.kind === 'tool' ? base.entry : undefined
    note = scriptGuidance(paths, text, name, entry)
  }
  if (entry !== undefined) result.entry = entry
  if (rewrite || draft.entry !== undefined || draft.handler !== undefined) result.markdown += note
  updateRequirements(result, base)
  const origin = base?.origin ?? base?.derivedFrom
  if (base && origin) {
    result.derivedFrom = { ...origin }
    result.history = [
      ...(base.history ?? []),
      { name: base.name, sha256: sourceComponentDigest(base), summary: result.summary },
    ]
  }
  return bindReuse(result, base, originals)
}

function updateRequirements(skill: Skill, base?: Skill) {
  const requirements = detectDependencies(skill)
  if (hasDependencies(requirements)) skill.dependencies = requirements
  else delete skill.dependencies
  if (base?.dependencyPin && isDeepStrictEqual(skillPackages(base).sort(), skillPackages(skill).sort())) {
    skill.dependencyPin = base.dependencyPin
    if (base.wheels) skill.wheels = base.wheels
  }
}
