import { hash } from 'node:crypto'
import { usesDailyRequest } from './usage-scenarios.ts'
import { binaryDescription } from './binary-evidence.ts'
import type { Check, FileTask, ScopeLimit, TaskEnvironmentInfo, TaskService } from '../contract.ts'
import type { RequirementOrigin } from './acceptance-contract.ts'
import { deliveryPaths } from './file-contract.ts'
import { hasServiceChecks, serviceChecks, serviceInput } from './service-contract.ts'
import { environmentContext } from './task-environment-context.ts'
import { hostMethod, isEnvironmentMethod } from './evaluation/environment.ts'
import { citedLines } from './checks.ts'
import { numbered, validQuote } from './protocol.ts'
import type { Counterexample } from './task-draft.ts'
import { SubmissionIssue } from './planner.ts'
import { attachContrasts, contrastsField } from './review-contrasts.ts'
import { ReviewIssue, type ReviewRepair } from './review-session.ts'

const indices = { type: 'array', uniqueItems: true, items: { type: 'integer', minimum: 1 } }
function rows(properties: Record<string, unknown>, optional: Record<string, unknown> = {}) {
  return {
    type: 'array',
    items: {
      type: 'object', required: Object.keys(properties), additionalProperties: false,
      properties: { ...properties, ...optional },
    },
  }
}

function visibleFiles(files: Record<string, string>, encodings?: FileTask['encodings']) {
  return Object.fromEntries(Object.entries(files).map(([path, value]) =>
    [path, encodings?.[path] === 'base64' ? JSON.stringify(binaryDescription(value)) : value]))
}

export const independenceReview = `对照 previous，独立验收还须对照用户已展示的样例，判断作答所需事实、关联或任务要求是否实质变化。首次公开试用允许使用用户样例。整题只换措辞、无关编号、排版或重排无关顺序，报告 independence 问题。固定制度、模板、可选标签和文件路径可沿用。独立材料即使检验同一规则、走相同分支或得到相同结果，也可通过。
新旧材料混在一起时可接受题目。如需声明覆盖，在 origins 列出实际检查的条件，标明哪些有独立材料支持、哪些检验了新情形。只有旧组涉及缺测时，新增正常组无法独立验证缺测。若两条候选记录取值相同且选择不改变输出，仅凭它们也无法验证选择优先级。不可按相同字数、行数或比例判断。无法核实的项目不要声明独立。不要因此否定参考答案。
可在 contrasts 提供针对具体判项的对照。只写本输入能推导的实际差异，交付相同时明确标明无法区分，不能臆造错误。`

export type { Counterexample }

export interface ReviewScope {
  repair?: ReviewRepair
  fixedRequirements?: number[]
  focusRequirements?: number[]
}

// Scope the review to the actual actor input, without changing the stored
// protocol, the actor prompt, or the rules governing the work itself.
export function reviewScenario(check: Check, protocol = check.protocol) {
  if (!protocol?.dailyRequest) return protocol ? { protocol } : {}
  if (usesDailyRequest(check, protocol.dailyRequest)) return { protocol, requestScope: 'daily' }
  const { dailyRequest: _, ...rules } = protocol
  return { protocol: rules, requestScope: 'other' }
}

export const counterexampleInstructions = `对照用户原文和本题事实核对实际判据。若有 protocol，一并检查其适用范围。given 表示必要规则随题提供，retained 表示专用知识由插件保留，mixed 须按各自范围核对。unknown 表示知识来源尚未确定，不能据此省略资料或断言题面必须附带规则。影响结论时指出缺少的依据。固定日常措辞本身无法证明知识来源。核对用户明确指定的操作限制和判据是否有遗漏、误用或超出授权，题目示例的答案只适用于该题。
requestScope=daily 才核对指定原话下的自主行为。other 表示本题只核对实际输入下的其他能力，不能证明从日常原话自主触发。不要仅因措辞不同或已提示某一步就退回整题。仍须指出泄露答案、提示代替了本题要测的判断、违反用户明确限制等具体问题。
如有 focusRequirements，它用 requirements 的一基序号标出本题要测的要求。仍应检查所有适用规则，发现矛盾须报告。附带观察可记录在 origins，无须为此增写判项。保留指定判项和固定约束。
先检查输入本身能否在用户规则下得出可核对的结论。逐项核对每条输入去向、遗漏和相互矛盾的记录。若只有自拟数据引入了规则未覆盖的歧义，不能任意指定一种答案。可换输入继续检验原需求时优先修正输入。仅当用户的原始目标本身必须补充信息时标记 clarify。
若有 focus，独立核对其中的依据和摘录，仍须完整验题。摘录只是核对位置，不代表该处有错。先完成核对再提交结论。若复算与预期一致、没有具体冲突，无需报告问题。
sources 中每项的键是 source，每行开头的 [数字] 是行号，不属于原文。previous/序号/ 下是旧题材料。反例的 basis 和 excerpt 各选一个来源和相关行号 lines，程序提取从最小到最大行号的连续原文。只选必要的行，不要重写原文。
先区分本题是否判得对和本题能证明什么。若当前输入下参考结果合法、判据能核对本题交付，只是不能区分不同做法、没有触发某些条件或不能据此推出更广的结论，填 scopeLimits。purpose 是试验意图，不能替用户增加评分要求。未实际检验的要求不计入 origins。
只有本题的参考结果违反规则或遗漏必要结果时才报 answer，须指出应有的结果或允许范围。判据会放过违反本题要求的交付或拒绝合法交付时仍须报错，指出具体反例。有范围限制也要完成所有适用的评分检查。
用 issues 一次列出发现的所有独立问题，无问题填 []。每项给出 basis、excerpt 和 conflict。dimension 可选，按实际问题填写。conflict 简述具体分歧、复算结果或造成不同结果的歧义。复用问题对照新旧材料，指出不变的关键事实。不要输出思考过程。`

const limitTypes: ScopeLimit['kind'][] = ['input', 'contrast', 'measurement', 'prompted']

function scopeFields(requirements?: string[]) {
  return {
    scopeLimits: {
      ...rows({ kind: { type: 'string', enum: limitTypes } }, {
        goalLines: { ...indices, minItems: 1, description: '可选，关联 sources.goal 的一基行号。' },
        ...(requirements?.length && { requirement: {
          type: 'integer', minimum: 1, maximum: requirements.length,
          description: '可选，仅当整项未检验时填要求编号。不得与 origins 重复。',
        } }),
      }),
      description: '可选。本题仍可核对的情况下，记录推论范围。input 未触发条件，contrast 无法区分做法，measurement 未测该指标，prompted 已给出部分提示。无实际错误填 issues: []。',
    },
  }
}

function checkedLimits(result: Record<string, unknown>, goal: string, requirements?: string[]) {
  if (result.scopeLimits === undefined) return {}
  if (!Array.isArray(result.scopeLimits))
    throw new ReviewIssue('按类别列出推论范围。', { code: 'decision', path: 'scopeLimits' })
  const unique = new Map<string, ScopeLimit>()
  for (const [index, item] of result.scopeLimits.entries()) {
    const path = 'scopeLimits.' + index + '.'
    const kind = limitTypes.find(value => value === item?.kind)
    if (!kind) throw new ReviewIssue('请使用已知的范围类别。', {
      code: 'decision', path: path + 'kind', allowed: limitTypes,
    })
    const limit: ScopeLimit = { kind }
    if (item.goalLines !== undefined) {
      const lines = citedLines(item.goalLines, goal.split('\n'))
      if (!lines) throw new ReviewIssue('请核对 goal 行号或省略。', { code: 'lines', path: path + 'goalLines' })
      limit.goalLines = lines
    }
    if (item.requirement !== undefined) {
      const id = item.requirement
      if (!Number.isSafeInteger(id) || !requirements?.[id - 1] ||
        (Array.isArray(result.origins) && result.origins.some(o => o?.requirement === id)))
        throw new ReviewIssue('仅列未被本题检验的要求编号，不能同时声明已覆盖。', {
          code: 'requirement', path: path + 'requirement',
        })
      limit.requirement = id
    }
    unique.set(JSON.stringify(limit), limit)
  }
  return unique.size ? { scopeLimits: [...unique.values()] } : {}
}

export function issuesField(dimensions: string[], blind = false) {
  const text = { type: 'string', minLength: 1 }
  const citation = {
    type: 'object',
    additionalProperties: false,
    required: ['source', 'lines'],
    properties: { source: text, lines: { ...indices, minItems: 1 } },
  }
  return {
    type: 'array',
    description: '本题确有错误、冲突或实质复用时列出，只有推论范围限制填 []。',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['basis', 'excerpt', 'conflict'],
      properties: {
        dimension: { type: 'string', enum: dimensions },
        basis: { ...citation, description: '选 goal、reference 或本题输入。复用问题选旧题或用户样例。' },
        excerpt: {
          ...citation,
          description: '选本题冲突处。answer 选 expected、判项的 expectedSource、outputs/文件路径、outputNames 或 serviceChecks。',
        },
        conflict: { ...text, description: '指出具体分歧，不能只说需要重新核对。' },
        clarify: { type: 'boolean', description: '仅当必须由用户补充原始要求时选用。' },
        ...(blind && {
          blindCheck: { type: 'boolean', description: '仅有参考答案争议，确实需要另请独立会话盲解时，在 answer 问题上选用。' },
        }),
      },
    },
  }
}

type Origin = 'rule' | 'input' | 'answer' | 'previous'

// Stable lines let a reviewer cite the particular response or transition
// that distinguishes this task, independently of route declaration order.
function serviceLines(service: TaskService) {
  const { initial, routes, browser } = serviceInput(service)
  return [...(initial === undefined ? [] : [{ initial }]), ...(browser ? [{ browser }] : []), ...routes]
    .map(row => JSON.stringify(row)).join('\n')
}

// Build the numbered view and its private lookup from the same originals.
// Never include previous answers or give the reviewer access to unrelated fields.
export function reviewSources(
  { goal, reference, check }: { goal: string; reference?: string; check: Check; environment?: TaskEnvironmentInfo },
  previous: (string | { prompt: string; inputs: Record<string, string>; encodings?: FileTask['encodings']; service?: TaskService })[],
) {
  const originals = new Map<string, { origin: Origin; text: string }>()
  const add = (source: string, origin: Origin, text: string) => originals.set(source, { origin, text })
  add('goal', 'rule', goal)
  if (reference) add('reference', 'rule', reference)
  add('prompt', 'input', check.prompt)
  if (check.fileTask) {
    const { inputs, outputs, service, encodings } = check.fileTask
    if (service) {
      add('service', 'input', serviceLines(service))
      add('serviceChecks', 'answer', serviceChecks(service).map(row => JSON.stringify(row)).join('\n') || '[]')
    }
    for (const [name, text] of Object.entries(inputs)) {
      const source = 'inputs/' + name
      const metadata = encodings?.[name] === 'base64' ? binaryDescription(text) : undefined
      add(source, 'input', metadata ? JSON.stringify(metadata) : text)
    }
    for (const [name, text] of Object.entries(visibleFiles(outputs, encodings))) add('outputs/' + name, 'answer', text)
    add('outputNames', 'answer', deliveryPaths(check.fileTask).join('\n'))
    if (check.fileTask.reply) add('reply', 'input', check.fileTask.reply)
  }
  // A resolved plan can have a generated display summary in Check.expected.
  // Only the actual criterion text can serve as the source of a dispute.
  if (check.scoring) {
    check.scoring.criteria.forEach((item, i) => {
      if (item.kind !== 'bytes' && item.expected !== undefined) add('expected/' + (i + 1), 'answer', item.expected)
    })
  } else if (check.expected && (!check.fileTask || !deliveryPaths(check.fileTask).length)) {
    add('expected', 'answer', check.expected)
  }
  previous.forEach((old, i) => {
    const prefix = 'previous/' + (i + 1) + '/'
    const fields: [string, string][] = [['prompt', typeof old === 'string' ? old : old.prompt]]
    if (typeof old !== 'string') {
      for (const [name, text] of Object.entries(visibleFiles(old.inputs, old.encodings))) fields.push(['inputs/' + name, text])
      if (old.service) fields.push(['service', serviceLines(old.service)])
    }
    for (const [name, text] of fields) add(prefix + name, 'previous', text)
  })
  const sources = Object.fromEntries(Array.from(originals, ([key, { text }]) => [key, numbered(text)]))
  function quote(value: unknown, allowed: Origin[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const { source, lines } = value as { source?: unknown; lines?: unknown }
    const original = typeof source === 'string' && originals.get(source)
    if (!original || !allowed.includes(original.origin)) return
    const material = original.text.split('\n')
    const ids = citedLines(lines, material, /^(?:inputs|outputs|expected)\//.test(String(source)))
    if (ids && typeof source === 'string') {
      const first = ids[0] ?? 1, last = ids.at(-1) ?? material.length
      return { text: material.slice(first - 1, last).join('\n'), location: { source, first, last } }
    }
  }
  function addReference(id: string, text: string) {
    const source = 'research/' + id
    const previous = originals.get(source)
    if (previous && previous.text !== text) throw new SubmissionIssue('研究资料的版本有变化，请重新核对。')
    if (!previous) add(source, 'rule', text)
    return { source, text: numbered(text) }
  }
  return { sources, quote, addReference }
}

// Only the private draft may retain these quotes. Never echo them in errors,
// public reasons, or feedback to the input writer.
export function reviewIssues<K extends string>(
  result: Record<string, unknown>,
  keys: K[],
  quote: ReturnType<typeof reviewSources>['quote'],
): (Counterexample & { dimension: K })[] {
  if (!Array.isArray(result.issues))
    throw new ReviewIssue('请列出已核实的问题，无问题填 []。', { path: 'issues', code: 'decision' })
  return result.issues.map((value, i) => {
    const path = 'issues.' + i + '.'
    const dimension = keys.find((key) => key === (value?.dimension === undefined ? 'other' : value.dimension))
    if (!dimension || !value || typeof value !== 'object')
      throw new ReviewIssue('请选择对应的问题类别。', { code: 'dimension', path: path + 'dimension', allowed: keys })
    const basis = quote(value.basis, dimension === 'other' ? ['rule', 'input', 'previous'] :
      ['rule', dimension === 'independence' ? 'previous' : 'input'])
    const excerpt = quote(
      value.excerpt,
      dimension === 'answer'
        ? ['answer']
        : dimension === 'format' || dimension === 'evidence' || dimension === 'other'
          ? ['input', 'answer']
          : ['input'],
    )
    const { conflict, clarify, blindCheck } = value
    if (!basis || !excerpt || typeof conflict !== 'string' || !conflict.trim())
      throw new ReviewIssue('验题结论缺少对应的可核实反例，请核对来源、行号和具体分歧。', {
        code: 'counterexample', path: path + (!basis ? 'basis' : !excerpt ? 'excerpt' : 'conflict'),
      })
    if (clarify !== undefined && typeof clarify !== 'boolean')
      throw new ReviewIssue('clarify 应为布尔值。', { code: 'decision', path: path + 'clarify' })
    if (blindCheck !== undefined && (typeof blindCheck !== 'boolean' || (blindCheck && dimension !== 'answer')))
      throw new ReviewIssue('仅参考答案争议可提出独立盲解。', { code: 'blind', path: path + 'blindCheck' })
    return {
      dimension, basis: basis.text, excerpt: excerpt.text, conflict,
      locations: { basis: basis.location, excerpt: excerpt.location },
      ...(clarify && { clarify }), ...(blindCheck && { blindCheck }),
    }
  })
}

// The reviewer names each checked condition once. All coverage projections,
// digests and control positions are produced on the host.
export function coverageFields(requirements: string[] | undefined, check: Check, scope: ReviewScope) {
  const limits = scopeFields(requirements)
  if (!requirements?.length) return limits
  const allowed = ['prompt', ...Object.keys(check.fileTask?.inputs ?? {}).map((path) => 'inputs/' + path)]
  if (check.fileTask?.service) allowed.push('service')
  return {
    ...limits,
    origins: {
      ...rows({
        requirement: { type: 'integer', minimum: 1, maximum: requirements.length },
        method: { type: 'string', enum: ['original', 'derived', 'reused', 'unknown'] },
      }, {
        records: {
          ...rows({}, {
            // Validate identity and bounds after retaining the submission so
            // a mistyped source does not discard a complete reviewed answer.
            source: { type: 'string', examples: allowed, description: '限本题 prompt、inputs/路径 或 service。' },
            lines: { type: 'array', items: { type: 'integer' } },
            quote: { type: 'string', minLength: 1 },
          }),
          description: '引用真正区分行为的输入。填 source 和一基行号 lines，也可只填能唯一定位的短原文 quote。相同来源自动合并。二进制只填 source，仅核实字节数和摘要。' +
            (check.fileTask?.environment ? '环境题须明确引用支持本项的实际输入。环境名称、配置说明及无关的新记录无法证明独立性。' : '纯文字单行可省略。'),
        },
        transformation: { type: 'string', minLength: 1, description: '仅 derived 可填。说明顺序、组合或关联如何变化，为什么本项可独立验证。仅复用旧材料不得填写。' },
        independent: { type: 'boolean', description: '本题不能独立证明此项时填 false，固定交付要求同样适用。' },
        novel: { type: 'boolean', description: '仅当实际检验了新分支、边界或组合时填 true。' },
        ...(scope.fixedRequirements?.length && {
          delivery: {
            type: 'string', minLength: 1,
            description: '只对 fixedRequirements 指定能直接判定该要求的交付判项 ID。清单核对用 @delivery。整份文件核对可用实际生效的 @file:交付路径。若该路径改由显式判项核对，请用 criterionBindings。文件中的局部规则需单独指定判项。' +
              (hasServiceChecks(check.fileTask?.service) ? '服务操作的整体检查用 @service，不能由此推断单个操作。' : '') +
              (check.fileTask?.environment ? '组件验收用 @environment:组件编号。仅在核对整个任务环境时用 @environment。每个判项只能绑定一项要求，不能由此推断单个操作或文件内容。' : ''),
          },
        }),
      }),
      description: '只列实际检验且有用户依据的要求，requirement 为 requirements 的一基序号，每项一次，无覆盖或退回题稿用 []。能独立检验的新材料选 original，从旧材料变换选 derived，复用选 reused，来源未核实选 unknown。不能用表头或无关新记录代替。',
    },
    contrasts: contrastsField(check),
  }
}

// Parse declared origin provenance on the current check's inputs (Plan §3.1:
// no line-multiset guessing against previous cases).
function originSources(check: Check): Map<string, { text: string; binary?: boolean }> {
  const map = new Map<string, { text: string; binary?: boolean }>()
  map.set('prompt', { text: check.prompt })
  if (check.fileTask) {
    for (const [name, value] of Object.entries(check.fileTask.inputs)) {
      const binary = check.fileTask.encodings?.[name] === 'base64'
      map.set('inputs/' + name, { text: value, binary })
    }
    if (check.fileTask.service) {
      map.set('service', { text: serviceLines(check.fileTask.service) })
    }
  }
  return map
}

function locateQuote(
  quote: string,
  sources: Map<string, { text: string; binary?: boolean }>,
  preferredSource?: string,
): { source: string; lines: number[] } | undefined {
  const needle = quote.replaceAll('\r\n', '\n')
  if (!needle) return undefined
  const candidates = preferredSource
    ? (sources.has(preferredSource) ? [[preferredSource, sources.get(preferredSource)!] as const] : [])
    : [...sources.entries()].filter(([, entry]) => !entry.binary)
  const hits: { source: string; lines: number[] }[] = []
  for (const [source, entry] of candidates) {
    if (entry.binary) continue
    const normalized = entry.text.replaceAll('\r\n', '\n')
    const firstIdx = normalized.indexOf(needle)
    if (firstIdx < 0) continue
    if (normalized.indexOf(needle, firstIdx + 1) >= 0) return undefined
    const startLine = normalized.slice(0, firstIdx).split('\n').length
    const span = needle.split('\n').length
    const lines = Array.from({ length: span }, (_, offset) => startLine + offset)
    hits.push({ source, lines })
    if (hits.length > 1) return undefined
  }
  return hits.length === 1 ? hits[0] : undefined
}

function parseOrigin(
  requirement: string,
  raw: Record<string, unknown> | undefined,
  path: string,
  check: Check,
  environment?: TaskEnvironmentInfo,
): RequirementOrigin {
  const method = raw?.method ?? 'unknown'
  if (method !== 'original' && method !== 'derived' && method !== 'reused' && method !== 'unknown')
    throw new ReviewIssue('请注明输入材料的来源类别。', {
      code: 'method', path: path + '.method', allowed: ['original', 'derived', 'reused', 'unknown'],
    })
  const delivery = raw?.delivery
  if (delivery !== undefined && (typeof delivery !== 'string' || !delivery.trim()))
    throw new ReviewIssue('固定约束须引用非空的交付判项编号。', { code: 'delivery', path: path + '.delivery' })
  if (delivery?.startsWith('@environment')) {
    const issue = { code: 'delivery', path: path + '.delivery' }
    if (!check.fileTask?.environment) throw new ReviewIssue('本题没有可核对的任务环境。', issue)
    const target = hostMethod(delivery)
    if (!isEnvironmentMethod(delivery) || ('component' in target &&
        !(environment ?? environmentContext(check.fileTask.environment).environment)?.components.some(c => c.id === target.component)))
      throw new ReviewIssue('请绑定所选任务环境中的组件编号。', issue)
  }
  const refs = raw?.records ?? []
  if (!Array.isArray(refs))
    throw new ReviewIssue('请列出支持本项的输入记录。', { code: 'records', path: path + '.records' })
  const sources = originSources(check)
  const allowedSources = [...sources.keys()]
  const merged = new Map<string, { lines: Set<number>; binary?: ReturnType<typeof binaryDescription> }>()
  for (const [i, ref] of refs.entries()) {
    const recPath = path + '.records.' + i
    if (!ref || typeof ref !== 'object' || Array.isArray(ref))
      throw new ReviewIssue('请提供有效的输入记录引用。', { code: 'records', path: recPath })
    const rawSource = (ref as { source?: unknown }).source
    const rawLines = (ref as { lines?: unknown }).lines
    const rawQuote = (ref as { quote?: unknown }).quote
    let source: string | undefined
    let resolvedLines: number[] | undefined
    if (rawSource !== undefined) {
      if (typeof rawSource !== 'string' || !sources.has(rawSource))
        throw new ReviewIssue('来源只接受当前题面、输入文件和服务数据。', {
          code: 'source', path: recPath + '.source', allowed: allowedSources,
        })
      source = rawSource
    }
    if (rawQuote !== undefined) {
      if (typeof rawQuote !== 'string' || !rawQuote.trim())
        throw new ReviewIssue('quote 需要能定位的原文。', { code: 'quote', path: recPath + '.quote' })
      const located = locateQuote(rawQuote, sources, source)
      if (!located)
        throw new ReviewIssue('无法在当前输入中唯一定位该摘录，请改用来源和行号或提供更具体的原文。', {
          code: 'quote', path: recPath + '.quote',
        })
      source = located.source
      resolvedLines = located.lines
    }
    if (!source)
      throw new ReviewIssue('请指明来源或提供能唯一定位的输入原文。', {
        code: 'source', path: recPath + '.source', allowed: allowedSources,
      })
    const entry = sources.get(source)!
    if (entry.binary) {
      if (rawLines !== undefined)
        throw new ReviewIssue('二进制附件只能引用原文件，不能用行号证明内容。', { code: 'lines', path: recPath + '.lines' })
      merged.set(source, { lines: new Set(), binary: binaryDescription(entry.text) })
      continue
    }
    const material = entry.text.replaceAll('\r\n', '\n').split('\n')
    if (rawLines !== undefined) {
      const checked = citedLines(rawLines, material, source.startsWith('inputs/'))
      if (!checked || resolvedLines?.some(line => !checked.includes(line)))
        throw new ReviewIssue('请核对输入行号范围。', { code: 'lines', path: recPath + '.lines' })
      resolvedLines = checked
    }
    const bucket = merged.get(source) ?? { lines: new Set<number>() }
    for (const line of resolvedLines ?? []) bucket.lines.add(line)
    merged.set(source, bucket)
  }
  const records: RequirementOrigin['records'] = []
  for (const [source, bucket] of merged.entries()) {
    const entry = sources.get(source)!
    if (bucket.binary) {
      const { sha256, ...binary } = bucket.binary
      records.push({ source, lines: [], digest: sha256, binary })
      continue
    }
    const lines = [...bucket.lines].sort((a, b) => a - b)
    const material = entry.text.replaceAll('\r\n', '\n').split('\n')
    const selected = lines.length ? lines.map((n) => material[n - 1] ?? '').join('\n') : entry.text
    records.push({ source, lines, digest: hash('sha256', JSON.stringify([source, selected])) })
  }
  if (!records.length && !check.fileTask && !check.prompt.includes('\n')) {
    records.push({ source: 'prompt', lines: [1], digest: hash('sha256', JSON.stringify(['prompt', check.prompt])) })
  } else if (!records.length && method === 'original') {
    records.push({ source: 'prompt', lines: [], digest: hash('sha256', JSON.stringify(['prompt', check.prompt])) })
  }
  const transformation = raw?.transformation
  if (transformation !== undefined && (method !== 'derived' || typeof transformation !== 'string' || !transformation.trim()))
    throw new ReviewIssue('说明衍生材料中实际影响结果的变化。', { code: 'method', path: path + '.transformation' })
  return {
    requirement,
    method: records.some(r => r.binary) ? 'unknown' : method,
    records,
    ...(delivery && { delivery }),
    ...(raw?.independent === false && { independent: false as const }),
    ...(transformation && { transformation }),
  }
}

// The reviewer chooses the comparison. A quotation, when included, must
// point to a user source and cannot be inferred from the proposed answer.
export function literalCitation(value: unknown, goal: string, reference?: string) {
  if (value === undefined) return {}
  if (validQuote(goal, value) || validQuote(reference, value)) return { literalBasis: value }
  throw new ReviewIssue('literalBasis 须引用用户目标或参考资料原文。无需引文时省略该项。', {
    code: 'citation', path: 'literalBasis',
  })
}

export function reviewedCoverage(
  result: Record<string, unknown>,
  requirements: string[] | undefined,
  scope: ReviewScope & { goal: string; environment?: TaskEnvironmentInfo },
  check: Check,
) {
  const limits = checkedLimits(result, scope.goal, requirements)
  if (!requirements?.length) return limits
  const raw = result.origins ?? []
  if (!Array.isArray(raw))
    throw new ReviewIssue('请按条件列出材料来源。', { code: 'origins', path: 'origins' })
  const byId = new Map<number, number>()
  for (const [i, item] of raw.entries()) {
    const id = item?.requirement
    if (!Number.isSafeInteger(id) || id < 1 || id > requirements.length || byId.has(id))
      throw new ReviewIssue('每个来源须对应本题实际覆盖的不同要求编号。', {
        code: 'requirement', path: 'origins.' + i + '.requirement',
        ...(byId.has(id) && { relatedPath: 'origins.' + byId.get(id) + '.requirement' }),
      })
    byId.set(id, i)
  }
  const ids = [...byId.keys()]
  const overlap = Array.isArray(result.issues) && result.issues.some(issue => issue.dimension === 'independence')
  const independent = ids.filter((id) => !overlap && raw[byId.get(id)!].independent !== false)
  const novel = ids.filter((id) => raw[byId.get(id)!].novel === true)
  const origins = ids.map((id) => {
    const i = byId.get(id)!
    const path = 'origins.' + i
    const entry = raw[i]
    if (entry?.delivery !== undefined && !scope.fixedRequirements?.includes(id))
      throw new ReviewIssue('只有事先登记的固定约束可以关联交付判项。', { code: 'fixed', path: path + '.delivery' })
    return parseOrigin(requirements[id - 1], entry, path, check, scope.environment)
  })
  const seen = new Set<string>()
  for (const [index, { delivery }] of origins.entries()) {
    if (!isEnvironmentMethod(delivery)) continue
    if (seen.has(delivery)) throw new ReviewIssue('同一环境判项不能分别判定多项要求，请按组件逐项绑定。', {
      code: 'delivery', path: 'origins.' + index + '.delivery',
    })
    seen.add(delivery)
  }
  attachContrasts(result, check, requirements, origins)
  const fresh = new Set(origins
    .filter((o) => o.method === 'original' || (o.method === 'derived' && o.transformation))
    .map((o) => o.requirement))
  return {
    ...limits,
    origins,
    covers: ids.map((i) => requirements[i - 1]),
    independentCoverage: independent.map((i) => requirements[i - 1]).filter((r) => fresh.has(r)),
    novelCoverage: novel.map((i) => requirements[i - 1]),
  }
}
