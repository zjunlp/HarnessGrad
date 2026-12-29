import { binaryFiles } from './skill-files.ts'
import { isDeepStrictEqual } from 'node:util'
import { validateExpectedFile } from './file-content.ts'
import type { ComponentDeclaration } from './registry-contract.ts'
import type { Harness, Origin, Skill } from '../contract.ts'
import { portableOrigin } from './delivery.ts'
import { validateStoredComponent, validateStoredDeclaration } from './components.ts'
import { pluginPlan, validatePlugin } from './plugins.ts'
import { isHarness } from './harness.ts'
import { supportsHarness } from './component-selection.ts'
import { normalizePackage, validateDependencies } from './import-dependencies.ts'
import { privateContent } from './planner-data.ts'

// Empty declarations in a marketplace listing and the plugin manifest
// describe the same absence of extra capabilities.
export function declaredCapability(value: unknown): boolean {
  if (typeof value === 'string') return Boolean(value.trim())
  if (value && typeof value === 'object') return Object.values(value).some(declaredCapability)
  return Boolean(value)
}

// Only copy portable, component-level fields. A delivery may include an
// evaluation summary but it must never become part of a registry record.
type Receipt = Omit<Partial<Skill>, 'files'> & {
  name: string
  files: string[]
  binaryFiles?: ReturnType<typeof binaryFiles>
  path: string
  sha256?: string
}

const declaredFields = ['kind', 'entry', 'requires', 'runtime', 'dependencies']
const receiptFields = [
  ...declaredFields,
  'name',
  'files',
  'binaryFiles',
  'path',
  'plugin',
  'pluginGroup',
  'origin',
  'derivedFrom',
  'reuse',
  'history',
  'sha256',
]

// Reject duplicate keys before parsing. Do not let an escaped duplicate kind
// or launch setting change the meaning seen by the reviewer.
export function parseMetadata(text: string) {
  try {
    validateExpectedFile('metadata.json', text)
    const value = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value
  } catch {
    throw new Error('组件元数据需要有效的 UTF-8 JSON 对象，不能含重复字段。')
  }
}

function fields(value: unknown, allowed: string[]) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  )
}

// Source declarations have no launch command, environment or attribution
// overrides. The component validator checks actual entry contents and pins.
export function declaration(value: unknown, name: string): ComponentDeclaration {
  if (!fields(value, declaredFields))
    throw new Error('请核对组件声明，只支持 kind、entry、requires、runtime 和 dependencies。')
  const declared = structuredClone(value) as ComponentDeclaration
  for (const section of [declared.runtime, declared.dependencies]) {
    if (Array.isArray(section?.packages)) section.packages = section.packages.map(normalizePackage)
  }
  if (declared.kind === undefined) throw new Error('组件声明缺少 kind。')
  validateStoredDeclaration({ name, ...declared })
  if (declared.dependencies?.fromFiles || declared.dependencies?.restrictions)
    throw new Error('清单只声明组件本身的要求，文件要求和运行限制由宿主核对。')
  return componentInfo(declared)
}

export function componentInfo(
  skill: Pick<Skill, 'kind' | 'entry' | 'requires' | 'runtime' | 'dependencies'>,
): ComponentDeclaration {
  const { kind = 'skill', entry, requires, runtime, dependencies } = skill
  return {
    kind,
    ...(entry !== undefined && { entry }),
    ...(requires !== undefined && { requires }),
    ...(dependencies !== undefined && { dependencies }),
    ...(runtime !== undefined && { runtime }),
  }
}

export function checkedPlugin(raw: unknown) {
  validatePlugin(raw)
  return raw
}

function cleanOrigin(raw: Origin): Origin {
  const origin = portableOrigin(raw)
  if (privateContent(origin)) throw new Error('请检查来源字段和授权信息。')
  return origin
}

export function receipts(text: string | undefined) {
  return receiptManifest(text).components
}

export function receiptManifest(text: string | undefined): { components: Map<string, Receipt>; harness?: Harness } {
  const rows = new Map<string, Receipt>()
  if (text === undefined) return { components: rows }
  const value = parseMetadata(text)
  if (value?.components === undefined) return { components: rows }
  if (!Array.isArray(value.components) || !value.components.length)
    throw new Error('交付清单中的组件列表无效。')
  if (value.harness !== undefined && !isHarness(value.harness)) throw new Error('交付清单中的答题底座无效。')
  for (const row of value.components) {
    if (
      !fields(row, receiptFields) ||
      typeof row.name !== 'string' ||
      row.path !== 'skills/' + row.name ||
      !Array.isArray(row.files) ||
      rows.has(row.path)
    )
      throw new Error('组件清单路径或文件列表不符。')
    if (row.plugin !== undefined) checkedPlugin(row.plugin)
    if (row.pluginGroup !== undefined && !Array.isArray(value.plugins))
      throw new Error('插件来源分组缺少对应安装清单。')
    if (row.dependencies !== undefined) validateDependencies(row.dependencies)
    if (value.harness !== undefined && !supportsHarness(row, value.harness))
      throw new Error('组件与交付清单中的答题底座不兼容。')
    rows.set(row.path, row)
  }
  if (
    value.plugins !== undefined &&
    (!isHarness(value.harness) ||
      !isDeepStrictEqual(pluginPlan([...rows.values()], value.harness), value.plugins))
  )
    throw new Error('插件与组件的分组、版本或安装清单不一致。')
  return { components: rows, harness: value.harness }
}

export function restoreReceipt(skill: Skill, row?: Receipt, sidecar?: string) {
  const stated = sidecar === undefined ? undefined : declaration(parseMetadata(sidecar), skill.name)
  if (!row) {
    if (stated) Object.assign(skill, stated)
    validateStoredComponent(skill)
    return
  }
  const files = ['SKILL.md', ...Object.keys(skill.files ?? {})].sort()
  if (
    row.name !== skill.name ||
    !Array.isArray(row.files) ||
    JSON.stringify([...row.files].sort()) !== JSON.stringify(files)
  )
    throw new Error('组件与交付清单中的文件不一致。')
  if (!isDeepStrictEqual(binaryFiles(skill), row.binaryFiles))
    throw new Error('二进制附件的路径、大小或摘要与交付清单不一致。')
  if (row.plugin !== undefined) skill.plugin = checkedPlugin(row.plugin)
  if (row.kind !== undefined) skill.kind = row.kind
  if (row.entry !== undefined) skill.entry = row.entry
  if (row.requires !== undefined) skill.requires = row.requires
  if (row.runtime !== undefined) skill.runtime = row.runtime
  if (row.dependencies !== undefined) skill.dependencies = row.dependencies
  if (row.derivedFrom !== undefined) skill.derivedFrom = cleanOrigin(row.derivedFrom)
  if (row.reuse !== undefined) skill.reuse = row.reuse.map(source => ({ ...source, origin: cleanOrigin(source.origin) }))
  if (row.history !== undefined) skill.history = row.history.map(({ name, sha256 }) => ({ name, sha256 }))
  validateStoredComponent(skill)
  if (stated && !isDeepStrictEqual(componentInfo(skill), stated))
    throw new Error('组件声明 component.json 与交付清单不一致。')
  return row.origin ? cleanOrigin(row.origin) : undefined
}
