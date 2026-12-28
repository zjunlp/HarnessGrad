import type { Inputs } from '../contract.ts'

// Plan Section 2 & 5.2:
// - Ordinary development commissions allow on-demand peer consultation (`request_review`)
//   without automatically promising a delivery-version independent review.
// - Explicit `deliveryReview: true` is the SOLE mechanism for commissioning a
//   delivery-version independent review (including on a fixed reused bundle).
//   Fixed component contrasts (`variant`) do not run a separate review.
export function needsDeliveryReview(
  input: Pick<Inputs, 'deliveryReview' | 'variant'>,
): boolean {
  if (input.variant) return false
  return input.deliveryReview === true
}

export function recommendationAuthor(input: Pick<Inputs, 'reuseSkill' | 'variant' | 'deliveryReview'>) {
  if (!input.reuseSkill && !input.variant) return 'planner'
  if (needsDeliveryReview(input)) return 'reviewer'
}

// A new fixed run commissions neither the previous lead nor its reviewer.
export function inheritedRecommendation(previous?: Inputs['recommendationRequest'], fixed?: boolean) {
  return fixed && previous === 'required' ? undefined : previous
}
