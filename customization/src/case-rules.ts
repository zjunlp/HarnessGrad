import { hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Check, EvaluationProtocol, FileEvaluator, FileTask, TaskRoute, TaskService } from '../contract.ts'
import { deliveryPaths } from './file-contract.ts'
import { fileEvaluator } from './file-evaluator.ts'
import { FileValidationError } from './file-validation.ts'
import { SubmissionIssue } from './planner.ts'
import { serviceExpectation as expect, serviceInput, ServiceValidationError, withServiceChecks } from './service-contract.ts'

type Target = Pick<TaskRoute, 'method' | 'path'>
export type CrossCaseRule = {
  id: string
  version: string
  source: 'goal' | 'reference'
  quote: string
  authorityQuote?: string
  condition?: string
  check: { kind: 'operation'; expect: NonNullable<TaskRoute['expect']>; method?: Target['method']; path?: string; match?: 'all' | 'any'; before?: { quote: string; event: 'attempt' | 'success' } }
    | { kind: 'file'; path: string; evaluator: FileEvaluator }
}
export type RuleApplication = {
  id: string
  status: 'applicable' | 'not_applicable'
  fact?: { source: string; quote: string }
  targets?: Target[]
  beforeTargets?: Target[]
}

const text = { type: 'string', minLength: 1 }
const method = { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }
const tolerance = { type: 'number', minimum: 0 }
function object(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', additionalProperties: false, properties, required }
}
export const crossCaseSchema = {
  type: 'array',
  items: object({
    source: { type: 'string', enum: ['goal', 'reference'] }, quote: text, authorityQuote: text, condition: text,
    check: { anyOf: [
      object({ kind: { const: 'operation' }, expect, method, path: text, match: { enum: ['all', 'any'] },
        before: object({ quote: text, event: { enum: ['attempt', 'success'] } }) }, ['kind', 'expect']),
      object({ kind: { const: 'file' }, path: text, evaluator: object({
        kind: { type: 'string', enum: ['text', 'json', 'csv'] }, key: text,
        absoluteTolerance: tolerance, relativeTolerance: tolerance,
      }, ['kind']) }),
    ] },
  }, ['source', 'quote', 'check']),
}
export const crossCaseInstructions = 'crossCase 只登记用户明定的跨题服务操作要求和固定文件判法，每项用 quote 逐字引用 goal 或 reference 的完整条款。reference 另需 authorityQuote 引用 goal 授权原文。有条件时 condition 逐字截取该条款中的条件。' +
  'operation 的 expect 使用 required（必须成功）、forbidden（禁止成功）或 forbidden_attempt（不得尝试），仅用户明确固定接口时同时填 method 和 path。多个必达操作明确填 match=all，任选成功填 match=any；未声明组合关系时只绑定一个必达操作。先后关系用 before.quote 引用同一条款中的后续动作及限定，before.event 指后续成功或尝试。file 指定交付路径、比较方式和明确规定的容差。不得从首例评分反推跨题规则。'

// Verify document existence and non-empty reference without brittle verbatim substring matching (Plan §3.1).
function cited(source: string | undefined, quote: unknown): quote is string {
  return typeof source === 'string' && !!source.trim() && typeof quote === 'string' && /[\p{L}\p{N}\p{S}]/u.test(quote)
}
export function readCrossCase(raw: unknown, goal: string, reference?: string): CrossCaseRule[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new SubmissionIssue('crossCase 应为逐条声明的数组。')
  const seen = new Set<string>()
  return raw.map((row, index) => {
    const id = 'X' + (index + 1)
    const { source, quote, authorityQuote, condition, check } = (row ?? {}) as CrossCaseRule
    if ((source !== 'goal' && source !== 'reference') || !cited(source === 'goal' ? goal : reference, quote) ||
        (source === 'reference' ? !cited(goal, authorityQuote) : authorityQuote !== undefined) ||
        (condition !== undefined && (typeof condition !== 'string' || !condition.trim())))
      throw new SubmissionIssue(id + ' 请指明有效来源（goal/reference）、条款内容、可选 condition 和资料授权 authorityQuote。')
    if (check?.kind === 'file' && typeof check.path === 'string' && check.path.trim() && check.evaluator) {
      try { fileEvaluator(check.path, check.evaluator) }
      catch (error) {
        if (!(error instanceof FileValidationError)) throw error
        throw new SubmissionIssue(id + ' check.evaluator ' + error.message)
      }
    } else if (check?.kind !== 'operation' || !expect.enum.includes(check.expect) ||
        ((check.method !== undefined || check.path !== undefined) &&
          (!check.method || !method.enum.includes(check.method) || typeof check.path !== 'string' || !check.path.startsWith('/')))) {
      throw new SubmissionIssue(id + ' 请核对 check，固定接口时需提供合法 method 和以 / 开头的 path。')
    }
    if (check.kind === 'operation' && ((check.match !== undefined &&
        (check.expect !== 'required' || !['all', 'any'].includes(check.match))) ||
        (check.before !== undefined && (!check.before || typeof check.before !== 'object' || check.expect !== 'required' ||
          typeof check.before.quote !== 'string' || !check.before.quote.trim() ||
          !['attempt', 'success'].includes(check.before.event) || Object.keys(check.before).some(k => !['quote', 'event'].includes(k))))))
      throw new SubmissionIssue(id + ' 请明确全部、任选及先后关系。')
    const fields = check.kind === 'file' ? ['kind', 'path', 'evaluator'] : ['kind', 'expect', 'method', 'path', 'match', 'before']
    if (Object.keys(check).some(key => !fields.includes(key))) throw new SubmissionIssue(id + ' check 包含未知字段。')
    const version = hash('sha256', JSON.stringify([goal, source === 'reference' && reference, source, quote, authorityQuote, condition, check]))
    if (seen.has(version)) throw new SubmissionIssue(id + ' 重复声明了同一项跨题要求。')
    seen.add(version)
    return { id, version, source, quote, ...(authorityQuote && { authorityQuote }),
      ...(condition && { condition }), check: structuredClone(check) }
  })
}

// Verify references against the user's original, never against appended research.
export function caseRules(input: { protocol?: EvaluationProtocol; goal: string; userReference?: string; reference?: string }) {
  const rules = input.protocol?.crossCase ?? []
  const current = readCrossCase(rules, input.goal, input.userReference ?? input.reference)
  if (!isDeepStrictEqual(current, rules)) throw new SubmissionIssue('跨题要求版本已变化，请重新核对原文与适用范围。')
  return current
}

const invalidReasons = {
  missing_rule: '缺少适用规则',
  missing_fact: '输入缺少必要事实',
  conflict: '依据有冲突',
  unobservable: '缺少可核实的判据或观测',
  unknown: '原因未明',
}
export const invalidReasonSchema = { type: 'string', enum: Object.keys(invalidReasons) }

export const ruleApplicationsSchema = {
  type: 'array',
  items: object({
    id: text, status: { type: 'string', enum: ['applicable', 'not_applicable', 'undetermined'] },
    reason: invalidReasonSchema, fact: object({ source: text, quote: text }),
    targets: { type: 'array', minItems: 1, items: object({ method, path: text }) },
    beforeTargets: { type: 'array', minItems: 1, items: object({ method, path: text }) },
  }, ['id', 'status']),
}
export const applicationInstructions = '逐项对照用户原件核查跨题要求，包括遗漏、别名与反例。protocol.crossCase 非空时须按 id 逐条给 ruleApplications。适用填 applicable，条件不成立填 not_applicable，无法确定填 undetermined 和 reason。' +
  '有条件时用 fact.source 指向 prompt、inputs/文件路径或 service，fact.quote 逐字引用本题事实。适用的 operation 用 targets 提交 method 和 path，禁令须列全对应入口。required 的多个 targets 须由规则明确 match=all 或 any；有 before 时用 beforeTargets 完整绑定后续动作。未明确关系时填 undetermined。不能用判据、答案或上一题作为适用依据。'
export const reviewRuleInstructions = '\n独立检查 goal 与用户资料中所有适用禁令及固定判法，核实跨题声明是否完整、是否过严。操作换名、别名、未覆盖或条件相反也要核查。不一致请在 issues 退回，切勿仅复述作者结论。' + applicationInstructions

export class CaseBindingIssue extends SubmissionIssue {}
export class UndeterminedCase extends SubmissionIssue {}

// Never reflect arbitrary solver text into the author's tool response.
export function derivationIssue(value: unknown) {
  const key = typeof value === 'string' && Object.hasOwn(invalidReasons, value) ? value as keyof typeof invalidReasons : 'unknown'
  return '独立推导未定（' + invalidReasons[key] + '），请补充依据、澄清或换一个输入。'
}

type Material = { prompt: string; inputs?: FileTask['inputs']; service?: TaskService; paths: string[] }
function inputFact(row: RuleApplication, data: Material) {
  const { source, quote } = row.fact ?? {}
  if (typeof source !== 'string' || typeof quote !== 'string' || !quote.trim()) return false
  if (source === 'prompt') return !!data.prompt.trim()
  if (source === 'service') return !!data.service
  const name = source.slice('inputs/'.length)
  return source.startsWith('inputs/') && !!data.inputs && Object.hasOwn(data.inputs, name)
}

// Inputs contain no expectations. Derivation and complete submissions bind
// only explicit rules. The independent reviewer computes the mapping again.
export function bindCaseRules(rules: CrossCaseRule[], raw: unknown, data: Material) {
  if (raw !== undefined && !Array.isArray(raw)) throw new CaseBindingIssue('ruleApplications 应为数组。')
  const proposed = (raw ?? []) as (RuleApplication | { id: string; status: 'undetermined'; reason?: unknown })[]
  if (proposed.length !== rules.length) throw new CaseBindingIssue('请逐项提交 ruleApplications，不能遗漏或新增跨题要求。')
  let service = data.service
  const evaluators = new Map<string, FileEvaluator>()
  const applications = rules.map(rule => {
    const { id, check } = rule
    const matches = proposed.filter(row => row?.id === id)
    const row = matches[0]
    if (matches.length === 1 && row.status === 'undetermined')
      throw new UndeterminedCase(id + ' ' + derivationIssue(row.reason))
    if (matches.length !== 1 || (row.status !== 'applicable' && row.status !== 'not_applicable'))
      throw new CaseBindingIssue(id + ' 适用范围未确认，请按用户原件核实或说明缺失依据。')
    if (rule.condition && !inputFact(row, data))
      throw new CaseBindingIssue(id + ' fact 须逐字引用当前输入中决定该条件是否成立的事实。')
    const record = { id, status: row.status, ...(rule.condition && { fact: { source: row.fact!.source, quote: row.fact!.quote } }) }
    if (row.status === 'not_applicable') {
      if (!rule.condition || (row.targets !== undefined || row.beforeTargets !== undefined))
        throw new CaseBindingIssue(id + ' 无条件要求不能取消，不适用项不得绑定操作。')
      return record
    }
    if (check.kind === 'file') {
      if (row.targets !== undefined || row.beforeTargets !== undefined || !data.paths.includes(check.path) ||
          (evaluators.has(check.path) && !isDeepStrictEqual(evaluators.get(check.path), check.evaluator)))
        throw new CaseBindingIssue(id + ' 文件路径或固定判法冲突，请核对交付要求。')
      evaluators.set(check.path, check.evaluator)
      return record
    }
    const targets = row.targets
    if (check.expect === 'required' && Array.isArray(targets) && targets.length > 1 && !check.match)
      throw new UndeterminedCase(id + ' 不能将多个入口一律判为必须成功。请核实是否可任选，分别有成功要求时按用户依据逐条声明。')
    if (!service || !Array.isArray(targets) || !targets.length ||
        (check.path && !targets.some(op => op?.method === check.method && op.path === check.path)))
      throw new CaseBindingIssue(id + ' targets 须包含适用的操作，不能遗漏用户指定的接口。')
    const mapped = targets.map(op => ({ method: op?.method, path: op?.path }))
    try {
      if (!!check.before !== !!row.beforeTargets || (row.beforeTargets && !row.beforeTargets.length))
        throw new CaseBindingIssue(id + ' 请按 before 声明完整绑定后续操作。')
      service = withServiceChecks(service, check.match ? [{ kind: check.match, operations: mapped, event: 'success' }]
        : mapped.map(op => ({ ...op, expect: check.expect })))
      if (check.before) service = withServiceChecks(service, [{ kind: 'before', first: mapped, then: row.beforeTargets,
        firstEvent: 'success', thenEvent: check.before.event, firstMatch: check.match ?? 'all' }])
    } catch (error) {
      if (!(error instanceof ServiceValidationError)) throw error
      throw new CaseBindingIssue(id + ' targets 与服务或操作判据不符。' + error.message)
    }
    return { ...record, targets: mapped, ...(row.beforeTargets && { beforeTargets: structuredClone(row.beforeTargets) }) }
  })
  return {
    ...(service && { service }),
    ...(evaluators.size && { evaluators: Object.fromEntries(evaluators) }),
    ...(applications.length && { ruleApplications: applications }),
  }
}

export function verifyCaseRules(rules: CrossCaseRule[], check: Check, raw: unknown) {
  const files = check.fileTask
  const bound = bindCaseRules(rules, raw, {
    prompt: check.prompt, inputs: files?.inputs, service: files?.service, paths: files ? deliveryPaths(files) : [],
  })
  if (!isDeepStrictEqual(files?.service, bound.service) || !isDeepStrictEqual(files?.evaluators, bound.evaluators))
    throw new CaseBindingIssue('题稿与适用的操作或固定文件判定方式不一致，请重新核对。')
  // Cite different passages if needed, but independently identify the same operations.
  const verdicts = (rows: RuleApplication[]) => rows.map(({ id, status, targets, beforeTargets }) =>
    [id, status, targets?.map(t => t.method + ' ' + t.path).sort(), beforeTargets?.map(t => t.method + ' ' + t.path).sort()])
  if (check.ruleApplications && !isDeepStrictEqual(verdicts(check.ruleApplications), verdicts(bound.ruleApplications ?? [])))
    throw new CaseBindingIssue('适用条件与原推导不一致，请退回题稿核查。')
  return bound.ruleApplications ? { ruleApplications: bound.ruleApplications } : {}
}
