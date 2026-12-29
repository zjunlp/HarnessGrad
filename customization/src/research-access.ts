import type { Run } from '../contract.ts'
import { canCallModelDestination, effectiveSessionOutbound, hostedSearchPermitted } from './controls.ts'
import type { Model } from './config.ts'
import { canRequestNative } from './native-search.ts'
import type { Records } from './records.ts'
import { OutboundBlockedError, type OutboundGate } from './research-client.ts'
import { searchStatus } from './search-config.ts'

export const networkResearchTools = new Set(['search_web', 'fetch_source', 'search_public_web', 'download_source'])

// Include changes to upstream runs as well. The operation's live gate knows which
// sources and recipients it uses. Unrelated changes leave its signal untouched.
export async function withOutboundPermission<T>(
  records: Pick<Records, 'watchAuth'> | undefined,
  check: OutboundGate,
  signal: AbortSignal,
  action: (active: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  const controller = new AbortController()
  const recheck = () => {
    if (controller.signal.aborted) return
    try {
      const grant = check()
      if (!grant.allowed) controller.abort(new OutboundBlockedError(grant.reason))
    } catch (error) {
      controller.abort(error)
    }
  }
  const unsubscribe = records?.watchAuth?.(recheck)
  const active = AbortSignal.any([signal, controller.signal])
  try {
    recheck()
    active.throwIfAborted()
    const result = await action(active)
    recheck()
    active.throwIfAborted()
    return result
  } catch (error) {
    active.throwIfAborted()
    throw error
  } finally {
    unsubscribe?.()
  }
}

// Use the actual request. An in-memory model or a restored run can differ
// from today's service default.
export function modelSearchStatus(model: Model) {
  return searchStatus({
    ...process.env,
    HG_CUSTOMIZATION_MODEL: model.model,
    HG_CUSTOMIZATION_BASE_URL: model.baseUrl,
    HG_CUSTOMIZATION_API_KEY: model.apiKey,
    HG_CUSTOMIZATION_PI_WIRE_API: model.wireApi ?? process.env.HG_CUSTOMIZATION_PI_WIRE_API,
  })
}

export function nativeSearchAvailable(status: ReturnType<typeof modelSearchStatus>) {
  return status.provider === 'native' && canRequestNative(status.state)
}

export function sessionSearch(model: Model, run: Run, records?: Records) {
  const current = records?.get?.(run.id) ?? run
  const search = modelSearchStatus(model)
  const hostedSearch = nativeSearchAvailable(search) && hostedSearchPermitted(current, records) &&
    canCallModelDestination(model.baseUrl, effectiveSessionOutbound(current, records)).allowed
  return { search, hostedSearch }
}

// Describe the actual tools on this session. A configured endpoint is not a
// completed search, a search result is not a downloaded or verified original.
export function researchGuidance(
  tools: readonly { name: string }[],
  status: ReturnType<typeof modelSearchStatus>,
  hosted: boolean,
  direct?: ReturnType<OutboundGate>,
) {
  const names = new Set(tools.map(tool => tool.name))
  const isolated = names.has('run_public_research')
  const route = (available: boolean) => available ? '可直接使用' : '当前会话未开放'
  const web = status.provider === 'native' ? '未启用（当前选择模型原生搜索）'
    : status.state === 'ready' ? route(names.has('search_public_web'))
    : status.reason ?? status.label
  const native = status.provider !== 'native' ? '未启用' : nativeSearchAvailable(status)
    ? route(hosted) + (status.state === 'unverified' ? '（中转支持待验证）' : '')
    : status.reason ?? status.label
  return [
    '本会话研究通道（可请求不代表请求已成功）。',
    direct && !direct.allowed ? direct.reason : '',
    '模型原生搜索 ' + native + '。',
    '通用网页搜索 search_public_web ' + web + '。',
    '文献 search_web / fetch_source ' + route(names.has('search_web')) + '。',
    '按公开地址下载原件 download_source ' + route(names.has('download_source')) + '。',
    '插件发现 search_plugins ' + route(names.has('search_plugins')) + '。',
    names.has('read_plugin_source') ? '用 read_plugin_source 查本机保存的同版本原件及缺口。' : '',
    names.has('fetch_plugin_source') ? '可用 fetch_plugin_source 补取同一版本的归档和共享文件。' : '',
    isolated ? '独立检索 run_public_research 的可用渠道和线索见工具说明。' : '',
    names.has('read_source') ? '用 list_sources 和 read_source 查阅已保存资料。' : '',
    '查询可含获准的原文、技术符号及表达式。禁止整文件上传。摘要只支持其实际覆盖内容。',
    names.has('list_research_files') ? '用 list_research_files 找下载原件和分析产物，按编号引用到任务输入、参考或判据。' : '',
  ].join('')
}
