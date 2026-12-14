// Keep the route triples and request shapes aligned with
// harnessgrad/customization/workflow/research/native.py. A model alias alone
// never authorizes forwarding hosted tools to a compatible relay.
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
  state: 'ready' | 'unadapted' | 'unsupported'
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

export function nativeRoute(baseUrl: string, model: string, wire: WireApi | undefined): NativeRoute {
  let provider: NativeProvider | undefined
  const info = () => (provider ? { provider, label: labels[provider] } : { label: '模型原生搜索' })
  const ready = (variant: NonNullable<NativeRoute['variant']>): NativeRoute => ({
    ...info(),
    state: 'ready',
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
  // Match the literal authority and path before URL normalization. No user
  // info, escapes, query, non-standard port, proxy prefix or path traversal.
  const route = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[a-z0-9./-]*)?$/i.exec(baseUrl)
  if (!route || /\s/.test(baseUrl)) return unadapted(endpoint)
  const host = route[1].toLowerCase()
  const path = (route[2] ?? '').replace(/\/+$/, '')
  const responses = wire === 'openai-responses'
  const alias = model.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  if (host === 'api.openai.com' && path === '/v1') {
    provider = 'openai'
    if (model === 'gpt-5-search-api') return unadapted('未适配每次请求必定搜索的专用模型。')
    if (!openai.includes(alias)) return unadapted()
    return responses ? ready('sources') : unsupported()
  }
  if (host === 'api.deepseek.com' && (!path || path === '/v1')) {
    provider = 'deepseek'
    if (flash.includes(model)) return ready('deepseek')
    if (model !== 'deepseek-v4-pro') return unadapted()
    return responses ? ready('tool') : unsupported()
  }
  const workspace = workspaceHost.exec(host)
  if (path === '/compatible-mode/v1' && (shared.includes(host) || workspace)) {
    provider = 'qwen'
    if (/^(?:token-plan|trial)\./.test(host)) return unadapted(endpoint)
    if (responses) {
      if (
        host === 'dashscope-us.aliyuncs.com' ||
        (workspace && !['cn-beijing', 'ap-southeast-1', 'cn-hongkong'].includes(workspace[1]))
      )
        return unadapted(endpoint)
      if (model === 'qwen-plus-2025-01-25' || alias === 'qwen-max') return unsupported(noSearch)
      return qwen.includes(alias) || model === 'qwen3.8-omni-flash' ? ready('tool') : unadapted()
    }
    if (host !== 'dashscope.aliyuncs.com' && workspace?.[1] !== 'cn-beijing') return unadapted(endpoint)
    return qwen.includes(alias) || alias === 'qwen-max' ? ready('qwen') : unadapted()
  }
  if ((host === 'api.moonshot.cn' || host === 'api.moonshot.ai') && path === '/v1') {
    provider = 'kimi'
    if (!kimi.includes(model)) return unadapted()
    return responses ? ready('sources') : unsupported()
  }
  const globalGlm = host === 'api.z.ai' && path === '/api/paas/v4'
  if (globalGlm || (host === 'open.bigmodel.cn' && (path === '/api/v1' || path === '/api/paas/v4'))) {
    provider = 'glm'
    if (globalGlm && (responses || !glm.includes(model))) return unadapted(endpoint)
    if (!glm.includes(model)) return unadapted()
    if (responses !== (path === '/api/v1')) return unsupported()
    return ready(responses ? 'tool' : globalGlm ? 'glm-global' : 'glm-cn')
  }
  if (host === 'tokenhub.tencentmaas.com' && path === '/v1') {
    provider = 'hy'
    if (model === 'hy4-flash') return unsupported(noSearch)
    if (!['hy3', 'hy4'].includes(model)) return unadapted()
    return ready(responses ? 'tool' : 'hy')
  }
  if (host === 'api.xiaomimimo.com' && path === '/v1') {
    provider = 'mimo'
    if (!mimo.includes(model)) return unadapted()
    return responses ? unsupported() : ready('tool')
  }
  if (host === 'api.ant-ling.com' && path === '/v1') {
    provider = 'ling'
    if (!ling.includes(model)) return unadapted()
    return responses ? unadapted(protocol) : ready('ling')
  }
  return unadapted(endpoint)
}

export function nativeSearchStatus(env: NodeJS.ProcessEnv): NativeStatus {
  const { state, label, reason } = nativeRoute(
    env.HG_CUSTOMIZATION_BASE_URL ?? '',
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
  if (route.state !== 'ready') return body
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
