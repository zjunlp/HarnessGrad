import { MaterialRevoked, PlannerAccessChanged } from './planner-tools.ts'
import { fieldSession } from './field/session.ts'
import { withActivity, type Progress } from './activity.ts'
import type { Run, Skill } from '../contract.ts'
import type { discoveryTransport } from './discovery-http.ts'
import type { runSession } from './planner.ts'
import type { RunCatalog } from './run-catalog.ts'
import type { Request } from './trials.ts'
import type { Runner } from './acceptance-contract.ts'
export type { Runner } from './acceptance-contract.ts'
import { needsDeliveryReview } from './review-policy.ts'

export type Context = {
  records?: import('./records.ts').Records
  catalog?: RunCatalog
  transport?: typeof discoveryTransport
  run: Run
  session: typeof runSession
  rawSession?: typeof runSession
  request: Request
  environmentRoot?: string
  log: Progress
  baseline?: Skill[]
  readOriginal?: (catalogId: string) => Skill | undefined
  deadline?: number
}

// Single-pass delivery-version independent review (Plan §5.2).
// Triggered only when explicitly commissioned (`deliveryReview: true`).
// Uses a fresh independent context bound to the locked delivery target; development consultations
// never satisfy or deduct this review, and its findings report directly without triggering rework.
export async function verifyAcceptance(ctx: Context, runner: Runner) {
  if (!needsDeliveryReview(ctx.run)) throw new Error('当前委托未要求交付版独立复核。')
  await withActivity({ work: 'acceptance', candidate: ctx.run.selectedAttempt ?? 0 }, async () => {
    for (;;) {
      ctx.request.signal.throwIfAborted()
      try {
        return await fieldSession(ctx, runner)
      } catch (error) {
        if (error instanceof MaterialRevoked || !(error instanceof PlannerAccessChanged)) throw error
        ctx.log('授权范围已变化，验收 Agent 将从已保存的核查进度继续。')
      }
    }
  })
}
