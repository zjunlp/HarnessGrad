import type { ServerResponse } from 'node:http'

export type Call = { name: string; namespace?: string; args: object }

// Loopback Responses fixture shared by the planner and native Codex.
export function reply(res: ServerResponse, model: string, step: number, action: Call | string) {
  const id = 'resp_' + step
  const output =
    typeof action === 'string'
      ? {
          type: 'message',
          id: 'msg_' + step,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: action, annotations: [] }],
        }
      : {
          type: 'function_call',
          id: 'fc_' + step,
          call_id: 'call_' + step,
          status: 'completed',
          name: action.name,
          namespace: action.namespace,
          arguments: JSON.stringify(action.args),
        }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function event(type: string, fields: object) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  }
  event('response.created', { response: { id, status: 'in_progress', output: [] } })
  event('response.output_item.added', {
    output_index: 0,
    item: {
      ...output,
      status: 'in_progress',
      ...(typeof action === 'string' ? { content: [] } : { arguments: '' }),
    },
  })
  if (typeof action === 'string')
    event('response.output_text.delta', { output_index: 0, content_index: 0, delta: action })
  else event('response.function_call_arguments.delta', { output_index: 0, delta: output.arguments })
  event('response.output_item.done', { output_index: 0, item: output })
  event('response.completed', {
    response: {
      id,
      model,
      status: 'completed',
      object: 'response',
      output: [output],
      usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
    },
  })
  res.end()
}
