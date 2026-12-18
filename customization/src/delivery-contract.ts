import type { Comparison, Harness, Verdict } from '../contract.ts'
import type { Selection } from './decision-contract.ts'

// A host-only reference to a public development case. No example contents,
// answer, or scoring code are copied into this record or the installation.
export interface DeliveryProbeBinding {
  candidate: number
  example: number
  component: string
  entry: string
  argv: string[]
  sha256: string
}

export interface DeliverySummary {
  decision: Selection
  conclusion: string
  limitations: string[]
  checked: number
  passed: number
}

export interface DeliveryAttempt {
  status?: 'running' | 'ready' | 'unverified' | 'failed' | 'interrupted'
  error?: string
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
  // Preserve the original task result across installation-only retries.
  assessment?: DeliverySummary | { decision: 'recommend' | 'review'; conclusion: string }
  // One-based attempt and public sample. Never inferred from installation,
  // entry checks, a missing answer or an interrupted regrade.
  counterevidence?: { attempt: number; sample: number }[]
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
