import { addAbortListener } from 'node:events'
import { researchSecret } from './research-privacy.ts'

type Search<T> = (terms: string, offset: number, signal: AbortSignal) => Promise<T>
type Pending<T> = { controller: AbortController; response: Promise<T>; readers: number }

// One instance per search provider and session. The caller validates every
// query and filters the page against the current private inputs on every read.
export function searchPages<T>(load: Search<T>) {
  const saved = new Map<string, T>()
  const pending = new Map<string, Pending<T>>()

  return async (terms: string, offset: number, refresh: boolean, signal: AbortSignal) => {
    signal.throwIfAborted()
    const key = JSON.stringify([terms, offset])
    if (!refresh && saved.has(key)) return saved.get(key)!

    let request = pending.get(key)
    if (refresh || !request || request.controller.signal.aborted) {
      const controller = new AbortController()
      // A late response must never replace a newer refresh. Failed refreshes
      // leave the previous successful page available.
      const current = () => pending.get(key)?.controller === controller
      const response = load(terms, offset, controller.signal)
        .then((page) => {
          if (current() && !controller.signal.aborted) {
            if (researchSecret(page)) saved.delete(key)
            else saved.set(key, page)
          }
          return page
        })
        .finally(() => {
          if (current()) pending.delete(key)
        })
      request = { controller, response, readers: 0 }
      pending.set(key, request)
    }

    // A background job can be cancelled independently of another job or a
    // foreground lookup awaiting the same page. Stop the last reader's I/O.
    request.readers++
    const cancelled = Promise.withResolvers<never>()
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason))
    try {
      return await Promise.race([request.response, cancelled.promise])
    } finally {
      listener[Symbol.dispose]()
      request.readers--
      if (!request.readers && signal.aborted) {
        request.controller.abort()
        await request.response.catch(() => {})
      }
    }
  }
}
