import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import type { FileTask, TaskCapabilities, TaskEnvironmentInfo } from '../../contract.ts'
import type { ComponentPlan, TaskProvider, TaskTools } from './component.ts'
import { runtimeLock, type RuntimeLock } from './runtime-component.ts'
import { publicText } from './runtime-files.ts'
import { encode, sha256 } from './store.ts'
import { repositoryCheckHint } from './repository-actions.ts'
import { simulationBatchLimit } from './simulation-adapters.ts'
import { webTools } from './web-component.ts'

type Entry = { id: string; type: string; config: Record<string, unknown>; capabilities?: TaskCapabilities }
type Profile = Omit<TaskEnvironmentInfo, 'components'> & { components: Entry[] }
type Provider = { path: string; sha256: string }
export type EnvironmentPlan = {
  id: string
  digest: string
  components: (Pick<Entry, 'id' | 'type'> & ComponentPlan & { runtimeLock?: () => RuntimeLock })[]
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

function declaredCapabilities(value: unknown): TaskCapabilities {
  assert(object(value) && object(value.tools))
  const { tools, recovery = [], limits = [] } = value
  const text = (item: unknown): item is string => typeof item === 'string' && !!item.trim() && publicText(item)
  assert(Object.entries(tools).every(([name, doc]) => validName(name) && text(name) && text(doc)) &&
    Array.isArray(recovery) && recovery.every(name => validName(name) && Object.hasOwn(tools, name)) &&
    Array.isArray(limits) && limits.every(text))
  return { operations: Object.keys(tools), tools: tools as TaskTools, recovery, limits }
}

// Discovery reads only static, public metadata. It must work before provider
// packages, login credentials, simulators or even the selected repo exist.
function capabilities({ type, config, capabilities }: Entry): TaskCapabilities {
  if (type === 'web') {
    const tools = webTools(config)
    return {
      operations: Object.keys(tools), tools,
      recovery: ['observe', 'navigate', 'status', 'reauthenticate'].filter(name => Object.hasOwn(tools, name)),
      limits: [
        config.staticRoot !== undefined ? '仅预览仓库静态页面，修改后用 navigate 重新加载。' : '仅可访问管理员允许的站内页面。',
        '每次使用最新控件编号。提交结果不明时先核实状态，避免重复提交。',
      ],
    }
  }
  if (type === 'simulation') {
    const limit = typeof config.limit === 'number' && Number.isSafeInteger(config.limit) && config.limit > 0
      ? config.limit : undefined
    const tools: TaskTools = {
      observe: '{} 读取指令、当前 step、步数上限 horizon 和动作维度。',
      step: '{"step":0,"actions":[…]} 按最新 step 提交动作，返回新观测。',
    }
    if (Array.isArray(config.cameras) && config.cameras.length)
      tools.frame = '{"camera":"名称"} 读取指定相机当前帧。'
    return {
      operations: Object.keys(tools), tools, recovery: ['observe'],
      limits: ['动作值在 [-1,1] 范围内，结束后无法继续或回退。',
        ...(limit ? ['共 ' + limit + ' 步，每次最多 ' + simulationBatchLimit(config.adapter, limit) + ' 步。'] : [])],
    }
  }
  if (type === 'runtime') {
    const managed = config.runtime !== 'data' && typeof config.produce === 'string' && !!config.produce
    return {
      operations: config.runtime === 'data' ? ['读取挂载数据'] : ['在终端运行工具', ...(managed ? ['run'] : [])],
      ...(managed && { tools: { run: '{"args":["参数"],"stdin":"可选输入"} 用 --bytes 保存受管命令的原始输出。' } }),
      recovery: managed ? ['run'] : [],
      limits: ['工具和依赖只读。', ...(managed ? ['直接运行无法提供受管调用记录。参数有误时可修正后重试。'] : [])],
    }
  }
  if (type === 'repository') return {
    operations: ['在终端读取 /repo 快照', '修改授权范围内的文件', ...(config.publicChecks === true ? ['verify'] : [])],
    ...(config.publicChecks === true && { tools: { verify: repositoryCheckHint } }),
    recovery: config.publicChecks === true ? ['verify'] : [],
    limits: ['仅可保存普通文件，授权路径以作答时的说明为准。'],
  }
  if (type === 'audit') return { operations: [], recovery: [], limits: ['只核对已发生的操作和顺序，无法撤销操作。'] }
  return capabilities ?? { operations: [], recovery: [], limits: ['未登记公开工具说明，作答时以实际提供的操作为准。'] }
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
    const runtimes = new Set<string>()
    const components = row.components.map(entry => {
      assert(object(entry) && validName(entry.id) && !ids.has(entry.id) && validName(entry.type) &&
        (Object.hasOwn(builtins, entry.type) || extensions.has(entry.type)) && object(entry.config) &&
        (entry.needs === undefined || (Array.isArray(entry.needs) && entry.needs.every(id => ids.has(id)))))
      if (entry.type === 'repository' && entry.config.verifyWith !== undefined) {
        const needs = entry.needs
        assert(Array.isArray(needs) && Array.isArray(entry.config.verifyWith) &&
          entry.config.verifyWith.every(id => runtimes.has(id) && needs.includes(id)))
      }
      if (entry.type === 'runtime') runtimes.add(entry.id)
      ids.add(entry.id)
      return { id: entry.id, type: entry.type, config: entry.config,
        ...(extensions.has(entry.type) && entry.capabilities !== undefined &&
          { capabilities: declaredCapabilities(entry.capabilities) }) }
    })
    profiles.set(row.id, { id: row.id, title: row.title, description: row.description ?? '', components })
  }
  return { profiles, extensions }
}

export function taskEnvironments(): TaskEnvironmentInfo[] {
  return Array.from(catalog().profiles.values(), ({ components, ...info }) => ({
    ...info, components: components.map(entry => ({ id: entry.id, type: entry.type, capabilities: capabilities(entry) })),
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
      const verifies = plan.verifies ?? 'unspecified'
      assert(['integrity', 'operation', 'state', 'artifact', 'reply', 'unspecified'].includes(verifies))
      const declared = entry.capabilities?.operations ?? []
      return {
        id: entry.id, type: entry.type, verifies, open: plan.open, requiredOutputs: plan.requiredOutputs,
        // Keep the lock tied to this catalog snapshot even if the operator
        // replaces the registry before an unmeasured task is packaged.
        ...(entry.type === 'runtime' && { runtimeLock: () => runtimeLock(entry.id, entry.config) }),
        checkTools(available: ReadonlySet<string>) {
          for (const tool of declared) assert(available.has(entry.id + '.' + tool))
          plan.checkTools?.(available)
        },
        identity: sha256(encode([code, entry.config, plan.identity, verifies, ...(entry.capabilities ? [entry.capabilities] : [])])),
      }
    } catch (cause) {
      throw new Error('无法准备任务环境 ' + id + ' 的组件 ' + entry.id + '，请核对注册配置、依赖和版本。', { cause })
    }
  })
  const digest = sha256(encode(['task-environment-v1', id, components.map(({ id, type, identity }) => [id, type, identity])]))
  return { id, digest, components }
}

export function checkEnvironmentOutputs(plan: EnvironmentPlan, outputs: string[], goal?: FileTask['environmentRequirement']) {
  if (goal && !plan.components.some(c => c.verifies === goal))
    throw new Error('所选任务环境没有声明完整性检查，无法按此要求验收。')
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
