import type { DiscoveryCandidate } from './discovery-contract.ts'
import type { CatalogEntry, Skill, Origin } from '../contract.ts'
import type { PluginSource } from './plugin-contract.ts'
import type { ImportInventory } from './import-contract.ts'

export type ImportInput = {
  kind: 'github' | 'local' | 'run' | 'zip' | 'index'
  scope?: 'private' | 'project'
  source: string
  ref?: string
  subdir?: string
  subdirs?: string[]
  originalPaths?: string[]
  expectedCommit?: string
  batch?: boolean
  zipSource?: string
  name?: string
  sha256?: string
}

export type Availability = { status: 'ready' | 'blocked' | 'unverified'; reasons: string[] }

export type RegistryInspection = {
  incomplete?: true
  problem?: string
  sourceFiles?: string[]
  source: string
  commit?: string
  ref?: string
  plugins: PluginSource[]
  components: {
    subdir: string
    name: string
    description: string
    pluginId?: string
    problem?: string
    inventory?: ImportInventory
    availability?: Availability
  }[]
}

export type RegistryEntry = CatalogEntry & {
  discovery?: DiscoveryCandidate
  sourceId: string
  projectId?: string
  upstream?: Origin
  key: string
  state: 'draft' | 'published' | 'withdrawn'
  scope: 'private' | 'project'
  kind: ImportInput['kind']
  createdAt: number
  source: string
  subdir?: string
  ref?: string
  commit?: string
  sha256?: string
  upstreamSource?: string
  inventory?: ImportInventory
  hasOriginals?: boolean
  availability?: Availability
}

export type ComponentUse = 'trial' | 'self' | 'project' | 'public'
// A discovery summary, never a license to print in a public release.
export function isLicenseConflict(license?: string) {
  return license?.trim().toLowerCase() === 'conflict'
}

export type LicenseReview = {
  uses: ComponentUse[]
  adaptationUses?: ComponentUse[]
  basis: string
  conditions?: string
  at: number
}
export interface ComponentLicense {
  target: string
  sha256: string
  origin: Origin
  declarations: Record<string, string>
  notices: Record<string, string>
  attachedTerms?: string[]
  review?: LicenseReview
  allowedUses: ComponentUse[]
  restrictedUses: ComponentUse[]
  files?: import('./component-contract.ts').ReusedSource['files']
  adapted?: boolean
  adaptationRestricted?: boolean
  additionalSources?: ComponentLicense[]
  componentUses?: ComponentUse[]
  canReview: boolean
}

export type RegistryDetail = { entry: RegistryEntry; skill: Skill; allowedUses?: ComponentUse[] }
export type RegistryList = { projectId?: string; projectUse?: 'self' | 'project'; entries: RegistryEntry[]; created?: string[] }

export type ReleaseSelection = { key: string; source: string; author: string; license: string }
export type ReleaseInput = { confirmedPublic: boolean; selected: ReleaseSelection[] }
export type ComponentDeclaration = Pick<Skill, 'entry' | 'requires' | 'runtime' | 'dependencies'> & {
  kind: NonNullable<Skill['kind']>
}
export type ReleasedSkill = Omit<ReleaseSelection, 'key'> & {
  name: string
  description: string
  plugin?: PluginSource
  component?: ComponentDeclaration
  version: string
  file: string
  sha256: string
}
export type ReleaseIndex = { format: 'harnessgrad-skill-index-v1'; entries: ReleasedSkill[] }
