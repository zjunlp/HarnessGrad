import { isDeepStrictEqual } from 'node:util'
import { checkedEntries } from './delivery-report.ts'
import type { RequiredEntries } from './delivery-contract.ts'
import type { CatalogEntry, Check, Harness, Skill } from '../contract.ts'
import { projectPlugin, projectPluginFields } from './plugins.ts'
import { targetChoices } from './plugin-inventory.ts'
import { checkSelection, searchSkills } from './catalog.ts'
import { RunCatalog } from './run-catalog.ts'
import type { Model } from './config.ts'
import { privateContent } from './planner-data.ts'
import { effectiveFileTask } from './file-contract.ts'
import { assembleSelection, authorComponent, authorSchema, type Draft } from './designer-components.ts'
import { supportsHarness } from './component-selection.ts'
import { isHarness } from './harness.ts'
import { checkScripts, scriptChanges, filesSchema } from './designer-scripts.ts'
import type { DecisionInput } from './planner.ts'
import { createSubmissionTool } from './planner-skill.ts'

export interface Design {
  requiredEntries?: RequiredEntries
  action: 'keep' | 'clarify' | 'candidate'
  reason: string
  question?: string
  skills: Skill[]
  changes: string[]
}

// The plugin writer and implementation reviewer can see public trial facts,
// including the file contract, but never the evaluator's code or test answers.
export function publicExample(check: Check): Check {
  const { label, purpose, prompt, expected, match, fileTask, protocol, requirements, inputSource } =
    check
  return {
    label,
    purpose,
    prompt,
    expected,
    match,
    ...(fileTask && { fileTask: effectiveFileTask(fileTask) }),
    ...(protocol && { protocol }),
    ...(requirements && { requirements }),
    ...(inputSource && { inputSource }),
    ...(check.serviceSource && { serviceSource: check.serviceSource }),
    ...(check.trialMaterials && { trialMaterials: check.trialMaterials }),
    ...(check.provenance && { provenance: check.provenance }),
    ...(check.conditions && { conditions: check.conditions }),
    ...(check.doubts && { doubts: check.doubts }),
  }
}

function list(value: unknown): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('技能清单格式无效。')
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('设计方案缺少必要说明。')
  return value.trim()
}

function references(choices: string[] | undefined, description: string, enumerate = true) {
  const items = choices?.length && enumerate ? { type: 'string', enum: choices } : { type: 'string' }
  return {
    type: 'array',
    items,
    uniqueItems: true,
    description,
    ...(choices?.length === 0 && { maxItems: 0 }),
  }
}

type ToolInput = {
  model: Model
  changeBase?: Skill[]
  previous: Skill[]
  examples: Check[]
  catalog?: CatalogEntry[]
  runCatalog?: RunCatalog
  checkReading?: (skill: Skill) => void
  selected?: string[]
  rules?: string[]
  signal?: AbortSignal
  projectId?: string
  harness?: Harness
}

function choices(input: ToolInput, entries: CatalogEntry[], harness: Harness) {
  const ids = new Set([...entries.map((entry) => entry.id), ...(input.selected ?? [])])
  const { incompatible, packages } = targetChoices(entries, harness)
  const catalog = input.runCatalog ?? new RunCatalog(entries, input.projectId, harness)
  function load(id: string) {
    if (typeof id !== 'string' || !ids.has(id)) throw new Error('技能不在可用目录中。')
    return catalog.read(id)
  }
  const original: RunCatalog['original'] = ref => {
    input.checkReading?.(catalog.readSource(ref.catalogId))
    return catalog.original(ref)
  }
  return { ids, incompatible, packages, entries, load, source: catalog.readSource, original }
}

function proposal(input: ToolInput, baseline?: Skill[]) {
  const { model, runCatalog, harness = runCatalog?.harness ?? 'codex' } = input
  if (!isHarness(harness)) throw new Error('不支持该答题底座。')
  if (runCatalog && harness !== runCatalog.harness) throw new Error('运行目录与答题底座不一致。')
  // The worker receives a single JSON schema. Dynamic IDs must remain open
  // there, with one consistent catalog view pinned for each submission.
  const fixed = runCatalog
    ? undefined
    : choices(input, input.catalog ?? searchSkills('', input.projectId, { includeHistory: true }), harness)
  const author = createSubmissionTool(false, model.apiKey).tool.parameters
  const authorFields = {
    ...author.properties,
    files: filesSchema,
    ...authorSchema(harness),
  }
  const properties = {
    action: { type: 'string', enum: ['candidate'] },
    reason: {
      type: 'string',
      minLength: 1,
      description: '结合实际答复，具体说明做出此决定的依据和拟解决的问题。',
    },
    requiredEntries: {
      type: 'object', additionalProperties: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      description: '按普通 Skill 名列出本版必需的脚本。如 {"convert":["scripts/main.py"],"guide":[]}，空数组表示该组件无需执行脚本。未列出的保留组件沿用原声明，其他用途未知。工具和 MCP 固定入口无需填写。',
    },
    retain: {
      type: 'array',
      items: { type: 'string' },
      uniqueItems: true,
      description: '按名称原样保留已有技能，包括上一次提交新建的技能。',
    },
    pluginIds: references(
      fixed &&
        [...fixed.packages.keys()].filter(
          (key) => !fixed.packages.get(key)!.some((entry) => fixed.incompatible.has(entry.id)),
        ),
      '从 list_plugins 返回的目标插件中选择 select 为 pluginIds 的整组。组标识固定本次成员。仅需部分时改用 catalogIds。',
    ),
    authoredPlugin: {
      type: 'object',
      description:
        '将本次 author 中的相关组件编为一个项目插件。只填写项目插件名与发行版本，不得冒充第三方来源。',
      additionalProperties: false,
      required: ['name', 'version'],
      properties: projectPluginFields,
    },
    catalogIds: references(
      fixed && [...fixed.ids].filter((id) => !fixed.incompatible.has(id)),
      '用完整版本 id 选择目录中的任意兼容组件，保留原类型、附件、来源和依赖。',
      // Avoid sending the entire history with every request. load enforces the snapshot.
      !fixed?.entries.some((entry) => entry.historical && !fixed.incompatible.has(entry.id)),
    ),
    author: {
      type: 'array',
      items: { ...author, required: ['name', 'summary'], properties: authorFields },
      description:
        '新增组件填写 name、description、body 和 summary。派生或修改已有组件时只填 name、summary 和要改的部分。可用 changes 编辑片段、files 逐项新增或替换、copy 复制原件、remove 移除文件。requires 与 runtime 分别完整替换，省略则沿用。',
    },
  }

  async function parse(result: Record<string, unknown>): Promise<Design> {
    input.signal?.throwIfAborted()
    if (result.action !== undefined && result.action !== 'candidate')
      throw new Error('此工具只能提交候选方案。')
    if (
      Object.keys(result).some((key) => !Object.hasOwn(properties, key)) ||
      privateContent(result, model.apiKey)
    )
      throw new Error('候选方案包含无效字段或内容。')
    const reason = text(result.reason)
    const { entries, packages, incompatible, load, source, original } =
      fixed ?? choices(input, runCatalog!.entries(), harness)
    const available = new Map(
      input.previous.filter((skill) => supportsHarness(skill, harness)).map((skill) => [skill.name, skill]),
    )
    const retain = list(result.retain)
    const selected = list(result.catalogIds)
    const drafts = list(result.author)
    let group
    if (result.authoredPlugin !== undefined) {
      const plugin = result.authoredPlugin as { name: string; version: string }
      if (
        !drafts.length ||
        !plugin ||
        Object.keys(plugin).some((key) => key !== 'name' && key !== 'version')
      )
        throw new Error('请为新编组件提供项目插件的名称和版本。')
      group = projectPlugin(plugin.name, plugin.version)
    }
    const selectedSkills: Skill[] = []
    for (const name of retain) {
      const prior = available.get(text(name))
      if (!prior) throw new Error('找不到要保留的技能。')
      selectedSkills.push(prior)
    }
    for (const key of list(result.pluginIds)) {
      const entries = packages.get(text(key))
      if (!entries?.length) throw new Error('插件版本或成员已变化，请重新 list_plugins 核对可选组件。')
      for (const entry of entries) {
        if (incompatible.has(entry.id)) throw new Error('插件中有不兼容的组件，请按需选择兼容的组件。')
        selectedSkills.push(load(entry.id))
      }
    }
    for (const id of selected) selectedSkills.push(load(text(id)))
    for (const item of drafts) {
      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        Object.keys(item).some((k) => !Object.hasOwn(authorFields, k))
      )
        throw new Error('自定义组件字段无效，请检查工具参数，来源和历史由系统维护。')
      const draft = item as Draft
      if (selectedSkills.some(skill => skill.name === draft.name && skill.origin))
        throw new Error('不能覆盖目录技能，请为补充规则使用独立名称。')
      const skill = authorComponent(draft, available, source, original, input.checkReading)
      const plugin = group ?? available.get(skill.name)?.plugin
      if (plugin) skill.plugin = plugin
      selectedSkills.push(skill)
    }
    const assembled = assembleSelection(selectedSkills, available, entries, load, harness)
    if (privateContent(assembled, model.apiKey)) throw new Error('候选组件含受保护的字段或凭据。')
    // Remote origin is attribution, not evidence of script review. Include
    // previous remote selections even if this run only inherited their bytes.
    await checkScripts(
      assembled.filter(
        ({ origin }) => !origin || origin.id.startsWith('remote-') || runCatalog?.isStaged(origin.id),
      ),
      input.signal,
    )
    input.signal?.throwIfAborted()

    const skills = checkSelection(assembled, runCatalog?.projectId ?? input.projectId, runCatalog?.readSource)
    // Derive the visible changes from the resolved bundle.
    const before = baseline ? new Map(baseline.map((skill) => [skill.name, skill])) : available
    const changes = skills.map((skill) => {
      const { name, origin, markdown, summary, files, derivedFrom, kind, entry, requires, runtime } = skill
      const prior = before.get(name)
      const same =
        prior?.markdown === markdown &&
        isDeepStrictEqual(prior.plugin, skill.plugin) &&
        prior.origin?.id === origin?.id &&
        prior.kind === kind &&
        prior.entry === entry &&
        isDeepStrictEqual(prior.runtime, runtime) &&
        isDeepStrictEqual(prior.dependencies, skill.dependencies) &&
        isDeepStrictEqual(prior.requires, requires) &&
        isDeepStrictEqual(prior.files, files) &&
        isDeepStrictEqual(prior.fileEncodings, skill.fileEncodings) &&
        isDeepStrictEqual(prior.reuse, skill.reuse)
      const switched = prior?.origin && origin && prior.origin.id.split('@')[0] !== origin.id.split('@')[0]
      const operation = same
        ? '保留'
        : switched
          ? '替换来源 ' + prior.origin!.id + ' →'
          : prior
            ? '更新'
            : '新增'
      const source = derivedFrom ? '（派生自 ' + derivedFrom.id + '）' : ''
      const labels = {
        tool: '共享工具',
        instruction: '项目指令 AGENTS.md',
        reference: '只读资料',
        template: '只读模板',
        mcp: 'MCP 服务',
      }
      const tool = kind && kind !== 'skill' ? '（' + labels[kind] + (entry ? ' ' + entry : '') + '）' : ''
      const deps = requires?.length
        ? '（依赖 ' + requires.map((edge) => edge.name + (edge.optional ? ' 可选' : '')).join('、') + '）'
        : ''
      return (
        operation +
        ' ' +
        (origin?.id ?? name) +
        source +
        tool +
        deps +
        '，' +
        summary +
        scriptChanges(prior, skill)
      )
    })
    for (const name of before.keys())
      if (!skills.some((skill) => skill.name === name))
        changes.push('移除 ' + name + scriptChanges(before.get(name)))
    const requiredEntries = checkedEntries(skills, result.requiredEntries)
    return { action: 'candidate', reason, skills, changes, ...(requiredEntries && { requiredEntries }) }
  }

  return { properties, parse }
}

export function designTool(input: ToolInput): DecisionInput['tool'] & {
  parse: (args: Record<string, unknown>) => Promise<Design>
} {
  const { properties, parse } = proposal(input, input.changeBase)
  return {
    name: 'propose_candidate',
    description:
      '提交完整组合。retain 按名称保留，catalogIds 选单项，pluginIds 选目标插件整组，authoredPlugin 可为多项自编组件命名和版本化。author 新增、同名修订或用 deriveFrom 改名派生，copy 可从不同原件补入文件。跨来源且未锁定的目录依赖需用 catalogIds 明选。同包必需依赖可自动补齐。',
    parameters: { type: 'object', properties, required: ['reason'], additionalProperties: false },
    parse,
  }
}
