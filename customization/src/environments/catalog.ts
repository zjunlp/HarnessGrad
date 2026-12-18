import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import type { TaskEnvironmentInfo } from '../../contract.ts'
import type { ComponentPlan, TaskProvider } from './component.ts'
import { encode, sha256 } from './store.ts'

type Entry = { id: string; type: string; config: Record<string, unknown> }
type Profile = Omit<TaskEnvironmentInfo, 'components'> & { components: Entry[] }
type Provider = { path: string; sha256: string }
export type EnvironmentPlan = {
  id: string
  digest: string
  components: (Pick<Entry, 'id' | 'type'> & ComponentPlan)[]
}

const builtins: Record<string, string> = {
  audit: './audit-component.ts', repository: './repository-component.ts', web: './web-component.ts',
  simulation: './simulation-component.ts', runtime: './runtime-component.ts',
}

export function validName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value)
}
function assert(ok: unknown): asserts ok {
  if (!ok) throw new Error('任务环境配置无效，请检查环境名称、组件顺序和已注册的类型。')
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Only the operator can register a provider. HTTP inputs select an existing
// profile by ID and never supply a module, filesystem path or credentials.
function catalog() {
  const path = process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  const profiles = new Map<string, Profile>()
  const extensions = new Map<string, Provider>()
  if (!path) return { profiles, extensions }
  let data
  try {
    assert(isAbsolute(path))
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('无法读取 HG_CUSTOMIZATION_ENVIRONMENTS 指定的任务环境配置。')
  }
  assert(object(data) && Array.isArray(data.environments))
  if (data.providers !== undefined) {
    assert(object(data.providers))
    for (const [type, spec] of Object.entries(data.providers)) {
      assert(validName(type) && !Object.hasOwn(builtins, type) && object(spec) &&
        typeof spec.path === 'string' && isAbsolute(spec.path) &&
        typeof spec.sha256 === 'string' && /^[0-9a-f]{64}$/.test(spec.sha256))
      extensions.set(type, { path: spec.path, sha256: spec.sha256 })
    }
  }
  for (const row of data.environments) {
    assert(object(row) && validName(row.id) && !profiles.has(row.id) &&
      typeof row.title === 'string' && row.title.trim() && Array.isArray(row.components) && row.components.length &&
      (row.description === undefined || typeof row.description === 'string'))
    const ids = new Set<string>()
    const components = row.components.map(entry => {
      assert(object(entry) && validName(entry.id) && !ids.has(entry.id) && validName(entry.type) &&
        (Object.hasOwn(builtins, entry.type) || extensions.has(entry.type)) && object(entry.config) &&
        (entry.needs === undefined || (Array.isArray(entry.needs) && entry.needs.every(id => ids.has(id)))))
      ids.add(entry.id)
      return { id: entry.id, type: entry.type, config: entry.config }
    })
    profiles.set(row.id, { id: row.id, title: row.title, description: row.description ?? '', components })
  }
  return { profiles, extensions }
}

export function taskEnvironments(): TaskEnvironmentInfo[] {
  return Array.from(catalog().profiles.values(), ({ components, ...info }) => ({
    ...info, components: components.map(({ id, type }) => ({ id, type })),
  }))
}

const load = createRequire(import.meta.url)
const loaded = new Map<string, string>()
function provider(type: string, spec?: Provider): { factory: TaskProvider; code: string } {
  const path = load.resolve(spec?.path ?? builtins[type]!)
  const code = sha256(readFileSync(path))
  if ((spec && spec.sha256 !== code) || (loaded.has(path) && loaded.get(path) !== code))
    throw new Error('环境组件版本已变化，请核对后重启服务。')
  const module = load(path)
  const factory = spec ? module.default ?? module : module[type + 'Provider']
  assert(typeof factory === 'function')
  loaded.set(path, code)
  return { factory, code }
}

export function planEnvironment(id: string): EnvironmentPlan {
  const { profiles, extensions } = catalog()
  const profile = profiles.get(id)
  if (!profile) throw new Error('所选任务环境未在服务端登记。')
  const components = profile.components.map(entry => {
    try {
      const { factory, code } = provider(entry.type, extensions.get(entry.type))
      const plan = factory(structuredClone(entry.config))
      assert(typeof plan?.open === 'function' && plan.identity !== undefined)
      return { id: entry.id, type: entry.type, open: plan.open, requiredOutputs: plan.requiredOutputs, checkTools: plan.checkTools,
        identity: sha256(encode([code, entry.config, plan.identity])) }
    } catch (cause) {
      throw new Error('无法准备任务环境 ' + id + ' 的组件 ' + entry.id + '，请核对注册配置、依赖和版本。', { cause })
    }
  })
  const digest = sha256(encode(['task-environment-v1', id, components.map(({ id, type, identity }) => [id, type, identity])]))
  return { id, digest, components }
}

export function checkEnvironmentOutputs(plan: EnvironmentPlan, outputs: string[]) {
  for (const component of plan.components) {
    for (const path of component.requiredOutputs ?? []) {
      if (!outputs.includes(path)) throw new Error('任务环境要求在交付清单中声明 ' + path + '。')
    }
  }
}

// Resolve payloads only from the operator registry. No archive-supplied path
// or module is ever evaluated when reconstructing a runtime.
export function runtimeConfig(profile: string, component: string): Record<string, unknown> {
  const entry = catalog().profiles.get(profile)?.components.find(c => c.id === component && c.type === 'runtime')
  if (!entry) throw new Error('无法找到已登记的运行时组件。')
  return entry.config
}
