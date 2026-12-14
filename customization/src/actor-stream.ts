import { pipeline } from 'node:stream/promises'
import type { ServerResponse } from 'node:http'
import type { ActorInput } from './actor.ts'

// Observe only the request boundary and first byte. No parsing, buffering or
// copying the provider's response into the run history.
export function requestProgress(signal: AbortSignal, notify: ActorInput['onActivity']) {
  let count = 0
  return () => {
    const index = ++count
    const start = Date.now()
    const log = (text: string) => {
      if (!signal.aborted) notify('答题模型请求 ' + index + '，' + text)
    }
    log('等待响应')
    return {
      async stream(body: NonNullable<Response['body']>, res: ServerResponse) {
        let first = true
        await pipeline(
          body,
          async function* (source) {
            for await (const chunk of source) {
              if (first && chunk.length) {
                log('已开始接收数据')
                first = false
              }
              yield chunk
            }
          },
          res,
          { signal },
        )
      },
      end() {
        log('请求结束，耗时 ' + (Date.now() - start) / 1000 + ' 秒')
      },
    }
  }
}
