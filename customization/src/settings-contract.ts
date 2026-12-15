import type { SearchStatus } from '../contract.ts'

export type Protocol = 'openai-completions' | 'openai-responses'
export type ModelFields = { model: string; baseUrl: string }
export type SearchFields = { provider: string; engine: string; url: string; workspace: string }
type Saved = { overridden: boolean }
type Credential = { hasKey: boolean }
export interface CustomizationSettings {
  revision: string
  planner: ModelFields & Credential & Saved & { wireApi: Protocol | '' }
  actor: ModelFields & Credential & Saved
  search: SearchFields & Credential & Saved & { status: SearchStatus }
  network: Saved & { enabled: boolean; proxy: string }
  services: { id: string; label: string; engines: { id: string; label: string }[] }[]
}
export type SettingsTarget = 'planner' | 'codex' | 'pi' | 'search'
// Omit a section to keep it, null resets it to service defaults. Keys are write-only.
export interface SettingsPatch {
  revision: string
  planner?: (ModelFields & { wireApi: Protocol; apiKey?: string }) | null
  actor?: (ModelFields & { apiKey?: string }) | null
  search?: (Partial<SearchFields> & { provider: string; apiKey?: string }) | null
  network?: { enabled: boolean; proxy: string } | null
}
