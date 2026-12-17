import { hash } from 'node:crypto'
import type { Check, EvaluationProtocol, TaskReview } from '../contract.ts'
import { SubmissionIssue } from './planner.ts'

export const protocolInstructions = `出题前先在 protocol 中确定贯穿试用、补测和验收的共同约定。依据用户描述的实际工作方式和示例输入，不默认每次都附上整套业务制度。scenario 选 given（每次随题提供所需规则）或 retained（日常只提供材料和任务线索，插件负责保留专用知识）。定制时给了业务规则不等于实际答题时也会附上。只有用户明确规定日常输入包含哪些资料时，basis 才填 explicit 并用 scenarioEvidence 选择说明这一点的原文行。其他情况填 inferred 并在 information 解释判断依据。写明双方日常收到什么，不含答案、测试数据和诊断意见。
仅当 goal 明确指定按所附资料执行某项规则时，才把 reference 中该规则作为正式要求，并在 authorityQuote 逐字引用 goal 中授权这一范围的完整语句。普通参考资料只供理解，未获授权的引用不算验收条件。research 是补充研究材料，不能作为用户要求的出处。
requirements 按用户真正需要的结果拆分。source 填 goal 或 reference。选原文的起止行号 first 和 last（含首尾，单行填相同编号）。行号只用于引用，不能写进试用输入。comparison 写清如何区分业务错误和等价表示，明确哪些格式有约束，哪些允许变化。示例排版、模型偏好和研究推测不能成为硬性约束。列举具体事实是题目 expected 的职责。首题须遵守这份约定。`

// Select by line rather than retyping business rules, tables and whitespace.
export function numbered(input: string) {
  return input
    .split('\n')
    .map((line, i) => '[' + (i + 1) + '] ' + line)
    .join('\n')
}

const text = { type: 'string', minLength: 1 }

// A local number, line position, reviewer description or scoring method is
// not a stable requirement identity. Match the exact source passage within
// a project. Changes to the surrounding user contract create a new revision.
export function requirementLink(
  input: { goal: string; reference?: string },
  source: 'goal' | 'reference',
  quote: string,
  authorityQuote?: string,
) {
  const requirementId = hash('sha256', JSON.stringify([source, quote]))
  const requirementVersion = hash(
    'sha256',
    JSON.stringify([
      requirementId,
      input.goal,
      source === 'reference' ? input.reference : undefined,
      authorityQuote,
    ]),
  )
  return { requirementId, requirementVersion, ...(authorityQuote && { authorityQuote }) }
}

export function validQuote(material: string | undefined, quote: unknown): quote is string {
  return typeof quote === 'string' && /[\p{L}\p{N}\p{S}]/u.test(quote) && !!material?.includes(quote)
}

const line = { type: 'integer', minimum: 1 }
const passage = { source: { type: 'string', enum: ['goal', 'reference'] }, first: line, last: line }
type Passage = { source: 'goal' | 'reference'; first: number; last: number }
export const protocolSchema = {
  type: 'object',
  description: '同一轮定制中两版共用的场景、原文依据和比较规则。除需澄清外必填。',
  required: ['scenario', 'basis', 'information', 'requirements'],
  additionalProperties: false,
  properties: {
    scenario: { type: 'string', enum: ['given', 'retained'] },
    basis: { type: 'string', enum: ['explicit', 'inferred'] },
    scenarioEvidence: {
      type: 'object',
      required: Object.keys(passage),
      additionalProperties: false,
      properties: passage,
    },
    information: text,
    requirements: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['source', 'first', 'last', 'comparison'],
        additionalProperties: false,
        properties: {
          ...passage,
          comparison: text,
          authorityQuote: { ...text, description: '从 goal 逐字引用明确指定按该资料执行的原话。' },
        },
      },
    },
  },
}

export function readProtocol(raw: unknown, goal: string, reference?: string): EvaluationProtocol {
  const proposal = raw as Omit<EvaluationProtocol, 'requirements' | 'scenarioEvidence'> & {
    scenarioEvidence?: Passage
    requirements: (Passage & { comparison: string; authorityQuote?: string })[]
  }
  if (
    !proposal ||
    (proposal.scenario !== 'given' && proposal.scenario !== 'retained') ||
    (proposal.basis !== 'inferred' && proposal.basis !== 'explicit') ||
    typeof proposal.information !== 'string' ||
    !proposal.information.trim() ||
    !Array.isArray(proposal.requirements) ||
    !proposal.requirements.length
  )
    throw new SubmissionIssue('请在 protocol 中说明两版会收到的资料、判断依据和比较规则。')
  const lines = { goal: goal.split('\n'), reference: reference?.split('\n') ?? [] }
  function extract(rule?: Passage) {
    if (!rule) return
    const { source, first, last } = rule
    const material = source === 'goal' || source === 'reference' ? lines[source] : []
    const quote =
      Number.isSafeInteger(first) &&
      Number.isSafeInteger(last) &&
      first > 0 &&
      first <= last &&
      last <= material.length
        ? material
            .slice(first - 1, last)
            .join('\n')
            .trim()
        : ''
    if (quote) return { source, quote }
  }
  const seen = new Set<string>()
  const requirements = proposal.requirements.flatMap((rule, i) => {
    const original = extract(rule)
    const comparison = rule?.comparison
    if (!original || typeof comparison !== 'string' || !comparison.trim())
      throw new SubmissionIssue('protocol 第 ' + (i + 1) + ' 项需选择有效的非空原文行，写明比较方式。')
    const authority = rule.authorityQuote
    if (authority !== undefined && (original.source !== 'reference' || !validQuote(goal, authority)))
      throw new SubmissionIssue('资料授权必须逐字引用用户目标中明确指定按该资料执行的原话。')
    const link = requirementLink({ goal, reference }, original.source, original.quote, authority?.trim())
    const title = JSON.stringify([link.requirementVersion, comparison.trim()])
    if (seen.has(title)) return []
    seen.add(title)
    return [{ id: 'R' + seen.size, ...original, ...link, comparison: comparison.trim() }]
  })
  const { scenario, information, basis } = proposal
  const scenarioEvidence = basis === 'explicit' && extract(proposal.scenarioEvidence)
  return {
    scenario,
    information,
    requirements,
    basis: scenarioEvidence ? 'explicit' : 'inferred',
    ...(scenarioEvidence && { scenarioEvidence }),
  }
}

// Only the independent review may confirm an author's request for literal
// equality. File evaluators and explicit user choices have their own contracts.
export function reviewedCheck(
  check: Check,
  review: TaskReview & Pick<Check, 'scoring'>,
  userProvided: boolean,
): Check {
  const strict = !check.fileTask && !userProvided && check.match === 'exact' && !review.literalBasis?.trim()
  return {
    ...check,
    ...(!userProvided && review.status === 'accept' && review.scoring && { scoring: review.scoring }),
    ...(strict && { requestedMatch: check.match, match: 'rubric' }),
    ...(!check.fileTask && review.covers?.length && { requirements: review.covers }),
  }
}
