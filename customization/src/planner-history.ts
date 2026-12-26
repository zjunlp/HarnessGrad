type Message = Record<string, unknown>
type Call = { name: string; args: string }
type Original = Call & { id: string; position: number }

// Rebuild the index for each outbound payload. Pi keeps its complete history,
// and a request with a shortened history always includes its own full copy.
// Do not change the order, call IDs, reasoning or hosted-search messages.
export function compactToolResults(items: Message[]) {
  const calls = new Map<string, Call>()
  const first = new Map<string, Original>()
  let position = 0
  function remember(id: unknown, name: unknown, args: unknown) {
    if (typeof id === 'string' && id && typeof name === 'string' && name && typeof args === 'string')
      calls.set(id, { name, args })
  }
  return items.map((item) => {
    if (item.role === 'assistant' && Array.isArray(item.tool_calls))
      for (const call of item.tool_calls) remember(call?.id, call?.function?.name, call?.function?.arguments)
    if (item.type === 'function_call') remember(item.call_id, item.name, item.arguments)
    const chat = item.role === 'tool'
    if (!chat && item.type !== 'function_call_output') return item
    position++
    const id = chat ? item.tool_call_id : item.call_id
    const field = chat ? 'content' : 'output'
    const output = item[field]
    if (typeof id !== 'string' || typeof output !== 'string') return item
    const call = calls.get(id)
    if (!call) return item
    const original = first.get(output)
    if (!original) {
      first.set(output, { ...call, id, position })
      return item
    }
    if (original.name !== call.name || original.args !== call.args || original.id === id) return item
    const reference = JSON.stringify({
      sameOutputAs: original.id,
      note: `本次 ${call.name} 返回与此上下文中第 ${original.position} 条工具结果逐字相同，请参阅该处全文。`,
    })
    // Account for escaping the JSON reference inside the request string.
    return Buffer.byteLength(JSON.stringify(reference)) < Buffer.byteLength(output)
      ? { ...item, [field]: reference }
      : item
  })
}
