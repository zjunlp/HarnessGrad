import type { Comparison } from '../../contract.ts'
import { conditionTitle, type AcceptanceSpace, type RiskContrast } from '../acceptance-contract.ts'
import { blindControlVerified, riskPreflight } from '../evidence-overlap.ts'
import { fileChangesField, fileControls } from '../file-controls.ts'
import { SubmissionIssue } from '../planner.ts'
import { CheckIssue } from '../trials.ts'
import type { ControlProgress } from './control-progress.ts'
import { controlSchema } from './authoring.ts'
import { currentGrading, diagnosticControls, type GradingContext } from './engine.ts'
import { readControls } from './plan.ts'
import { reviewedRiskBinding, riskBinding } from './risk-binding.ts'
import { bindFileContrasts } from './risk-controls.ts'

const text = { type: 'string', minLength: 1 }
const index = { type: 'integer', minimum: 1 }
export const blindControlsSchema = {
  riskId: { ...text, description: '本次密封保留的必要风险编号。' },
  derivation: { ...text, description: '按原输入说明该错误行为如何导致所提交的差异。不能借用无关的错误。' },
  changes: fileChangesField(),
  criterion: { ...text, description: '使用已登记的判项，内置文件评分可由差异自动确定。' },
  tests: { type: 'array', minItems: 2, items: controlSchema, description: '未用 changes 时提交完整正反交付。' },
  positive: index,
  negative: index,
}

function nonempty(v: unknown): v is string {
  return typeof v === 'string' && !!v.trim()
}

// Return only a private review and its integrity marker. The caller verifies
// the seal and item identity again before atomically committing either part.
export async function blindControls(
  row: Comparison, space: AcceptanceSpace, args: Record<string, unknown>, ctx: GradingContext,
  progress?: ControlProgress,
) {
  const { riskId, derivation, criterion, changes } = args
  const risk = space.risks?.find(r => r.id === riskId && r.purpose === 'required')
  const condition = space.conditions.find(c => c.id === risk?.conditionId && c.kind === 'behavior')
  if (!condition || !risk || row.kind !== 'validation' || row.source === 'history' ||
      row.original || row.candidate || row.originalVerdict || row.candidateVerdict ||
      row.review?.status !== 'accept' || row.usedInReview?.length || row.revisions?.length ||
      row.reassessment || !row.grading || !currentGrading(row, ctx) ||
      (args.version !== undefined && args.version !== row.grading.version) ||
      (row.grading.riskBinding && !reviewedRiskBinding(row)) ||
      (row.seal && !row.seal.risks.includes(risk.id)))
    throw new CheckIssue('请使用尚未揭示答案的原始任务、锁定判项和待补风险编号。')
  const requested = row.review.pendingEvidence?.flatMap(item => item.riskId ? [item.riskId] : [])
  const pending = riskPreflight(row, space, requested)
  if (!pending.missing.includes(risk.id) && !pending.conflicts.includes(risk.id))
    throw new CheckIssue('该风险没有待补的封存检查。')
  const review = structuredClone(row.review)
  const grading = structuredClone(row.grading)
  const title = conditionTitle(condition)
  const origin = review.origins?.find(o => o.requirement === title)
  if (!origin || !review.covers?.includes(title))
    throw new CheckIssue('补充检查不能扩大已核实的条件范围。')
  if (!nonempty(derivation) || (criterion !== undefined && (!nonempty(criterion) ||
      (risk.criterion && criterion !== risk.criterion))))
    throw new CheckIssue('请指定与本风险一致的推导和目标判项。')
  try {
    let { positive, negative, tests } = args
    if (changes !== undefined) {
      if (tests !== undefined || positive !== undefined || negative !== undefined)
        throw new CheckIssue('使用 changes 时请省略 tests 及样例编号。')
      const generated = fileControls(row.check, changes)
      tests = generated.controls
      positive = generated.positive
      negative = generated.negative
    }
    if (!Array.isArray(tests) || typeof positive !== 'number' || !Number.isSafeInteger(positive) ||
        typeof negative !== 'number' || !Number.isSafeInteger(negative) || !tests[positive - 1] ||
        !tests[negative - 1] || positive === negative)
      throw new CheckIssue('请提供能区分该风险的正反交付。')
    const contrast: RiskContrast = {
      riskId: risk.id, hypothesis: risk.hypothesis, derivation,
      criterion: criterion ?? risk.criterion ?? '', positive, negative,
    }
    const samples = structuredClone(tests)
    if (row.check.fileTask) {
      const origins = review.origins!.map(o => ({
        ...o, contrast: o === origin ? contrast : undefined, additionalContrasts: [],
      }))
      bindFileContrasts(row.check, origins, samples, [{ ...risk, requirement: review.covers.indexOf(title) + 1 }])
    }
    const controls = readControls(samples)
    if (!contrast.criterion || controls[positive - 1].expected[contrast.criterion] !== 'pass' ||
        controls[negative - 1].expected[contrast.criterion] !== 'fail')
      throw new CheckIssue('请提交预定判项上可通过的正例和应拒绝的反例。')
    const checks = await diagnosticControls(row, controls, ctx, progress)
    if (checks.some(c => !c.passed)) throw new CheckIssue('补充样例的实测结果与声明不符。')
    ;(origin.supplements ??= []).push({ contrast, tests: controls, checks, version: grading.version })
    const next = { ...row, review, grading }
    grading.riskBinding = riskBinding(next, grading)
    const remaining = riskPreflight(next, space, requested)
    if (!blindControlVerified(next, risk, title) || remaining.conflicts.includes(risk.id) || remaining.missing.includes(risk.id) ||
        !currentGrading(next, ctx))
      throw new CheckIssue('该对照尚未证明预定风险，原预期与判项保持不变。')
    return { review, grading }
  } catch (error) {
    if (error instanceof SubmissionIssue) throw new CheckIssue(error.message)
    throw error
  }
}
