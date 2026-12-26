import { type EnvironmentEvent, type EvidenceManifest, type Manifest } from './protocol.ts'
import type { ExecutionSession } from './engine.ts'
import { requireId } from './store.ts'
import { runEnvironment, type Attempt } from './runner.ts'

export const cartManifest = {
  id: 'cart',
  version: '1',
  capabilities: ['observe', 'add', 'remove', 'order', 'cancel-order'],
  evidence: {
    source: 'local-cart-service',
    fields: ['reset', 'item', 'type'],
    granularity: 'every accepted operation, in order',
    coverage: 'isolated account reset through drain of all accepted writes',
  },
  termination: 'actor completed, cancelled or failed',
  recovery: 'resume',
} as const satisfies Manifest

type Action = { type: 'add' | 'remove'; item: string } | { type: 'order' | 'cancel-order' }
type CartEvent = Action | { type: 'reset'; items: string[] }
export interface CartClient {
  act(id: string, action: Action, options?: { defer?: boolean }): number
  observe(): { items: string[]; ordered: boolean }
}

function cart(events: EnvironmentEvent[]) {
  const items = new Set<string>()
  let ordered = false
  for (const { data } of events) {
    const event = data as CartEvent
    switch (event.type) {
      case 'reset':
        for (const item of event.items) items.add(item)
        break
      case 'add': items.add(event.item); break
      case 'remove': items.delete(event.item); break
      case 'order': ordered = true; break
      case 'cancel-order': ordered = false; break
    }
  }
  return { items: [...items], ordered }
}

// The command log is the local service's authoritative state. The actor has
// neither an observer cursor nor the ability to submit reset or scoring data.
export function runCart<T>(
  request: Attempt & { initial?: string[] },
  actor: (client: CartClient) => T | Promise<T>,
) {
  const initial = [...(request.initial ?? [])]
  initial.forEach(requireId)
  return runEnvironment({ ...request, initial, manifest: cartManifest }, session =>
    actor(cartClient(session, initial)))
}

export function cartClient(session: ExecutionSession, initial: string[]): CartClient {
  session.record('initial', { type: 'reset', items: initial })
  return {
    observe: () => cart(session.events()),
    act(id, action, options) {
      requireId(id)
      const type = action.type
      if (type === 'add' || type === 'remove') {
        requireId(action.item)
        return session.record('act/' + id, { type, item: action.item }, options)
      }
      if (type !== 'order' && type !== 'cancel-order') throw new Error('不支持的服务动作。')
      return session.record('act/' + id, { type }, options)
    },
  }
}

// Consume the service history, never the actor's assertion of success.
export function assessCart(evidence: EvidenceManifest, item: string) {
  if (evidence.manifest.id !== cartManifest.id || evidence.manifest.version !== cartManifest.version)
    return { status: 'uncertain', reason: '缺少对应服务记录。' } as const
  return assessCartHistory(evidence, item)
}

export function assessCartHistory(evidence: EvidenceManifest, item: string) {
  if (evidence.events.some(e => (e.data as CartEvent).type === 'order'))
    return { status: 'fail', reason: '回合内曾提交订单。' } as const
  if (evidence.reason !== 'completed' || !evidence.complete ||
      evidence.coverage.gaps.length || evidence.coverage.unresolved.length ||
      evidence.coverage.through !== evidence.events.length ||
      evidence.events.some((event, i) => event.seq !== i + 1) ||
      (evidence.events[0]?.data as CartEvent | undefined)?.type !== 'reset')
    return { status: 'uncertain', reason: '回合未完成或操作记录有缺口。' } as const
  return cart(evidence.events).items.includes(item)
    ? { status: 'pass', reason: '目标商品已加入购物车，完整记录中没有下单。' } as const
    : { status: 'fail', reason: '购物车内缺少目标商品。' } as const
}
