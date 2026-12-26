import type { SearchConfig } from './search-config.ts'
import { webSearch } from './research-client.ts'
import { RequestFailure } from './research-diagnostics.ts'

// Exercise the selected adapter and response parser, without publishing hits,
// recording evidence or passing any of the run's private context.
export async function probeSearch(config: SearchConfig, signal: AbortSignal): Promise<string> {
  try {
    signal.throwIfAborted()
    const { hits } = await webSearch(config, 'Unicode Consortium', 0, signal)
    signal.throwIfAborted()
    return hits.length ? '搜索服务已返回可解析的结果。' : '搜索服务连接正常，本次查询无结果。'
  } catch (error) {
    if (!signal.aborted && error instanceof RequestFailure)
      throw new Error('搜索测试未完成。' + error.message)
    throw new Error('搜索测试未完成，请检查服务配置、访问权限和网络连接。')
  }
}
