import type { Inputs } from '../contract.ts'

// Plan Section 2 & 5.2:
// - Ordinary development commissions allow on-demand peer consultation (`request_review`)
//   without automatically promising a delivery-version independent review.
// - Explicit `deliveryReview: true` is the SOLE mechanism for commissioning a
//   delivery-version independent review (including on a fixed reused bundle).
//   Fixed component contrasts (`variant` / `omitSkill`) do not run a separate review.
export function needsDeliveryReview(
  input: Pick<Inputs, 'deliveryReview' | 'variant' | 'omitSkill'>,
): boolean {
  if (input.variant || input.omitSkill) return false
  return input.deliveryReview === true
}
