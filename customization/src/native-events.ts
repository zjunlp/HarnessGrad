import { labels, type NativeProvider } from './native-search.ts'

export type NativeSearchEvent = {
  label: string
  status: 'reported' | 'completed' | 'failed'
  sourceCount: number
  requests?: number
}

export function nativeActivity({ label, status, sourceCount, requests }: NativeSearchEvent) {
  const action = { reported: '返回检索记录', completed: '检索完成', failed: '检索失败' }[status]
  return label + ' ' + action + (requests === undefined ? '' : '，报告 ' + requests + ' 次请求') +
    '，返回 ' + sourceCount + ' 个来源链接'
}

type Item = Record<string, unknown>
function record(value: unknown): Item {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Item) : {}
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

// Pi exposes provider SSE events, but its transcript only contains assistant
// text, reasoning and local tool calls. Keep opaque hosted continuation items
// in this worker alone and put them back in the same stateless conversation.
export function nativeTranscript(provider: NativeProvider, { probe = false } = {}) {
  const responseHistory = new Map<number, Item>()
  const chatHistory = new Map<number, unknown[]>()
  let next = 0
  let status: NativeSearchEvent['status'] | undefined
  let requests = 0
  const urls = new Set<string>()

  function observed(phase?: unknown) {
    if (phase === 'failed') status = 'failed'
    else if (phase === 'completed' && status !== 'failed') status = 'completed'
    else status ??= 'reported'
  }
  function sources(value: unknown) {
    for (const entry of list(value)) {
      const link = typeof entry === 'string' ? entry : (record(entry).url ?? record(entry).link)
      const url = typeof link === 'string' && URL.parse(link)
      if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
        // The URI is used only for deduplication. No link, search term, opaque
        // ID, argument or provider text can reach the activity callback.
        urls.add(url.href)
        observed()
      }
    }
  }
  function annotations(value: unknown) {
    // A link can be present in the answer even if a relay stripped the tool.
    if (probe) return
    for (const item of list(value).map(record))
      if (item.type === 'url_citation') sources([item.url_citation ?? item])
  }
  function call(item: Item, phase: unknown) {
    const outcome = item.error ? 'failed' : (item.status ?? phase)
    observed(outcome)
    if (probe && outcome !== 'completed') return
    const action = record(item.action)
    sources(action.sources)
    sources(item.sources)
    sources([item.page])
    if (provider === 'glm') {
      sources(action.source)
      sources(item.result)
    }
  }
  function output(value: unknown, index: unknown, phase: unknown) {
    const item = record(value)
    if (item.type === 'web_search_call') {
      // Ending the enclosing reply alone cannot attest to tool completion.
      call(item, probe ? 'reported' : phase)
      if (phase === 'completed' && typeof index === 'number' && Number.isSafeInteger(index) && index >= 0)
        responseHistory.set(next + index, item)
    }
    if (item.type === 'message' && item.role === 'assistant')
      for (const part of list(item.content)) annotations(record(part).annotations)
  }
  function feed(value: unknown) {
    const ev = record(value)
    if (
      typeof ev.type === 'string' &&
      ev.type.startsWith('response.web_search_call.') &&
      ((typeof ev.item_id === 'string' && ev.item_id) ||
        (Number.isSafeInteger(ev.output_index) && Number(ev.output_index) >= 0))
    )
      observed(ev.type.slice('response.web_search_call.'.length))
    if (ev.type === 'response.output_item.done' || ev.type === 'response.output_item.added')
      output(ev.item, ev.output_index, ev.type.endsWith('.done') ? 'completed' : 'reported')
    if (ev.type === 'response.output_text.annotation.added') annotations([ev.annotation])
    if (ev.type === 'response.content_part.done') annotations(record(ev.part).annotations)
    const body = record(ev.response ?? ev)
    list(body.output).forEach((item, index) => output(item, index, body.status))
    const choice = record(list(body.choices)[0])
    const delta = record(choice.delta ?? choice.message)
    annotations(delta.annotations)
    const usage = record(body.usage)
    let reported: unknown
    switch (provider) {
      case 'deepseek': {
        const progress = record(choice.server_tool_event)
        const inspect = (value: unknown, phase: unknown) => {
          const item = record(value)
          if (item.type === 'deepseek_web_search' || (!probe && item.type === 'deepseek_read_url'))
            call(item, phase)
        }
        inspect(progress.call, progress.type === 'call_completed' ? 'completed' : 'reported')
        const steps = list(delta.server_tool_calls)
        if (steps.length) {
          chatHistory.set(next, steps)
          for (const step of steps)
            for (const item of list(record(step).calls))
              inspect(item, choice.finish_reason ? 'completed' : 'reported')
        }
        const tools = record(usage.server_tool_use)
        reported = tools.tool_search
        if (count(tools.tool_fetch) || count(tools.tool_image_search)) observed()
        break
      }
      case 'glm':
        sources(body.web_search)
        break
      case 'hy':
        sources(delta.search_results)
        reported = record(usage.tool_usage).web_search_call
        break
      case 'mimo':
        reported = record(usage.web_search_usage).tool_usage
        if (count(record(usage.web_search_usage).page_usage)) observed()
        break
      case 'qwen':
        // Some Qwen endpoints report x_tools intents even when retrieval was
        // refused. Only num_requests is evidence of a request.
        reported = record(record(body.tool_usage).web_search).num_requests
        break
    }
    requests = Math.max(requests, count(reported))
    if (requests) observed()
  }

  function restore(items: Item[]) {
    const copy = items.slice()
    for (const [index, item] of [...responseHistory].sort(([a], [b]) => a - b)) copy.splice(index, 0, item)
    for (const [index, steps] of chatHistory)
      if (copy[index]?.role === 'assistant') copy[index] = { ...copy[index], server_tool_calls: steps }
    next = copy.length
    return copy
  }

  function finish(): NativeSearchEvent | undefined {
    if (!status) return
    const result = { label: labels[provider], status, sourceCount: urls.size, ...(requests && { requests }) }
    urls.clear()
    requests = 0
    status = undefined
    return result
  }
  // Restoring indices from the pre-compaction projection could attach hosted
  // results to a different turn. Start a fresh continuation at this boundary.
  function reset() {
    chatHistory.clear()
    responseHistory.clear()
    next = 0
  }
  return { feed, restore, finish, reset }
}
