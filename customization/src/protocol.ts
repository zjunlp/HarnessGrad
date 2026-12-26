import { hash } from 'node:crypto'
import type { Check, EvaluationProtocol, RequirementLink, TaskReview } from '../contract.ts'
import { SubmissionIssue } from './planner.ts'
import { crossCaseInstructions, crossCaseSchema, readCrossCase } from './case-rules.ts'

export const knowledgeSources = ['given', 'retained', 'mixed', 'unknown'] as const
export const knowledgeInstructions = '按实际使用时的知识来源选择 given（规则随题提供）、retained（专用知识由插件保留）、mixed（两者各提供一部分）或 unknown（未确定）。日常请求的措辞不能证明材料来源。区分定制时参考的资料和答题时实际提供的资料。'

export const protocolInstructions = `出题前先在 protocol 中确定贯穿试用、补测和验收的共同约定。scenario ${knowledgeInstructions}只有用户明确规定日常输入包含哪些资料时，basis 才填 explicit 并用 scenarioEvidence 标明来源和依据。其他情况填 inferred 并在 information 解释判断依据和不确定之处。写明双方日常收到什么，不含答案、测试数据和诊断意见。
${crossCaseInstructions}
仅当 goal 明确指定按所附资料执行某项规则时，才把 reference 中该规则作为正式要求，并在 authorityQuote 说明目标中的授权依据（可选附 authorityLines）。普通参考资料只供理解，未获授权的引用不算验收条件。research 是补充研究材料，不能作为用户要求的出处。
requirements 按用户真正需要的结果拆分。source 填 goal 或 reference，用 quote 说明或引用对应要求（可选附起止行号 first 和 last）。comparison 写清如何区分业务错误和等价表示，明确哪些格式有约束，哪些允许变化。示例排版、模型偏好和研究推测不能成为硬性约束。列举具体事实是题目 expected 的职责。首题须遵守这份约定。`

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

// Verify that the referenced source document is present and the requirement
// statement is non-empty, without requiring brittle verbatim substring matches (Plan §3.1).
export function validQuote(material: string | undefined, quote: unknown): quote is string {
  return typeof material === 'string' && !!material.trim() && typeof quote === 'string' && /[\p{L}\p{N}\p{S}]/u.test(quote)
}

const line = { type: 'integer', minimum: 1 }
const bounds = { first: line, last: line }
const passage = { source: { type: 'string', enum: ['goal', 'reference'] }, ...bounds }
export const passageSchema = {
  type: 'object', required: Object.keys(passage), additionalProperties: false, properties: passage,
}
export const authoritySchema = {
  type: 'object', required: Object.keys(bounds), additionalProperties: false, properties: bounds,
  description: '授权采用用户资料的 goal 原文起止行号，包含首尾。与 authorityQuote 二选一。',
}
type Passage = NonNullable<RequirementLink['passages']>[number]

export function extractPassage(material: string | undefined, range: unknown) {
  if (!material || !range || typeof range !== 'object' || Array.isArray(range)) return
  const { first, last } = range as Passage
  const lines = material.split('\n')
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
      first <= 0 || first > last || last > lines.length) return
  const quote = lines.slice(first - 1, last).join('\n').trim()
  if (quote) return { quote, first, last }
}

export function quoteLocation(material: string, quote: string) {
  const offset = material.indexOf(quote)
  if (offset < 0 || offset !== material.lastIndexOf(quote)) return
  const first = material.slice(0, offset).split('\n').length
  return { first, last: first + quote.split('\n').length - 1 }
}

export const protocolSchema = {
  type: 'object',
  description: '同一轮定制中两版共用的场景、来源依据和比较规则。除需澄清外必填。',
  required: ['scenario', 'basis', 'information', 'requirements'],
  additionalProperties: false,
  properties: {
    scenario: { type: 'string', enum: knowledgeSources },
    crossCase: crossCaseSchema,
    basis: { type: 'string', enum: ['explicit', 'inferred'] },
    scenarioEvidence: {
      type: 'object',
      required: ['source'],
      additionalProperties: false,
      properties: {
        source: { type: 'string', enum: ['goal', 'reference'] },
        quote: text,
        first: line,
        last: line,
      },
    },
    information: text,
    requirements: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['source', 'comparison'],
        additionalProperties: false,
        properties: {
          source: { type: 'string', enum: ['goal', 'reference'] },
          quote: { ...text, description: '要求条款的原文或简明陈述（可选另附 first/last 行号）。' },
          first: line,
          last: line,
          comparison: text,
          authorityLines: authoritySchema,
          authorityQuote: { ...text, description: '说明 goal 中指定按该资料执行的授权依据。' },
        },
      },
    },
  },
}

export function readProtocol(raw: unknown, goal: string, reference?: string): EvaluationProtocol {
  type RawEvidence = { source: 'goal' | 'reference'; quote?: string; first?: number; last?: number }
  const proposal = raw as Omit<EvaluationProtocol, 'requirements' | 'scenarioEvidence'> & {
    scenarioEvidence?: RawEvidence
    requirements: (RawEvidence & { comparison: string; authorityQuote?: string; authorityLines?: RequirementLink['authorityLines'] })[]
  }
  if (
    !proposal ||
    !knowledgeSources.includes(proposal.scenario) ||
    (proposal.basis !== 'inferred' && proposal.basis !== 'explicit') ||
    typeof proposal.information !== 'string' ||
    !proposal.information.trim() ||
    !Array.isArray(proposal.requirements) ||
    !proposal.requirements.length
  )
    throw new SubmissionIssue('请在 protocol 中说明两版会收到的资料、判断依据和比较规则。')
  function extract(rule?: RawEvidence) {
    if (!rule) return
    const { source } = rule
    if (source !== 'goal' && source !== 'reference') return
    const material = source === 'goal' ? goal : reference
    if (!material?.trim()) return
    const byLines = rule.first !== undefined || rule.last !== undefined ? extractPassage(material, rule) : undefined
    const quote = typeof rule.quote === 'string' && rule.quote.trim() ? rule.quote.trim() : byLines?.quote
    if (quote && validQuote(material, quote)) {
      return {
        source,
        quote,
        ...(byLines && { passage: { source, first: byLines.first, last: byLines.last } }),
      }
    }
  }
  const seen = new Set<string>()
  const requirements = proposal.requirements.flatMap((rule, i) => {
    const original = extract(rule)
    const comparison = rule?.comparison
    if (!original || typeof comparison !== 'string' || !comparison.trim())
      throw new SubmissionIssue('protocol 第 ' + (i + 1) + ' 项需指明有效来源（goal/reference）、要求内容及比较方式。')
    if (rule.authorityQuote !== undefined && (typeof rule.authorityQuote !== 'string' || !rule.authorityQuote.trim()))
      throw new SubmissionIssue('资料授权需为非空文字。')
    const lines = rule.authorityLines !== undefined ? extractPassage(goal, rule.authorityLines) : undefined
    const authority = typeof rule.authorityQuote === 'string'
      ? rule.authorityQuote.trim()
      : lines?.quote
    if (authority !== undefined && (original.source !== 'reference' || !validQuote(goal, authority)))
      throw new SubmissionIssue('资料授权仅适用于 reference 条款，且需指明 goal 中的授权依据。')
    const link = requirementLink({ goal, reference }, original.source, original.quote, authority)
    const title = JSON.stringify([link.requirementVersion, comparison.trim()])
    if (seen.has(title)) return []
    seen.add(title)
    return [{
      id: 'R' + seen.size, source: original.source, quote: original.quote, ...link, comparison: comparison.trim(),
      ...(original.passage && { passages: [original.passage] }),
      ...(lines && { authorityLines: { first: lines.first, last: lines.last } }),
    }]
  })
  const { scenario, information, basis } = proposal
  const extractedScenario = scenario !== 'unknown' && basis === 'explicit' ? extract(proposal.scenarioEvidence) : undefined
  const scenarioEvidence = extractedScenario ? { source: extractedScenario.source, quote: extractedScenario.quote } : undefined
  const crossCase = readCrossCase(proposal.crossCase, goal, reference)
  return {
    scenario,
    information,
    requirements,
    ...(crossCase.length && { crossCase }),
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
