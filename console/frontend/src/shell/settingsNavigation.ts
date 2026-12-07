import { createContext } from 'react'
import type { DomainModelSide } from './ModelProfileFields'

export type ModelSettingsDestination = { side?: DomainModelSide }

export type SettingsView = {
  section: 'general' | 'models'
  modelPurpose: 'customization' | 'assistant'
  modelTarget?: DomainModelSide
}

export const OpenDomainModelSettings = createContext<
  ((origin: HTMLElement, destination: ModelSettingsDestination) => void) | null
>(null)
