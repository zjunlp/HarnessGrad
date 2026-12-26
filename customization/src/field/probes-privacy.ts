import type { Check, Run } from '../../contract.ts'
import type { IndependentDraft } from '../task-draft.ts'
import { privateContent, securitySecret } from '../planner-data.ts'
import { researchSecret } from '../research-privacy.ts'
import { CheckIssue } from '../trials.ts'

type Input = Check | NonNullable<IndependentDraft['input']>

// Enforce actor & script-sandbox security hygiene (Plan Section 2.4 & 4.2):
// - Never allow credentials, host secrets, or research secrets into actor/script inputs.
// - Never censor authorized business tasks or probes by word-overlap matching.
//   Hidden reference answers and scoring scripts are kept out of the actor structurally
//   via `publicFiles()` and task construction.
export function checkProbeInput(
  _run: Run,
  input: Input,
  _options?: { allowPublicReference?: boolean; role?: 'reviewer' | 'author' },
) {
  if (privateContent(input) || securitySecret(input) || researchSecret(input)) {
    throw new CheckIssue('请移除凭据或受保护的敏感内容后再提交探测输入。')
  }
}
