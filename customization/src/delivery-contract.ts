import type { Comparison, Harness, Verdict } from '../contract.ts'

export interface DeliveryAttempt {
  report?: DeliveryReport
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

export type DeliveryFormat = 'lightweight' | 'environment' | 'standalone'
export type DeliveryCheck = { status: Verdict['status'] | 'not-applicable'; detail: string }
export type DeliveryEntry = {
  component: string
  kind: 'python' | 'node' | 'mcp'
  entry: string
  probeSha256?: string
  tool: DeliveryCheck
  permissions: DeliveryCheck
}
export interface DeliveryReport {
  format: DeliveryFormat
  archiveSha256?: string
  target: {
    harness: Harness
    version: string
    platform: string
    arch: string
    harnessSha256?: string
    nodeSha256?: string
    dependencySha256?: string
  }
  formats: { format: DeliveryFormat; available: boolean; reason: string }[]
  build: DeliveryCheck
  install: DeliveryCheck
  terminal: DeliveryCheck
  permissions: DeliveryCheck
  tools: DeliveryCheck
  task: DeliveryCheck
  remove: DeliveryCheck
  entries: DeliveryEntry[]
}
