// Direct autonomous exchanges between the lead agent and acceptance agent
// during development. Both roles share authorized development materials and
// execution tools, retain independent judgments, and may keep disagreements.
export interface ReviewFinding {
  component: string
  path: string
  risk: string
  evidence?: string
  example?: number
  purpose?: string
  contrast?: import('./diagnosis-contract.ts').ProbeContrast
}

export interface Exchange {
  id: string
  revision: number
  candidate: number
  question: string
  // Optional targeted implementation/trial review focus merged from review_implementation (Plan §7.1).
  focus?: string
  files?: { component: string; path?: string }[]
  examples?: number[]
  grants?: string[]
  responseGrants?: string[]
  // Material in the context of the question or reply can be quoted verbatim.
  materialGroupIds?: string[]
  materialDigest?: string
  exchangeDigest?: string
  requestedAt: number
  reply?: string
  repliedAt?: number
  // Locatable file/trial findings returned by the acceptance agent.
  findings?: ReviewFinding[]
  // Executions referenced by the trial results in this exchange, including reused answers.
  trialExecutions?: string[]
  error?: string
}

export interface Cooperation {
  exchanges: Exchange[]
  continuation?: number
}
