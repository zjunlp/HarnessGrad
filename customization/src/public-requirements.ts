import type { Run } from '../contract.ts'
import { publicText } from './knowledge-filter.ts'
import { privateContent } from './planner-data.ts'
import { researchSecret } from './research-privacy.ts'

// A reader may consult the user's current background material without
// learning which sections a private reviewer selected or how they scored it.
export function publicReference({ reference }: Pick<Run, 'reference'>, apiKey?: string) {
  return publicText(reference) && !privateContent(reference, apiKey) && !researchSecret(reference) ? { reference } : {}
}
