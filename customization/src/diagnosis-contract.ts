// Candidate 0 is the starting version. Public example, review and finding
// numbers start at 1. They never index the evaluator's private case list.
export interface TrialDiagnosis {
  execution?: string
  example: number
  result: 'pass' | 'fail' | 'gain' | 'regression' | 'uncertain' | 'ungraded'
  observations: string[]
}

export interface ImprovementHypothesis {
  candidate: number
  examples: number[]
  cause: string
  prediction: string
}

export interface ProbeContrast {
  expected: string
  alternative: string
}

export interface DiagnosticProbe {
  example: number
  candidate: number
  purpose: string
  contrast?: ProbeContrast
  review?: number | string
  finding?: number
}

// Descriptions are safe for the public execution receipt. Private review
// exposes only known codes, never arbitrary text from a stored trace.
export const traceGaps = {
  unparsed_event: '无法解析或关联部分底座事件。',
  request_unobserved: '未观察到底座请求。',
  incomplete_turn: '未确认完整的答题过程。',
  missing_end: '部分工具只有开始事件，未收到结束事件。',
  truncated_input: '工具请求已截断，无法确认调用内容。',
  truncated_result: '工具返回已截断。',
  ambiguous_call: '多个未完成的请求共用了同一个调用编号，无法核对返回归属。',
  unmatched_result: '工具返回未能关联到已记录的请求。',
  unmatched_exit: '退出事件未能唯一关联到命令。',
  missing_exit: '未收到命令退出状态。',
  withheld: '执行记录包含敏感信息，已隔离。',
} as const

export type TraceGap = keyof typeof traceGaps

// IDs are local to one execution receipt. Native IDs and raw arguments are
// transient. Only authorized public trials can retain diagnostic excerpts.
export interface TrialCall {
  id: number
  kind: 'shell' | 'python' | 'node' | 'mcp' | 'read' | 'write' | 'edit' | 'skill' | 'patch'
  status: 'succeeded' | 'failed' | 'unknown'
  startedAt?: number
  endedAt?: number
  gaps?: TraceGap[]
  command?: string
  cwd?: '/work' | 'other' | 'unknown'
  exitCode?: number | null
  component?: string
  entry?: string
  issue?: string
  line?: number
  // Bounded, security-sanitized excerpt of stderr/output on failed calls.
  outputExcerpt?: string
}

export interface ExecutionTrace {
  usage?: import('../contract.ts').AnswerUsage
  // Requests observed even when no response included a complete usage report.
  requests?: number
  source: import('./harness.ts').Harness
  capture: 'complete' | 'partial' | 'unavailable'
  gaps: string[]
  reads: { component: string; status: 'confirmed' | 'notObserved' | 'unobservable' }[]
  calls: TrialCall[]
  // Bounded, security-sanitized excerpt of child process stderr when non-empty.
  stderrExcerpt?: string
  interruption?: 'cancelled' | 'timeout'
}
