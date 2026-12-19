import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ActivityTrace } from '../contract.ts'

// Each concurrent operation carries its own public references. No prompts,
// tool arguments or private answers travel in this context.
const context = new AsyncLocalStorage<ActivityTrace>()

export function currentActivity() {
  return context.getStore()
}

export function withActivity<T>(fields: ActivityTrace, action: () => T): T {
  return context.run({ ...currentActivity(), ...fields }, action)
}

export type Progress = (text: string, trace?: ActivityTrace) => void

// Join start/end records by ID even if multiple operations finish out of order.
// The result remains on its domain object. Events only point at that object.
export function observe<T>(
  notify: Progress,
  fields: ActivityTrace,
  label: string,
  action: () => Promise<T>,
  rejected?: (value: T) => boolean,
): Promise<T> {
  const parentId = currentActivity()?.operationId
  const span = { tool: fields.tool, ...fields, operationId: fields.operationId ?? randomUUID(), ...(parentId && { parentId }) }
  return withActivity(span, async () => {
    const start = Date.now()
    notify(label, { ...span, state: 'started' })
    let state: ActivityTrace['state'] = 'failed'
    try {
      const result = await action()
      state = rejected?.(result) ? 'rejected' : 'completed'
      return result
    } finally {
      const durationMs = Math.max(0, Date.now() - start)
      const status = state === 'completed' ? '完成' : state === 'rejected' ? '需处理' : '中断'
      notify(label + '（' + status + '）', { ...span, state, durationMs })
    }
  })
}
