import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { actorWireKey, actorWireSettings, configuredModels, graderKeys, supportsThinking } from './config.ts'
import { HARNESSES, harnessName, supportsActorWire } from './harness.ts'
import { privateContent } from './planner-data.ts'
import { responsesUrl } from './actor.ts'
import { checkModelAddress } from './model-probe.ts'
import { NativeProbeState } from './native-probe-state.ts'
import { modelEndpoint } from './planner-relay.ts'
import { searchSelection, searchServices, searchStatus } from './search-config.ts'
import { parseWebProxy } from './web-proxy.ts'
import type { CustomizationSettings, SearchFields, SettingsPatch } from './settings-contract.ts'

type Env = NodeJS.ProcessEnv
type Overrides = Omit<SettingsPatch, 'revision'>
const sections = ['planner', 'actor', 'grader', 'search', 'network'] as const
const prefix = 'HG_CUSTOMIZATION_'
const role = { planner: prefix, actor: prefix + 'ACTOR_', grader: prefix + 'GRADER_' }
const known = [
  'MODEL',
  'API_KEY',
  'BASE_URL',
  'THINKING_LEVEL',
  'ACTOR_MODEL',
  'ACTOR_API_KEY',
  'ACTOR_BASE_URL',
  'ACTOR_THINKING_LEVEL',
  'PI_WIRE_API',
  'PI_CONTEXT_WINDOW',
  'PI_MAX_TOKENS',
  'RESEARCH',
  'WEB_PROXY',
  'SEARCH_PROVIDER',
  'SEARCH_API_KEY',
  'SEARCH_ENGINE',
  'SEARCH_URL',
  'SEARCH_WORKSPACE',
]
  .map((name) => prefix + name)
  .concat(graderKeys, HARNESSES.map(actorWireKey))
const keys = known.filter(name => name.endsWith('_API_KEY'))
const services = searchServices()

export class SettingsError extends Error {}

function check(condition: unknown, message = '请检查设置字段。'): asserts condition {
  if (!condition) throw new SettingsError(message)
}
function record(obj: unknown, allowed: readonly string[]): asserts obj is Record<string, unknown> {
  check(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      Object.keys(obj).every((k) => allowed.includes(k)),
  )
}
function field(value: unknown, optional = false) {
  if (optional && value === undefined) return ''
  check(typeof value === 'string' && value.isWellFormed() && !/\p{Cc}/u.test(value))
  return value.trim()
}
function hidden(text: string, env: Env) {
  return (
    keys.some((k) => privateContent(text, env[k]?.trim())) ||
    /(?:^|\/)(?:sk-|github_pat_|gh[pousr]_|Bearer\s+)\S+/i.test(text)
  )
}
function publicUrl(value: string, env: Env) {
  if (/[\s\\?#]/u.test(value) || hidden(value, env)) return ''
  const url = URL.parse(value)
  return url && !url.username && !url.password && ['http:', 'https:'].includes(url.protocol) ? value : ''
}
function readSearch(env: Env): SearchFields {
  const url = env.HG_CUSTOMIZATION_SEARCH_URL?.trim() ?? ''
  const provider =
    env.HG_CUSTOMIZATION_SEARCH_PROVIDER?.trim().toLowerCase() || (url ? 'searxng' : 'disabled')
  const service = services.find((s) => s.id === provider)
  return {
    provider,
    engine: service?.engines.length
      ? env.HG_CUSTOMIZATION_SEARCH_ENGINE?.trim() || service.engines[0].id
      : '',
    url: ['searxng', 'aliyun'].includes(provider) ? url : '',
    workspace: provider === 'aliyun' ? env.HG_CUSTOMIZATION_SEARCH_WORKSPACE?.trim() || 'default' : '',
  }
}
function sameSearch(a: SearchFields, b: SearchFields) {
  return (
    a.provider === b.provider &&
    a.url === b.url &&
    a.workspace === b.workspace &&
    (a.provider !== 'minimax' || a.engine === b.engine)
  )
}
function baseUrl(env: Env, key: keyof typeof role) {
  return env[role[key] + 'BASE_URL']?.trim().replace(/\/+$/, '') ?? ''
}

// Keep explicit keys in the private overrides only. A key from the launch
// environment is inherited only while its destination is still the same.
function effective(start: Env, overrides: Overrides): Env {
  const env = { ...start }
  for (const key of ['planner', 'actor', 'grader'] as const) {
    const row = overrides[key]
    if (!row) continue
    if ('shared' in row) {
      for (const field of graderKeys) env[field] = undefined
      continue
    }
    const name = role[key]
    env[name + 'MODEL'] = row.model
    env[name + 'BASE_URL'] = row.baseUrl
    env[name + 'THINKING_LEVEL'] = row.thinkingLevel ?? 'default'
    env[name + 'API_KEY'] = row.apiKey ?? (row.baseUrl === baseUrl(start, key) ? start[name + 'API_KEY'] : '')
  }
  if (overrides.planner) env.HG_CUSTOMIZATION_PI_WIRE_API = overrides.planner.wireApi
  if (overrides.grader && 'wireApi' in overrides.grader)
    env.HG_CUSTOMIZATION_GRADER_WIRE_API = overrides.grader.wireApi
  for (const id of HARNESSES) {
    const wire = overrides.actor?.wireApis?.[id]
    if (wire) env[actorWireKey(id)] = wire
  }
  if (overrides.network) {
    env.HG_CUSTOMIZATION_WEB_PROXY = overrides.network.proxy
    env.HG_CUSTOMIZATION_RESEARCH = overrides.network.enabled ? 'on' : 'off'
  }
  if (overrides.search) {
    const s = overrides.search
    env.HG_CUSTOMIZATION_SEARCH_PROVIDER = s.provider
    env.HG_CUSTOMIZATION_SEARCH_URL = s.url ?? ''
    env.HG_CUSTOMIZATION_SEARCH_ENGINE = s.engine ?? ''
    env.HG_CUSTOMIZATION_SEARCH_WORKSPACE = s.workspace ?? ''
    env.HG_CUSTOMIZATION_SEARCH_API_KEY =
      s.apiKey ??
      (sameSearch(readSearch(start), readSearch(env)) ? start.HG_CUSTOMIZATION_SEARCH_API_KEY : '')
  }
  return env
}
function credential(
  row: Record<string, unknown>,
  stored: string | undefined,
  same: boolean,
  optional = false,
) {
  if (row.apiKey === undefined) return same ? stored : undefined
  const key = field(row.apiKey)
  check((optional && !key) || /^[!-~]+$/.test(key), '请检查 API 密钥，不可包含空白。')
  return key
}
function update(start: Env, prior: Overrides, input: unknown, loading = false): Overrides {
  record(input, sections)
  const previous = effective(start, prior)
  const next = { ...prior }
  for (const name of sections) {
    const row = input[name]
    if (row === undefined) continue
    if (row === null) {
      delete next[name]
      continue
    }
    if (name === 'network') {
      record(row, ['proxy', 'enabled'])
      const proxy = field(row.proxy)
      check(typeof row.enabled === 'boolean')
      try {
        parseWebProxy(proxy)
      } catch {
        throw new SettingsError('请填写不含凭据和路径的 HTTP 或 HTTPS 代理地址。')
      }
      next.network = { enabled: row.enabled, proxy }
    } else if (name === 'search') {
      record(row, ['provider', 'url', 'engine', 'workspace', 'apiKey'])
      const provider = field(row.provider)
      const service = services.find((s) => s.id === provider)
      check(service || provider === 'disabled' || provider === 'native', '请选择有效的搜索服务。')
      if (!service) {
        next.search = { provider }
        continue
      }
      const url = ['searxng', 'aliyun'].includes(provider) ? field(row.url) : ''
      check(!/[?#@\\\s]/u.test(url) && !hidden(url, previous), '搜索地址不能包含凭据、查询参数或片段。')
      const workspace = provider === 'aliyun' ? field(row.workspace, true) || 'default' : ''
      const engine = service.engines.length ? field(row.engine, true) || service.engines[0].id : ''
      const search = { provider, url, workspace, engine }
      const same = sameSearch(readSearch(previous), search)
      next.search = { ...search, apiKey: credential(row, prior.search?.apiKey, same, provider === 'searxng') }
      const env = effective(start, next)
      const selection = searchSelection({
        ...env,
        HG_CUSTOMIZATION_RESEARCH: 'on',
        ...(loading &&
          !env.HG_CUSTOMIZATION_SEARCH_API_KEY && { HG_CUSTOMIZATION_SEARCH_API_KEY: 'check-shape' }),
      })
      check(selection.config, selection.status.reason ?? '请检查搜索服务和密钥。')
    } else if (name === 'grader' && typeof row === 'object' && 'shared' in row) {
      record(row, ['shared'])
      check(row.shared === true)
      next.grader = { shared: true }
    } else {
      const allowed = ['model', 'baseUrl', 'apiKey', 'thinkingLevel']
      allowed.push(name === 'actor' ? 'wireApis' : 'wireApi')
      record(row, allowed)
      const model = field(row.model)
      const thinkingLevel = row.thinkingLevel === undefined ? 'default' : row.thinkingLevel
      const url = field(row.baseUrl).replace(/\/+$/, '')
      check(
        model && !/\s/.test(model) && !hidden(model, previous),
        '请检查模型名称，密钥应填入单独的密钥栏。',
      )
      check(url && publicUrl(url, previous), '请填写不含凭据或查询参数的模型地址。')
      const same = url === baseUrl(previous, name)
      const saved = prior[name]
      const apiKey = credential(row, saved && 'apiKey' in saved ? saved.apiKey : undefined, same)
      const fields = { model, baseUrl: url, apiKey }
      if (name !== 'actor') {
        const label = name === 'grader' ? '评分模型' : '定制模型'
        const wireApi = row.wireApi
        check(
          wireApi === 'openai-completions' || wireApi === 'openai-responses',
          '请选择' + label + '的请求协议。',
        )
        check(
          supportsThinking(model, thinkingLevel, wireApi),
          '请选择当前' + label + '和协议支持的思考强度。',
        )
        next[name] = { ...fields, wireApi, thinkingLevel }
      } else {
        check(supportsThinking(model, thinkingLevel, 'actor'), '请选择当前答题模型支持的思考强度。')
        const wireApis = { ...prior.actor?.wireApis }
        if (row.wireApis !== undefined) {
          record(row.wireApis, HARNESSES)
          for (const id of HARNESSES) {
            if (!Object.hasOwn(row.wireApis, id)) continue
            const wire = row.wireApis[id]
            check(supportsActorWire(id, wire), harnessName(id) + ' 不支持所选答题协议。')
            wireApis[id] = wire
          }
        }
        next.actor = { ...fields, thinkingLevel, ...(Object.keys(wireApis).length && { wireApis }) }
      }
      try {
        const selected = next[name]
        const endpoint = selected && 'wireApi' in selected ? modelEndpoint(url, selected.wireApi) : responsesUrl(url)
        if (url !== baseUrl(start, name)) checkModelAddress(url, endpoint)
      } catch {
        throw new SettingsError('请检查模型协议和地址。请用公网 HTTPS 域名或明确指定本机回环地址。')
      }
      check(
        loading || effective(start, next)[role[name] + 'API_KEY']?.trim(),
        '首次配置或更换模型服务地址时，请填写相应的 API 密钥。',
      )
    }
  }
  const env = effective(start, next)
  for (const section of Object.values(next)) {
    if (!section) continue
    for (const [k, v] of Object.entries(section))
      if (k !== 'apiKey' && typeof v === 'string' && v)
        check(!hidden(v, env), '请勿将 API 密钥填入其他字段。')
  }
  return next
}

function load(path: string, start: Env): Overrides {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077)
      throw new Error()
    return update(start, {}, JSON.parse(readFileSync(fd, 'utf8')), true)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error('请检查定制服务 settings.json 的格式、所有者和文件权限（0600）。')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
function persist(path: string, data: Overrides) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

export class Settings {
  readonly nativeProbe = new NativeProbeState()
  readonly path: string
  private readonly start: Env
  private overrides: Overrides
  revision: string = randomUUID()
  constructor(home: string, env: Env = process.env) {
    this.path = join(home, 'settings.json')
    this.start = Object.fromEntries(known.map((k) => [k, env[k]]))
    this.overrides = load(this.path, this.start)
    this.nativeProbe.select(configuredModels(this.current).planner)
  }
  get current() {
    return effective(this.start, this.overrides)
  }
  preview(input: unknown) {
    const data = update(this.start, this.overrides, input)
    return { data, env: effective(this.start, data) }
  }
  // Probes use a candidate snapshot and never call install or commit.
  install(env: Env = process.env) {
    for (const [name, value] of Object.entries(this.current)) {
      if (value === undefined) delete env[name]
      else env[name] = value
    }
  }
  commit(data: Overrides) {
    persist(this.path, data)
    this.overrides = data
    this.nativeProbe.select(configuredModels(this.current).planner)
    this.revision = randomUUID()
    this.install()
  }
  view(): CustomizationSettings {
    const env = this.current
    const { planner, actor, grader } = configuredModels(env)
    const { wireApis, invalidWireApis } = actorWireSettings(env)
    const model = (row: typeof planner) => ({
      model: hidden(row.model, env) ? '' : row.model,
      baseUrl: publicUrl(row.baseUrl, env),
      ...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel } : { invalidThinkingLevel: true as const }),
      hasKey: Boolean(row.apiKey),
    })
    const selected = readSearch(env)
    const service = services.find((s) => s.id === selected.provider)
    const search = { ...selected }
    if (!service && search.provider !== 'native') search.provider = 'disabled'
    if (!service?.engines.some((e) => e.id === search.engine)) search.engine = ''
    if (hidden(search.workspace, env)) search.workspace = ''
    if (search.provider === 'aliyun' && !search.url.includes('://')) {
      if (!/^[a-z0-9.-]+(?::443)?\/?$/i.test(search.url) || hidden(search.url, env)) search.url = ''
    } else search.url = publicUrl(search.url, env)
    let proxy = ''
    try {
      proxy = parseWebProxy(env.HG_CUSTOMIZATION_WEB_PROXY ?? '')?.origin ?? ''
    } catch {
      /* Never echo a malformed URL. */
    }
    return {
      revision: this.revision,
      planner: {
        ...model(planner),
        overridden: !!this.overrides.planner,
        wireApi: planner.wireApi ?? '',
      },
      grader: {
        ...model(grader ?? planner),
        shared: !grader,
        overridden: !!this.overrides.grader,
        wireApi: (grader ?? planner).wireApi ?? '',
      },
      actor: {
        ...model(actor), overridden: !!this.overrides.actor,
        ...(Object.keys(wireApis).length && { wireApis }),
        ...(invalidWireApis.length && { invalidWireApis }),
      },
      search: {
        ...search,
        overridden: !!this.overrides.search,
        hasKey: Boolean(service && env.HG_CUSTOMIZATION_SEARCH_API_KEY?.trim()),
        status: this.nativeProbe.apply(searchStatus(env)),
      },
      network: {
        enabled: env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() !== 'off',
        proxy: hidden(proxy, env) ? '' : proxy,
        overridden: !!this.overrides.network,
      },
      services,
    }
  }
}
