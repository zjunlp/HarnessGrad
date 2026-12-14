import type { Harness, Origin } from '../contract.ts'

// A component always installs as one named Skill. Tools have a public
// Python entry point, with other files private to that component.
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
  kind?: 'skill' | 'tool'
  entry?: string
  requires?: ComponentRequirement[]
  runtime?: ComponentRuntime
  derivedFrom?: Origin
  history?: ComponentRevision[]
}
