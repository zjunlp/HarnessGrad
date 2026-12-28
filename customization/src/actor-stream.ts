import { pipeline } from 'node:stream/promises'
import type { ServerResponse } from 'node:http'
import type { ActorInput } from './actor.ts'
import type { AnswerUsage, Harness } from '../contract.ts'
import { actorWire, type ActorWire } from './harness.ts'

type Tokens = Pick<AnswerUsage, 'input' | 'output'>

type InspectEvent = (event: Record<string, unknown>) => void

function reportedTokens(frame: string, wire: ActorWire, inspect?: InspectEvent): Tokens | undefined {
  const data = frame.split(/\r\n?|\n/).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5)).join('\n')
  if (!data.includes('"usage"') && !(inspect && /"error"|"incomplete_details"|"finish_reason"/.test(data))) return
  try {
    const event = JSON.parse(data)
    inspect?.(event)
    const responses = wire === 'openai-responses'
    if (responses && !['response.completed', 'response.incomplete', 'response.failed'].includes(event?.type)) return
    const usage = responses ? event.response?.usage : event?.usage
    const input = responses ? usage?.input_tokens : usage?.prompt_tokens
    const output = responses ? usage?.output_tokens : usage?.completion_tokens
    if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0)
      return { input, output }
  } catch {
    // The CLI owns protocol validation. Never log a malformed response.
  }
}

// Decode one SSE event at a time alongside the unchanged byte stream. Only
// provider counters survive dispatch. A repeated cumulative report replaces
// the previous one for that request, even with overlapping requests.
export function usageMeter(harness: Harness, selection?: ActorWire) {
  const wire = actorWire(harness, selection)
  const requests: (Tokens | undefined)[] = []
  return {
    get requests() { return requests.length },
    begin(inspect?: InspectEvent) {
      const index = requests.push(undefined) - 1
      const decoder = new TextDecoder()
      let pending = ''
      return (chunk: Uint8Array) => {
        const frames = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n\r?\n|\r\r/)
        pending = frames.pop()!
        for (const frame of frames) {
          const reported = reportedTokens(frame, wire, inspect)
          if (reported) requests[index] = reported
        }
      }
    },
    summary(): AnswerUsage | undefined {
      let input = 0, output = 0, reportedRequests = 0
      for (const entry of requests) {
        if (!entry) continue
        reportedRequests++
        input += entry.input
        output += entry.output
      }
      if (reportedRequests && Number.isSafeInteger(input) && Number.isSafeInteger(output))
        return { input, output, reportedRequests, requests: requests.length }
    },
  }
}

export function requestProgress(
  signal: AbortSignal, notify: ActorInput['onActivity'], meter?: ReturnType<typeof usageMeter>, inspect?: InspectEvent,
) {
  let count = 0
  return () => {
    const index = ++count
    const observe = meter?.begin(inspect)
    const start = Date.now()
    const operationId = crypto.randomUUID()
    const log = (text: string, state: 'started' | 'receiving' | 'completed' | 'failed') => {
      if (!signal.aborted)
        notify('答题模型请求 ' + index + '，' + text, {
          request: index,
          operationId,
          state,
          durationMs: Math.max(0, Date.now() - start),
        })
    }
    log('等待响应', 'started')
    return {
      async stream(body: NonNullable<Response['body']>, res: ServerResponse) {
        let first = true
        await pipeline(
          body,
          async function* (source) {
            for await (const chunk of source) {
              if (first && chunk.length) {
                log('已开始接收数据', 'receiving')
                first = false
              }
              observe?.(chunk)
              yield chunk
            }
          },
          res,
          { signal },
        )
      },
      end(failed = false) {
        log('请求结束，耗时 ' + (Date.now() - start) / 1000 + ' 秒', failed ? 'failed' : 'completed')
      },
    }
  }
}
