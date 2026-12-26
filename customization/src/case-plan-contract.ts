export interface RepeatReading {
  comparison: number
  repeat: number
  status: 'pass' | 'fail' | 'uncertain' | 'invalid'
  passedFor?: string[]
  failedFor: string[]
  unresolvedFor: string[]
  measuredFor: string[]
}

// One finite group of distinct, real harness inputs. Evidence is a description
// of the discriminating observation, never a reference answer.
export interface CasePlanItem {
  id: string
  // The first plan is version 1. Legacy plans predate this field.
  planVersion?: number
  // Read-only fields of historical receipts. New obligations live apart from work groups.
  committed?: boolean
  commitmentQuote?: string
  capability: string
  purpose: string
  evidence: string
  category?: 'routine' | 'targeted' | 'exploratory' | 'trigger'
  method: 'paired' | 'selected'
  count: number
  // Required measurements per planned sample. An observation does not create
  // another obligation or replace one in a different group.
  conditionIds?: string[]
  observeIds?: string[]
  // True only when the interaction itself has to occur in one input.
  together?: boolean
  // One-based user-supplied inputs bound to the first samples of this group.
  reservedInputs?: number[]
  // Why the agent added this group after freezing the initial plan.
  reason?: string
  // Extra fresh invocations of the same input, per distinct case.
  repeats?: number
  // Frozen from stability conditions. Omitted for existing plans, where the
  // repeat obligation applies to all required conditions in the sample.
  repeatConditionIds?: string[]
}

export interface PlannedConditionProgress {
  id: string
  required: boolean
  // Credited sample slots, not answer count. A declared interaction can be
  // outstanding even when individual checks have passing receipts.
  measured: number
  comparisons: number[]
  // One-based first-answer measurements. Grader sensitivity and the final
  // opinion are independent of the outcome on a particular input.
  passed: number[]
  failed: number[]
  unresolved: number[]
  plannedRepeats: number
  measuredRepeats: number
}

export interface CasePlanProgress {
  // Distinct from planned work below. Entries refer to the one-based user
  // instruction number or to a registered behavioral claim.
  obligations?: {
    missingReserved: number[]
    results: {
      claim?: string
      obligation?: number
      witnesses: { comparison: number; repeats: number[] }[]
      remaining: number
      missingRepeats: number
    }[]
  }
  planned: number
  measured: number
  remaining: number
  plannedCalls: number
  projectedCandidate?: boolean
  plannedRepeats: number
  measuredRepeats: number
  observedInputs?: number
  observedRepeats?: number
  passedRepeats?: number
  failedRepeats?: number
  uncertainRepeats?: number
  invalidRepeats?: number
  readings?: RepeatReading[]
  // No private item information in a live Console report.
  items?: {
    id: string
    measured: number
    remaining: number
    measuredRepeats: number
    comparisons: number[]
    missingConditionIds?: string[]
    conditions?: PlannedConditionProgress[]
  }[]
}

// A versioned reading of the user's own testing instruction.
export interface MeasurementObligation {
  requirementId: string
  requirementVersion: string
  quote?: string
  first?: number
  last?: number
  count: number
  repeats: number
  conditionIds?: string[]
  // Frozen strata for a user quota. A total may intentionally include
  // observations that also count towards a more specific quota.
  planIds?: string[]
  shareInputs?: true
}

export interface CasePlan {
  obligations?: {
    tests: MeasurementObligation[]
    reservedInputs: number[]
  }
  version?: number
  revisions?: {
    version: number
    before: CasePlanItem
    replacementId?: string
    reason: string
    impact: string
  }[]
  rationale: string
  items: CasePlanItem[]
  stopReason?: string
  progress?: CasePlanProgress
}
