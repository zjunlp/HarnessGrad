import { modelAddressKind } from './model-address.ts'

// A native search recipe says what to send, not whether a relay forwards it.
// The test and the coordinator resolve the same model, endpoint and protocol.
export const labels = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  kimi: 'Kimi',
  glm: 'GLM',
  hy: '腾讯混元',
  mimo: '小米 MiMo',
  ling: '蚂蚁百灵',
}
export type NativeProvider = keyof typeof labels
export type WireApi = 'openai-completions' | 'openai-responses'
export type NativeStatus = {
  state: 'ready' | 'unverified' | 'unadapted' | 'unsupported'
  label: string
  reason?: string
}
export type NativeRoute = NativeStatus & {
  provider?: NativeProvider
  variant?: 'tool' | 'sources' | 'deepseek' | 'qwen' | 'glm-cn' | 'glm-global' | 'hy' | 'ling'
}

export function wireApi(value?: string): WireApi | undefined {
  switch (value?.trim()) {
    case undefined:
    case 'openai-completions':
    case 'chat-completions':
    case 'chat_completions':
      return 'openai-completions'
    case 'openai-responses':
    case 'responses':
      return 'openai-responses'
  }
}

const openai = [
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.4-nano',
  'gpt-5',
]
const flash = ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']
const qwen = [
  'qwen4-max',
  'qwen4-35b-a3b',
  'qwen3.8-max',
  'qwen3.8-max-0902',
  'qwen3.8-flash',
  'qwen3.8-2.4t-a95b',
  'qwen3.8-27b',
  'qwen3.7-max',
  'qwen3.7-max-preview',
  'qwen3.7-plus',
  'qwen3.7-flash',
  'qwen3.6-plus',
  'qwen3.6-flash',
  'qwen3.6-35b-a3b',
  'qwen3.5-plus',
  'qwen3.5-flash',
  'qwen3.5-397b-a17b',
  'qwen3.5-122b-a10b',
  'qwen3.5-27b',
  'qwen3.5-35b-a3b',
  'qwen-plus',
  'qwen-flash',
]
const shared = [
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'dashscope-us.aliyuncs.com',
  'cn-hongkong.dashscope.aliyuncs.com',
]
const workspaceHost =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(cn-beijing|ap-southeast-1|cn-hongkong|ap-northeast-1|eu-central-1|us-east-1)\.maas\.aliyuncs\.com$/
const kimi = ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']
const glm = ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2']
const mimo = ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed']
const ling = [
  'ling-3.2-flash',
  'ling-3.2-air',
  'ling-3.1-flash',
  'ling-3.0-flash-vl',
  'ling-3.0-flash',
  'ling-3.0-tiny',
]

export function canRequestNative(state: string) {
  return state === 'ready' || state === 'unverified'
}

const authorities: Record<string, NativeProvider> = {
  'api.openai.com': 'openai',
  'api.deepseek.com': 'deepseek',
  'api.moonshot.cn': 'kimi',
  'api.moonshot.ai': 'kimi',
  'open.bigmodel.cn': 'glm',
  'api.z.ai': 'glm',
  'tokenhub.tencentmaas.com': 'hy',
  'api.xiaomimimo.com': 'mimo',
  'api.ant-ling.com': 'ling',
}

function modelProvider(model: string): NativeProvider | undefined {
  const alias = model.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  if (openai.includes(alias) || model === 'gpt-5-search-api') return 'openai'
  if (flash.includes(model) || model === 'deepseek-v4-pro' || /^deepseek-v4\.1-flash(?:-\d{4})?$/.test(model))
    return 'deepseek'
  if (qwen.includes(alias) || alias === 'qwen-max' || model === 'qwen3.8-omni-flash') return 'qwen'
  if (kimi.includes(model)) return 'kimi'
  if (glm.includes(model)) return 'glm'
  if (['hy3', 'hy4', 'hy4-flash'].includes(model)) return 'hy'
  if (mimo.includes(model)) return 'mimo'
  if (ling.includes(model)) return 'ling'
}

export function nativeRoute(baseUrl: string, model: string, wire: WireApi | undefined): NativeRoute {
  let provider: NativeProvider | undefined
  const info = () => (provider ? { provider, label: labels[provider] } : { label: '模型原生搜索' })
  const ready = (variant: NonNullable<NativeRoute['variant']>): NativeRoute => ({
    ...info(),
    state: official ? 'ready' : 'unverified',
    variant,
  })
  const unadapted = (reason = '尚未适配该模型的原生搜索。'): NativeRoute => ({
    ...info(),
    state: 'unadapted',
    reason,
  })
  const unsupported = (reason = '该模型不支持所选协议下的原生搜索。'): NativeRoute => ({
    ...info(),
    state: 'unsupported',
    reason,
  })
  const protocol = '尚未适配该模型请求协议。'
  const endpoint = '尚未适配该模型服务地址或区域。'
  const noSearch = '该模型不支持原生搜索。'
  model = model.trim().toLowerCase()
  if (!model) return unadapted('请配置定制模型。')
  if (!wire) return unadapted(protocol)
  // Check the literal path before URL parsing normalizes away traversal.
  if (/[?#@\\%\s]/.test(baseUrl) || /\/\.{1,2}(?:\/|$)/.test(baseUrl)) return unadapted(endpoint)
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return unadapted(endpoint)
  }
  const host = url.hostname.toLowerCase()
  if (!/^https?:\/\/[^/]/i.test(baseUrl) || !modelAddressKind(baseUrl, url)) return unadapted(endpoint)
  const responses = wire === 'openai-responses'
  const path = url.pathname.replace(/\/+$/, '')
  if (/\/(chat\/completions|responses)$/.test(path) && responses !== path.endsWith('/responses'))
    return unadapted(protocol)
  const root = path.replace(/\/(chat\/completions|responses)$/, '')
  const workspace = workspaceHost.exec(host)
  const official =
    shared.includes(host) || workspace
      ? 'qwen'
      : Object.hasOwn(authorities, host)
        ? authorities[host]
        : undefined
  // A first-party URL must still match its own region, protocol and model.
  // Never treat an unknown route on a known service as a relay.
  if (official && url.port) return unadapted(endpoint)
  if (
    !official &&
    (host.endsWith('.maas.aliyuncs.com') || /^dashscope(?:-[a-z]+)?\.aliyuncs\.com$/.test(host))
  )
    return unadapted(endpoint)
  const family = modelProvider(model)
  provider = official ?? family
  if (!provider || provider !== family) return unadapted()
  switch (provider) {
    case 'openai':
      if (official && root !== '/v1') return unadapted(endpoint)
      if (model === 'gpt-5-search-api') return unadapted('未适配每次请求必定搜索的专用模型。')
      return responses ? ready('sources') : unsupported()
    case 'deepseek':
      if (official && root && root !== '/v1') return unadapted(endpoint)
      if (model === 'deepseek-v4-pro') return responses ? ready('tool') : unsupported()
      return !official || flash.includes(model) ? ready('deepseek') : unadapted()
    case 'qwen':
      if (official && (root !== '/compatible-mode/v1' || /^(?:token-plan|trial)\./.test(host)))
        return unadapted(endpoint)
      if (responses) {
        if (
          host === 'dashscope-us.aliyuncs.com' ||
          (workspace && !['cn-beijing', 'ap-southeast-1', 'cn-hongkong'].includes(workspace[1]))
        )
          return unadapted(endpoint)
        if (model === 'qwen-plus-2025-01-25' || /^qwen-max(?:-|$)/.test(model)) return unsupported(noSearch)
        return ready('tool')
      }
      if (official && host !== 'dashscope.aliyuncs.com' && workspace?.[1] !== 'cn-beijing')
        return unadapted(endpoint)
      return model === 'qwen3.8-omni-flash' ? unadapted() : ready('qwen')
    case 'kimi':
      if (official && root !== '/v1') return unadapted(endpoint)
      return responses ? ready('sources') : unsupported()
    case 'glm':
      if (host === 'api.z.ai')
        return !responses && root === '/api/paas/v4' ? ready('glm-global') : unadapted(endpoint)
      if (official && root !== '/api/v1' && root !== '/api/paas/v4') return unadapted(endpoint)
      if (official && responses !== (root === '/api/v1')) return unsupported()
      return ready(responses ? 'tool' : 'glm-cn')
    case 'hy':
      if (official && root !== '/v1') return unadapted(endpoint)
      if (model === 'hy4-flash') return unsupported(noSearch)
      return ready(responses ? 'tool' : 'hy')
    case 'mimo':
      if (official && root !== '/v1') return unadapted(endpoint)
      return responses ? unsupported() : ready('tool')
    case 'ling':
      if (official && root !== '/v1') return unadapted(endpoint)
      return responses ? unadapted(protocol) : ready('ling')
  }
}

export function nativeSearchStatus(env: NodeJS.ProcessEnv): NativeStatus {
  const { state, label, reason } = nativeRoute(
    env.HG_CUSTOMIZATION_BASE_URL?.trim() ?? '',
    env.HG_CUSTOMIZATION_MODEL ?? '',
    wireApi(env.HG_CUSTOMIZATION_PI_WIRE_API),
  )
  return { state, label, ...(reason && { reason }) }
}

export type ModelBody = {
  model: string
  stream: boolean
  tools?: { type: string; [key: string]: unknown }[]
  include?: string[]
  [key: string]: unknown
}

// Force retrieval only for the explicit, fixed public test. Regular agent
// turns keep their choice of local tools and hosted search.
export function nativeRequest(route: NativeRoute, body: ModelBody, { probe = false } = {}): ModelBody {
  if (!canRequestNative(route.state)) return body
  const { variant } = route
  if (variant === 'qwen' || variant === 'ling')
    return {
      ...body,
      enable_search: true,
      ...(variant === 'qwen' && { include_tool_usage: true }),
      ...(probe && { search_options: { ...(body.search_options as object), forced_search: true } }),
    }
  if (variant === 'hy')
    return { ...body, web_search_options: { ...(body.web_search_options as object), enable: true } }
  const definition = {
    type: variant === 'deepseek' ? 'deepseek_web_search' : 'web_search',
    ...(probe && route.provider === 'mimo' && { force_search: true }),
    ...((variant === 'glm-cn' || variant === 'glm-global') && {
      web_search: {
        enable: true,
        search_result: true,
        ...(probe && { require_search: true }),
        ...(probe && variant === 'glm-cn' && { search_intent: false }),
        search_engine: variant === 'glm-cn' ? 'search_std' : 'search_pro_jina',
      },
    }),
  }
  const tools = [...(body.tools ?? [])]
  const index = tools.findIndex((item) => item.type === definition.type)
  if (index < 0) tools.push(definition)
  else tools[index] = { ...tools[index], ...definition }
  return {
    ...body,
    tools,
    ...(probe && route.provider === 'openai' && { tool_choice: { type: 'web_search' } }),
    ...(variant === 'sources' && {
      include: [...new Set([...(body.include ?? []), 'web_search_call.action.sources'])],
    }),
  }
}
