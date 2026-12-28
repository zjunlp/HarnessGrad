import { piVersion } from './planner-sdk.ts'
import { readFile, readdir } from 'node:fs/promises'
import type { Model } from './config.ts'
import type { WireApi } from './native-search.ts'
import { piChatCompat, thinkingLevels } from './thinking.ts'

export const probeFunction = 'local_test_function'

const protocolFailures = {
  tools: 'Pi 工具声明与所选协议不兼容。需要 function 格式的工具，脚本通过 code 字符串传入。',
  options: 'Pi 生成了当前转发协议不支持的模型参数。请核对协议、思考强度和输出限制。',
  thinking: '该模型地址和协议未适配所选思考强度，请选择服务默认值或其他支持的强度。',
}

// Only these diagnostics may cross the settings boundary. Never include
// provider payloads, headers, user-supplied field names or SDK exceptions.
export class PlannerProtocolError extends Error {
  constructor(issue: keyof typeof protocolFailures) {
    super(protocolFailures[issue])
  }
}

type Source = 'pi' | 'override' | 'fallback'
type Limits = Pick<Model, 'contextWindow' | 'maxTokens'>
type Capabilities = {
  contextWindow: number
  maxTokens: number
  input: ('text' | 'image')[]
  reasoning: boolean
  thinkingLevelMap?: Record<string, string | null>
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  compat: Record<string, unknown>
}

export type PlannerProfile = Capabilities & {
  source: {
    contextWindow: Source
    maxTokens: Source
    input: Exclude<Source, 'override'>
    protocol: Exclude<Source, 'override'>
  }
}

function checkLimits({ contextWindow, maxTokens }: Limits) {
  for (const n of [contextWindow, maxTokens])
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1))
      throw new Error('定制模型的上下文窗口和最大输出必须是正整数。')
  if (maxTokens && contextWindow && maxTokens > contextWindow)
    throw new Error('定制模型的最大输出不可超过上下文窗口。')
}

export function plannerLimits(env: NodeJS.ProcessEnv): Limits {
  const limits: Limits = {}
  for (const [key, field] of [
    ['HG_CUSTOMIZATION_PI_CONTEXT_WINDOW', 'contextWindow'],
    ['HG_CUSTOMIZATION_PI_MAX_TOKENS', 'maxTokens'],
  ] as const) {
    const value = env[key]?.trim()
    if (!value) continue
    if (!/^\d+$/.test(value)) throw new Error(key + ' 必须是正整数。')
    limits[field] = Number(value)
  }
  checkLimits(limits)
  return limits
}

// Match the effective API root, including regional and plan-specific paths.
// Accept the same DeepSeek /v1 alias as the native search adapter.
function key(baseUrl: string, wire: WireApi, id: string) {
  const url = new URL(baseUrl)
  const suffix = wire === 'openai-responses' ? '/responses' : '/chat/completions'
  let path = url.pathname.replace(/\/+$/, '')
  if (path.endsWith(suffix)) path = path.slice(0, -suffix.length)
  if (url.origin === 'https://api.deepseek.com' && path === '/v1') path = ''
  return JSON.stringify([url.origin, path, wire, id])
}

type CatalogEntry = Capabilities & { id: string; baseUrl: string; api: WireApi; type?: string }
type Catalog = Map<string, CatalogEntry>
const catalogs = new Map<string, Promise<Catalog>>()

// Catalog lookup reads static data from the pinned installation without
// initializing a provider or loading user models or credentials.
async function readCatalog(sdk: string): Promise<Catalog> {
  const catalog: Catalog = new Map()
  for (const path of ['../node_modules/@earendil-works/pi-ai/', '../../pi-ai/']) {
    const root = new URL(path, sdk)
    const metadata = await readFile(new URL('package.json', root), 'utf8').catch(() => undefined)
    if (!metadata) continue
    const pkg = JSON.parse(metadata)
    if (pkg.name !== '@earendil-works/pi-ai' || pkg.version !== piVersion) continue
    const dir = new URL('dist/providers/data/', root)
    for (const name of (await readdir(dir)).sort()) {
      if (!/^[a-z0-9-]+\.json$/.test(name)) continue
      const data = JSON.parse(await readFile(new URL(name, dir), 'utf8'))
      for (const wire of ['openai-completions', 'openai-responses'] as const) {
        for (const entry of Object.values<CatalogEntry>(data[wire] ?? {})) {
          if (entry.api !== wire || (entry.type && entry.type !== 'chat')) continue
          if (!entry.baseUrl?.startsWith('https://') || entry.baseUrl.includes('{')) continue
          catalog.set(key(entry.baseUrl, wire, entry.id), entry)
        }
      }
    }
    break
  }
  return catalog
}

export async function resolvePlannerProfile(model: Model, wire: WireApi, sdk?: string): Promise<PlannerProfile> {
  checkLimits(model)
  const levels = thinkingLevels(model.model, wire)
  if (!levels.includes(model.thinkingLevel ?? 'default')) throw new PlannerProtocolError('thinking')
  let known: CatalogEntry | undefined
  if (sdk) {
    if (!catalogs.has(sdk)) catalogs.set(sdk, readCatalog(sdk))
    const catalog = await catalogs.get(sdk)!.catch(() => {
      catalogs.delete(sdk)
      throw new Error('无法读取 Pi 的内置模型表，请检查 Pi ' + piVersion + ' 安装。')
    })
    known = catalog.get(key(model.baseUrl, wire, model.model))
  }
  // Pi's custom-model defaults provide local scheduling bounds only. An
  // unverified output ceiling must not become a provider request parameter.
  const contextWindow = model.contextWindow ?? known?.contextWindow ?? 128000
  const maxTokens = model.maxTokens ?? Math.min(known?.maxTokens ?? 16384, contextWindow)
  checkLimits({ contextWindow, maxTokens })
  const origin = known ? 'pi' : 'fallback'
  const responses = wire === 'openai-responses'
  const compat = known?.compat ?? (responses ? {} : piChatCompat(model.model))
  return {
    contextWindow,
    maxTokens,
    source: {
      contextWindow: model.contextWindow ? 'override' : origin,
      maxTokens: model.maxTokens || (known && maxTokens !== known.maxTokens) ? 'override' : origin,
      protocol: origin,
      input: origin,
    },
    input: known?.input ?? ['text'],
    reasoning: known?.reasoning ?? levels.length > 1,
    thinkingLevelMap: known?.thinkingLevelMap,
    cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      ...compat,
      // Keep instructions and tool declarations in the same stateless shape
      // for every turn. Pi may otherwise prefix the prompt with additional_tools
      // or move the chosen thinking effort into a configuration_update item.
      supportsMidConvoSystemMessages: false,
      supportsMidConvoEffort: false,
      // The relay carries JSON function calls on both wires. Have Pi encode
      // both the script declaration and its call/result history that way.
      supportsOpenAIGrammarTools: false,
      supportsToolSearch: false,
      supportsAdditionalTools: false,
      supportsDeveloperRole: false,
      promptCacheKeyMode: 'disabled',
      // Tool input schemas include mutually exclusive fields. GPT Responses
      // must receive explicit strict:false so it won't require every field.
      supportsStrictMode: known?.compat?.supportsStrictMode ?? (responses && /^gpt-/i.test(model.model)),
      ...(responses ? { supportsMaxOutputTokens: !!(known || model.maxTokens) } : { supportsStore: false }),
    },
  }
}
