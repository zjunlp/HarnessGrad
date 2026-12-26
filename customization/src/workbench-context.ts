// Provider tokenization, tool results and any reserved output all affect the
// available context. Only diagnose an actual rejection. Never persist the
// provider's text, which may quote private input, credentials or reasoning.
export class WorkbenchLimitError extends Error {
  constructor(kind: 'context' | 'output' | 'request') {
    super({
      context: '答题模型的上下文不足。可用原消息新建会话，保留项目文件，或缩短消息后再发送。',
      output: '答题模型达到输出上限，未获得完整答复。请缩小任务范围或分步提问。',
      request: '答题模型服务拒绝了过大的请求。请缩短消息或用原消息新建会话，项目文件会保留。',
    }[kind])
  }
}

type Failure = { code?: string; type?: string; message?: string }
type Event = Failure & {
  error?: Failure
  response?: { error?: Failure; incomplete_details?: { reason?: string } }
  choices?: { finish_reason?: string }[]
}

export function workbenchLimit(event: Event | null) {
  const failure = event?.error ?? event?.response?.error ?? (event?.type === 'error' ? event : undefined)
  const reason = event?.response?.incomplete_details?.reason
  const exceeded = ['context_length_exceeded', 'context_window_exceeded', 'prompt_too_long', 'input_too_long']
  if ([failure?.code, failure?.type, reason].some(id => typeof id === 'string' && exceeded.includes(id)) ||
      (typeof failure?.message === 'string' &&
        /maximum context length|context (?:length|window) (?:has been |is )?exceeded|prompt is too long|超出.{0,10}上下文|上下文.{0,8}超限/i.test(failure.message)))
    return new WorkbenchLimitError('context')
  if (reason === 'max_output_tokens' || event?.choices?.[0]?.finish_reason === 'length')
    return new WorkbenchLimitError('output')
}

export async function rejectedWorkbenchRequest(response: Response) {
  if (![400, 422].includes(response.status) || !response.body) {
    await response.body?.cancel()
    if (response.status === 413) return new WorkbenchLimitError('request')
    return
  }
  // Read only a small, complete JSON error, even for chunked responses.
  const reader = response.body.getReader()
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), 1500)
  try {
    const bytes = Buffer.alloc(32 * 1024)
    let offset = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) {
        const body = JSON.parse(bytes.toString('utf8', 0, offset))
        return workbenchLimit(body) ?? workbenchLimit({ error: body })
      }
      if (offset + chunk.value.byteLength > bytes.length) return
      bytes.set(chunk.value, offset)
      offset += chunk.value.byteLength
    }
  } catch {
    // Preserve the generic failure for a missing or malformed error body.
  } finally {
    clearTimeout(timer)
    await reader.cancel().catch(() => {})
  }
}
