import type { Harness, SearchStatus } from '../contract.ts'
import type { ActorWire, ActorWires } from './harness.ts'
import type { ThinkingLevel } from './thinking.ts'

export type Protocol = ActorWire
export type ModelFields = { model: string; baseUrl: string; thinkingLevel?: ThinkingLevel }
export type SearchFields = { provider: string; engine: string; url: string; workspace: string }
type Saved = { overridden: boolean }
type Credential = { hasKey: boolean }
type ModelSettings = ModelFields & Credential & Saved & { invalidThinkingLevel?: true }
export interface CustomizationSettings {
  revision: string
  planner: ModelSettings & { wireApi: Protocol | '' }
  actor: ModelSettings & { wireApis?: ActorWires; invalidWireApis?: Harness[] }
  search: SearchFields & Credential & Saved & { status: SearchStatus }
  network: Saved & { enabled: boolean; proxy: string }
  services: { id: string; label: string; engines: { id: string; label: string }[] }[]
}
export type SettingsTarget = 'planner' | Harness | 'search'
// Omit a section to keep it, null resets it to service defaults. Keys are write-only.
export interface SettingsPatch {
  revision: string
  planner?: (ModelFields & { wireApi: Protocol; apiKey?: string }) | null
  actor?: (ModelFields & { wireApis?: ActorWires; apiKey?: string }) | null
  search?: (Partial<SearchFields> & { provider: string; apiKey?: string }) | null
  network?: { enabled: boolean; proxy: string } | null
}
