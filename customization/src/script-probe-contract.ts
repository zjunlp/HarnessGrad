export type ScriptRequest = {
  component: string
  path: string
  argv?: string[]
  stdin?: string
  inputs?: Record<string, string>
  outputs?: string[]
  timeout?: number
}

export type ScriptTiming = {
  durationMs: number
  requestedMs: number | null
  operatorMs: number | null
  limitMs: number | null
  sandboxReady: boolean
  timedOut: boolean
}

export type ScriptObservation = {
  ok: boolean
  command?: {
    program: 'python3' | 'node'
    launcher?: string
    cwd: '/work'
    entry: string
    argv: string[]
  }
  detailsWithheld?: boolean
  unavailable?: { stdout?: string; stderr?: string }
  error?: string
  stdout?: string
  stderr?: string
  exitCode?: number | null
  launcherExitCode?: number | null
  signal?: string
  timing?: ScriptTiming
  truncated?: boolean
  artifacts?: Record<string, string>
  extraArtifactCount?: number
  componentSha256?: string
}

export type ScriptBatch = {
  index: number; at: number; version: string; component: string; path: string; code?: string
  publicInput?: { cite: string; binding: string }
  side: 'candidate' | 'original'
  replay?: number
  variants: { name: string; request: ScriptRequest }[]
  results: (ScriptObservation & { dependencySha256?: string })[]
  receipt: string
}
