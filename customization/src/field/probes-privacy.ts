import type { Check } from '../../contract.ts'
import type { IndependentDraft } from '../task-draft.ts'
import { researchSecret } from '../research-privacy.ts'
import { CheckIssue } from '../trials.ts'

type Input = Check | NonNullable<IndependentDraft['input']>

// Task construction and publicFiles() keep reference answers and graders
// separate from actor inputs. Screen the submitted inputs for secrets.
export function checkProbeInput(input: Input) {
  if (researchSecret(input)) {
    throw new CheckIssue('请移除凭据或受保护的敏感内容后再提交探测输入。')
  }
}
