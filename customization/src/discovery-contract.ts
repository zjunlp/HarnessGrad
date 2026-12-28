import type { RegistryInspection } from './registry-contract.ts'
import type { RequestIssue } from './research-diagnostics.ts'

export const providers = [
  'skills-sh',
  'skillsmp',
  'clawhub',
  'skillnet',
  'mcp',
  'opensauce',
  'marketplace',
  'github',
] as const
export type Provider = (typeof providers)[number]
export type Marketplace = { repo: string; format: 'codex' | 'claude'; ref?: string }
export type DiscoverySettings = {
  // Computed by the service. Cannot be enabled by a request.
  manualSkillNet?: boolean
  enabled: Provider[]
  marketplaces: Marketplace[]
}
export type DiscoverySource =
  | { kind: 'github'; repo: string; ref?: string; subdir?: string; skillName?: string }
  | { kind: 'clawhub'; owner: string; slug: string; version?: string }
  | { kind: 'opensauce'; id: string; version: string; sha256?: string }
  | { kind: 'metadata' }

export type Listing = {
  provider: Provider
  id: string
  url: string
  license?: string
  authentication?: string
  installation?: string
  permissions?: string[]
}
export interface DiscoveryHit {
  name: string
  description: string
  author?: string
  listing: Listing
  source: DiscoverySource
  signals?: Record<string, string | number | boolean | string[]>
  unavailable?: string
}
export interface DiscoveryCandidate extends DiscoveryHit {
  id: string
  listings: Listing[]
}
export type DiscoveryReader = (url: URL) => Promise<unknown>
export type BinaryReader = (url: URL) => Promise<Buffer>
export type DiscoverySearch = {
  candidates: DiscoveryCandidate[]
  providers: ({ provider: Provider; count: number; error?: string } & Partial<RequestIssue>)[]
}
export type DiscoveryInspection = RegistryInspection & {
  candidate: DiscoveryCandidate
  inspectionId: string
}

export type SearchCounts = { searches: number; withResults: number; failures: number }
export type SearchHistory = Partial<Record<Provider, SearchCounts>>
