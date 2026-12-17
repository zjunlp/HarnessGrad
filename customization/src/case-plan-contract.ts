// One finite group of distinct, real harness inputs. Evidence is a description
// of the discriminating observation, never a reference answer.
export interface CasePlanItem {
  id: string
  capability: string
  purpose: string
  evidence: string
  category: 'routine' | 'targeted' | 'exploratory' | 'trigger'
  method: 'paired' | 'selected'
  count: number
  conditionIds?: string[]
  // One-based user-supplied inputs bound to the first samples of this group.
  reservedInputs?: number[]
  // Why the agent added this group after freezing the initial plan.
  reason?: string
  // Extra fresh invocations of the same input, per distinct case.
  repeats?: number
}

export interface CasePlanProgress {
  planned: number
  measured: number
  remaining: number
  plannedCalls: number
  projectedCandidate?: boolean
  plannedRepeats: number
  measuredRepeats: number
  // No private item information in a live Console report.
  items?: {
    id: string
    measured: number
    remaining: number
    measuredRepeats: number
    comparisons: number[]
  }[]
}

export interface CasePlan {
  rationale: string
  items: CasePlanItem[]
  stopReason?: string
  progress?: CasePlanProgress
}
