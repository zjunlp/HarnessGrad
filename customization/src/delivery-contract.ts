import type { Comparison, Verdict } from '../contract.ts'

export interface DeliveryAttempt {
  startedAt?: number
  endedAt?: number
  archiveSha256?: string
  packageSha256?: string
  environmentSha256?: string
  install?: Verdict['status']
  smoke?: Verdict['status']
  remove?: Verdict['status']
  trials?: Comparison[]
  // One-based public sample and the attempt that actually ran it.
  reused?: { sample: number; from: number }[]
}

export interface Delivery extends DeliveryAttempt {
  trial?: Comparison
  history?: DeliveryAttempt[]
  assessment?: { decision: 'recommend' | 'review'; conclusion: string }
}
