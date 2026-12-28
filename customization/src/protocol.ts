import { hash } from 'node:crypto'
import type { Check, EvaluationProtocol, RequirementLink, TaskReview } from '../contract.ts'
import type { ProjectMessage } from './project-contract.ts'
import { SubmissionIssue } from './planner.ts'
import type { CriterionBinding } from './evaluation/authoring.ts'

// The agent interprets applicability. The host only verifies that the
// declared quote can be retrieved, verbatim, from that particular source.
export function validQuote(source: string | undefined, quote: unknown): quote is string {
  return typeof source === 'string' && typeof quote === 'string' &&
    !!quote.trim() && source.includes(quote)
}

export const knowledgeSources = ['given', 'retained', 'mixed', 'unknown'] as const
export const knowledgeInstructions = '按实际使用时的知识来源选择 given（规则随题提供）、retained（专用知识由插件保留）、mixed（两者各提供一部分）或 unknown（未确定）。日常请求的措辞不能证明材料来源。区分定制时参考的资料和答题时实际提供的资料。'

export const protocolInstructions = `需要说明资料范围和比较依据时可附 protocol。scenario ${knowledgeInstructions}只有用户明确规定日常输入包含哪些资料时，basis 才填 explicit 并用 scenarioEvidence 标明来源和依据。其他情况填 inferred 并在 information 解释判断依据和不确定之处。写明双方日常收到什么，不含答案、测试数据和诊断意见。
仅当 goal 明确指定按所附资料执行某项规则时，才把 reference 中该规则作为正式要求，并在 authorityQuote 说明目标中的授权依据（可选附 authorityLines）。普通参考资料只供理解，未获授权的引用不算验收条件。research 是补充研究材料，不能作为用户要求的出处。
需要补充依据时，可用 requirements 按用户真正需要的结果拆分，已有的共同要求不必重复。source 填 goal 或 reference，用 quote 逐字引用对应原文，或选起止行号 first 和 last。comparison 说明理解、业务错误和等价表示，明确哪些格式有约束，哪些允许变化。示例排版、模型偏好和研究推测不能成为硬性约束。具体结果另写在题目的正文判据、文件参考或评分判项中。`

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
  message?: Pick<ProjectMessage, 'id' | 'runId' | 'text' | 'inReplyTo'>,
) {
  const requirementId = hash('sha256', JSON.stringify([source, quote, ...(message ? [message.id] : [])]))
  const requirementVersion = hash(
    'sha256',
    JSON.stringify([
      requirementId,
      input.goal,
      source === 'reference' ? input.reference : undefined,
      authorityQuote,
      ...(message ? [message.runId, message.inReplyTo, message.text] : []),
    ]),
  )
  return { requirementId, requirementVersion, ...(message && { messageId: message.id }), ...(authorityQuote && { authorityQuote }) }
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
  description: '可选的场景和比较依据。已登记的共同要求无需重复填写。',
  required: ['scenario', 'basis', 'information'],
  additionalProperties: false,
  properties: {
    scenario: { type: 'string', enum: knowledgeSources },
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
          quote: { ...text, description: '要求条款的连续原文，也可用 first/last 选择行号。解释另填 comparison。' },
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

type RawEvidence = { source: 'goal' | 'reference'; quote?: string; first?: number; last?: number }
type RawRequirement = RawEvidence & Pick<RequirementLink, 'authorityLines' | 'authorityQuote' | 'messageId'> &
  { comparison: string }

function extract(goal: string, reference?: string, rule?: RawEvidence) {
  if (!rule) return
  const { source } = rule
  if (source !== 'goal' && source !== 'reference') return
  const material = source === 'goal' ? goal : reference
  if (!material?.trim()) return
  const positioned = rule.first !== undefined || rule.last !== undefined
  const byLines = positioned ? extractPassage(material, rule) : undefined
  if (positioned && !byLines) return
  const quote = rule.quote === undefined ? byLines?.quote : rule.quote
  if (validQuote(byLines?.quote ?? material, quote)) {
    return {
      source,
      quote,
      ...(byLines && { passage: { source, first: byLines.first, last: byLines.last } }),
    }
  }
}

export function readRequirements(
  input: unknown, goal: string, reference?: string, findMessage?: (id: unknown) => ProjectMessage | undefined,
): EvaluationProtocol['requirements'] {
  if (!Array.isArray(input)) throw new SubmissionIssue('请用数组提交对用户原话的解释。')
  const raw: RawRequirement[] = input
  const seen = new Set<string>()
  const requirements = raw.flatMap((rule, i) => {
    const message = rule?.messageId === undefined ? undefined : findMessage?.(rule.messageId)
    if (rule?.messageId !== undefined && (!message || rule.source !== 'goal'))
      throw new SubmissionIssue('请用 source=goal 和已送达的消息编号引用用户来信。')
    const original = extract(message?.text ?? goal, reference, rule)
    const comparison = rule?.comparison
    if (!original || typeof comparison !== 'string' || !comparison.trim())
      throw new SubmissionIssue('要求第 ' + (i + 1) + ' 项需指明有效来源（goal/reference），quote 须与所选原文或 first/last 行号一致，比较方式填 comparison。')
    if (rule.authorityQuote !== undefined && (typeof rule.authorityQuote !== 'string' || !rule.authorityQuote.trim()))
      throw new SubmissionIssue('资料授权需为非空文字。')
    const lines = rule.authorityLines !== undefined ? extractPassage(goal, rule.authorityLines) : undefined
    if (rule.authorityLines !== undefined && !lines) throw new SubmissionIssue('资料授权 authorityLines 指向的原文无效。')
    const authority = typeof rule.authorityQuote === 'string'
      ? rule.authorityQuote
      : lines?.quote
    if (authority !== undefined && (original.source !== 'reference' || !validQuote(lines?.quote ?? goal, authority)))
      throw new SubmissionIssue('资料授权仅适用于 reference 条款，且需指明 goal 中的授权依据。')
    const link = requirementLink({ goal, reference }, original.source, original.quote, authority, message)
    const title = JSON.stringify([link.requirementVersion, comparison.trim()])
    if (seen.has(title)) return []
    seen.add(title)
    return [{
      id: 'R' + seen.size, source: original.source, quote: original.quote, ...link, comparison: comparison.trim(),
      ...(original.passage && { passages: [original.passage] }),
      ...(lines && { authorityLines: { first: lines.first, last: lines.last } }),
    }]
  })
  return requirements
}

export function readProtocol(raw: unknown, goal: string, reference?: string): EvaluationProtocol {
  const proposal = raw as Omit<EvaluationProtocol, 'requirements' | 'scenarioEvidence'> & {
    scenarioEvidence?: RawEvidence
    requirements?: RawRequirement[]
  }
  if (
    !proposal ||
    !knowledgeSources.includes(proposal.scenario) ||
    (proposal.basis !== 'inferred' && proposal.basis !== 'explicit') ||
    typeof proposal.information !== 'string' ||
    !proposal.information.trim()
  )
    throw new SubmissionIssue('请在 protocol 中说明两版会收到的资料和判断依据。')
  const requirements = proposal.requirements === undefined ? [] : readRequirements(proposal.requirements, goal, reference)
  const { scenario, information, basis } = proposal
  const extractedScenario = scenario !== 'unknown' && basis === 'explicit' ? extract(goal, reference, proposal.scenarioEvidence) : undefined
  const scenarioEvidence = extractedScenario ? { source: extractedScenario.source, quote: extractedScenario.quote } : undefined
  return {
    scenario,
    information,
    requirements,
    basis: scenarioEvidence ? 'explicit' : 'inferred',
    ...(scenarioEvidence && { scenarioEvidence }),
  }
}

// A quotation documents the choice. Only an explicit replacement changes the method.
export function reviewedCheck(
  check: Check,
  review: TaskReview & Pick<Check, 'scoring'> & { criterionBindings?: CriterionBinding[] },
  userProvided: boolean,
): Check {
  const result: Check = {
    ...check,
    ...(!check.fileTask && review.covers?.length && { requirements: review.covers }),
  }
  if (!userProvided && review.status === 'accept' && review.scoring) {
    result.scoring = review.scoring
    delete result.originalRequirements
  }
  // Bind requirements to the plan the reviewer saw.
  if (result.scoring && (review.status === 'accept' || review.status === 'overlap') &&
      (review.criterionBindings?.length || (userProvided && review.covers?.length))) {
    const bindings = new Map(review.criterionBindings?.map(b => [b.id, b.requirement]))
    const original = { ...result.originalRequirements }
    const criteria = result.scoring.criteria.map(item => {
      const bound = bindings.get(item.id)
      if (bound && !review.covers?.includes(bound))
        throw new SubmissionIssue('判项 ' + item.id + ' 未关联本题已确认的要求。')
      if (userProvided || bound) original[item.id] ??= item.requirement
      return bound ? { ...item, requirement: bound } : item
    })
    result.originalRequirements = original
    result.scoring = { ...result.scoring, criteria }
  }
  return result
}
