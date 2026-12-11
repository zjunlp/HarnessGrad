import type { Language } from './preferences'

export type SearchField = 'url' | 'workspace' | 'engine' | 'api_key'

export interface SearchProviderOption {
  id: string
  label: string
  label_zh?: string
  fields: SearchField[]
  required_fields?: SearchField[]
  field_labels?: Partial<Record<SearchField, string | { en: string; zh: string }>>
  key_scope_fields?: Array<Exclude<SearchField, 'api_key'>>
  placeholders?: Partial<Record<SearchField, string>>
  engines?: { id: string; label: string }[]
  default_engine?: string
  docs?: string
}

export interface SearchSettingsProfile {
  provider: string
  source: 'server' | 'console'
  configured: boolean
  api_key_set: boolean
  url?: string
  workspace?: string
  engine?: string
  providers: SearchProviderOption[]
}

export function activeSearchProvider(profile?: SearchSettingsProfile) {
  return profile?.providers.find(provider => provider.id === profile.provider)
}

export function searchProviderLabel(provider: SearchProviderOption, language: Language) {
  return language === 'zh' ? provider.label_zh ?? provider.label : provider.label
}

export function searchServiceName(profile: SearchSettingsProfile | undefined, language: Language) {
  const provider = activeSearchProvider(profile)
  if (!provider) return
  const engine = provider.engines?.find(item => item.id === profile?.engine)
  const label = searchProviderLabel(provider, language)
  return engine ? `${label} (${engine.label})` : label
}
