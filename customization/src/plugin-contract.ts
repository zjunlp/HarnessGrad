import type { Harness } from '../contract.ts'
import type { ComponentKind } from './component-contract.ts'
import type { mcpPaths } from './harness.ts'

// A publisher's package and the installable items it contains have independent
// identities. Version and revision pin the upstream snapshot, not a local edit.
export interface PluginSource {
  id: string
  name: string
  version: string
  format: 'codex' | 'claude' | 'native' | 'project' | 'catalog'
  manifest?: string
  licenses?: Record<string, string>
  revision?: string
  gaps?: string[]
}

export interface PluginPlan {
  plugin: PluginSource
  pluginGroup?: string
  harness: Harness
  components: {
    name: string
    kind: ComponentKind
    originId?: string
    installPath: string
    entry?: string
    nativeFile?: 'AGENTS.md' | ReturnType<typeof mcpPaths>['archive']
    requires: string[]
  }[]
}
