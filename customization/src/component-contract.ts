import type { Harness, Origin } from '../contract.ts'

import type { PluginSource } from './plugin-contract.ts'
import type { ImportDependencies } from './import-contract.ts'

// Each component has a Skill directory for discovery. Some also install
// native project instructions or a local MCP service.
export const componentKinds = ['skill', 'tool', 'instruction', 'reference', 'template', 'mcp'] as const
export type ComponentKind = (typeof componentKinds)[number]

export interface ComponentRequirement {
  name: string
  sha256?: string
  optional?: boolean
}

export interface ComponentRuntime {
  harness?: Harness
  python?: string
  packages?: string[]
}

export interface ComponentRevision {
  name: string
  sha256: string
  summary?: string
}

export interface ComponentFields {
  plugin?: PluginSource
  // Portable, host-assigned digest of the publisher namespace and release.
  // Old snapshots have no group. This is attribution, not executable content.
  pluginGroup?: string
  dependencies?: ImportDependencies
  kind?: ComponentKind
  entry?: string
  requires?: ComponentRequirement[]
  runtime?: ComponentRuntime
  derivedFrom?: Origin
  history?: ComponentRevision[]
}
