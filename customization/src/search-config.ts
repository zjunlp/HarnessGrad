import type { SearchStatus } from '../contract.ts'
import { canRequestNative, nativeSearchStatus } from './native-search.ts'

// Only the research client receives config. Status is safe to send to the UI and Pi.
export type SearchConfig = {
  provider: string
  key: string
  engine: string
  url: string
  workspace: string
  label: string
}

type Service = { label: string; engines?: Record<string, string> }
const services: Record<string, Service> = {
  searxng: { label: 'SearXNG' },
  tavily: { label: 'Tavily Search' },
  brave: { label: 'Brave' },
  'brave-context': { label: 'Brave LLM Context' },
  zhipu: {
    label: '智谱网络搜索',
    engines: {
      search_std: 'Search-Std',
      search_pro: 'Search-Pro',
      search_pro_sogou: 'Search-Pro-Sogou',
      search_pro_quark: 'Search-Pro-Quark',
    },
  },
  deepseek: { label: 'DeepSeek Search API' },
  aliyun: { label: '阿里云 OpenSearch 联网搜索' },
  tencent: { label: '腾讯云元宝搜索' },
  kimi: { label: 'Kimi 联网搜索', engines: { basic: 'Basic', pro: 'Pro' } },
  minimax: { label: 'MiniMax M Plan 网络搜索', engines: { cn: '中国大陆', global: '国际' } },
  stepfun: { label: '阶跃星辰网页搜索' },
  'doubao-custom': { label: '豆包搜索 Custom 版' },
  'doubao-global': { label: '豆包搜索 Global 版' },
  baidu: { label: '百度搜索', engines: { standard: '标准版', turbo: '增强版 (Turbo)', pro: '旗舰版 (Pro)' } },
}

export function searchServices() {
  return Object.entries(services).map(([id, { label, engines }]) => ({
    id,
    label,
    engines: Object.entries(engines ?? {}).map(([id, label]) => ({ id, label })),
  }))
}

function searchEndpoint(value: string, provider: string) {
  if (provider === 'aliyun') {
    // Require the workspace origin itself, never a URL with a path or credentials.
    if (
      !/^(?:https:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+opensearch\.aliyuncs\.com(?::443)?\/?$/i.test(
        value,
      )
    )
      return
    return new URL(value.includes('://') ? value : 'https://' + value).origin
  }
  if (!/^https?:\/\/[^/?#]+/i.test(value) || /[\s\\#\p{Cc}]/u.test(value) || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.username || url.password || !url.hostname) return
  return url.href
}

type Selection = { status: SearchStatus; config?: SearchConfig }
export function searchSelection(env: NodeJS.ProcessEnv = process.env): Selection {
  const field = (name: string) => env['HG_CUSTOMIZATION_SEARCH_' + name]?.trim() ?? ''
  if (env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() === 'off')
    return { status: { state: 'off', provider: 'disabled', label: '联网研究已关闭' } }
  const provider = field('PROVIDER').toLowerCase() || (field('URL') ? 'searxng' : 'disabled')
  if (provider === 'disabled') return { status: { state: 'disabled', provider, label: '未配置通用搜索' } }
  if (provider === 'native') {
    const status = nativeSearchStatus(env)
    if (canRequestNative(status.state) && !env.HG_CUSTOMIZATION_API_KEY?.trim())
      return { status: { state: 'incomplete', provider, label: status.label, reason: '缺少定制模型密钥' } }
    return { status: { provider, ...status } }
  }
  if (!Object.hasOwn(services, provider))
    return {
      status: {
        state: 'unadapted',
        provider: 'unknown',
        label: '未知搜索服务',
        reason: '请检查 HG_CUSTOMIZATION_SEARCH_PROVIDER',
      },
    }
  const service = services[provider]
  let label = service.label
  const invalid = (reason: string): Selection => ({
    status: { provider, state: 'incomplete', label, reason },
  })
  let engine = ''
  if (service.engines) {
    engine = field('ENGINE') || Object.keys(service.engines)[0]
    if (!Object.hasOwn(service.engines, engine)) return invalid('请检查 HG_CUSTOMIZATION_SEARCH_ENGINE')
    label += ' ' + service.engines[engine]
  }
  const key = field('API_KEY')
  if (!key && provider !== 'searxng') return invalid('缺少 HG_CUSTOMIZATION_SEARCH_API_KEY')
  if (key && !/^[!-~]+$/.test(key)) return invalid('请检查 HG_CUSTOMIZATION_SEARCH_API_KEY')
  let url = '',
    workspace = ''
  if (provider === 'searxng' || provider === 'aliyun') {
    url = searchEndpoint(field('URL'), provider) ?? ''
    if (!url) return invalid('请检查 HG_CUSTOMIZATION_SEARCH_URL')
    if (provider === 'aliyun') {
      workspace = field('WORKSPACE') || 'default'
      if (/[/\\%\p{Cc}]/u.test(workspace) || workspace === '.' || workspace === '..')
        return invalid('请检查 HG_CUSTOMIZATION_SEARCH_WORKSPACE')
    }
  }
  return {
    status: { state: 'ready', provider, label, ...(engine && { engine }) },
    config: { provider, label, key, url, workspace, engine },
  }
}

export function searchStatus(env: NodeJS.ProcessEnv = process.env) {
  return searchSelection(env).status
}
