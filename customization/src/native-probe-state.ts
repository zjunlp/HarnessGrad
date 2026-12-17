import { createHash } from 'node:crypto'
import type { SearchStatus } from '../contract.ts'
import type { Model } from './config.ts'
import { canRequestNative } from './native-search.ts'

type Verdict = NonNullable<SearchStatus['tested']>

// Compare unsaved drafts with the effective settings without retaining keys.
// Calculate the identifier on configuration changes and tests, never on polling.
function route({ model, baseUrl, wireApi, apiKey, thinkingLevel }: Model) {
  return createHash('sha256')
    .update(JSON.stringify([model, baseUrl, wireApi, apiKey, thinkingLevel]))
    .digest('hex')
}

export class NativeProbeState {
  private last?: { id: number; route: string; tested: Verdict }
  private sequence = 0
  private current?: string

  select(planner: Model) {
    this.current = route(planner)
  }

  begin(status: SearchStatus, planner: Model) {
    const id = ++this.sequence
    const key = route(planner)
    return (tested: Verdict): SearchStatus | undefined => {
      // A slow earlier request must not replace a newer completed test.
      if (this.last && id < this.last.id) return
      this.last = { id, route: key, tested }
      return { ...status, tested }
    }
  }

  apply(status: SearchStatus): SearchStatus {
    if (
      this.last &&
      this.last.route === this.current &&
      status.provider === 'native' &&
      canRequestNative(status.state)
    )
      return { ...status, tested: this.last.tested }
    return status
  }
}
