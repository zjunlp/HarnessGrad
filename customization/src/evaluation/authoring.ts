import { binaryDescription } from '../binary-evidence.ts'
import type { Check } from '../../contract.ts'
import { SubmissionIssue } from '../planner.ts'
import { bindScoring, controlMethods, readControls, readScoring, validateControls, validateScoringIntent } from './plan.ts'
import type { ScoringPlan } from './types.ts'

const string = { type: 'string' }
const text = { ...string, minLength: 1 }
const number = { type: 'number' }
const tolerance = { ...number, minimum: 0 }
const choices = (...values: string[]) => ({ type: 'string', enum: values })
const dictionary = (value: object) => ({ type: 'object', additionalProperties: value })

export const controlSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'expected'],
  properties: {
    name: text,
    output: string,
    artifacts: dictionary(string),
    serviceCalls: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['method', 'path', 'status'],
        properties: { method: text, path: text, status: { type: 'integer', enum: [200, 409] } } },
    },
    executions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'status'],
        properties: {
          kind: choices('python', 'node', 'mcp'),
          status: choices('succeeded', 'failed', 'unknown'),
        },
      },
    },
    expected: dictionary(choices('pass', 'fail', 'uncertain', 'clarify', 'not_applicable')),
    values: dictionary(number),
  },
}

const criterion = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'requirement', 'kind'],
  properties: {
    id: text,
    requirement: text,
    kind: choices('text', 'bytes', 'csv', 'json', 'model', 'python'),
    path: { ...text, description: '指定单独核对内容的交付文件。省略时普通判项核对正文，python 可核对任务或联合关系。' },
    contextFiles: {
      type: 'array', minItems: 1, items: text,
      description: '仅 model 可用。联合核对时需读取的其他文本交付路径。不能代替对该路径本身的内容检查。',
    },
    requiredFiles: { type: 'array', minItems: 1, items: text, description: '本项依赖的交付文件。可读取或依赖某文件不代表核对了其内容。' },
    expected: {
      ...string,
      description: '本项预期文本。json 须传 JSON 原文字符串，保留数字原文。python 省略。',
    },
    key: text,
    absoluteTolerance: tolerance,
    relativeTolerance: tolerance,
    script: text,
    modules: dictionary(text),
    params: { type: 'object' },
    trace: { type: 'boolean' },
    serviceTrace: { type: 'boolean' },
    metric: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'unit', 'direction'],
      properties: { name: text, unit: text, direction: choices('higher', 'lower') },
    },
  },
}
const controls = { type: 'array', minItems: 1, items: controlSchema }
export const scoringSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['criteria'],
  properties: {
    criteria: { type: 'array', minItems: 1, items: criterion },
    scripts: dictionary(text),
    tests: controls,
  },
}

export const answerFields = {
  expected: { type: 'string', description: '仅用于预期答复正文。使用 scoring 或不核对正文时省略。' },
  match: { type: 'string', enum: ['rubric', 'exact'], description: '仅修饰 expected，逐字正文才用 exact。' },
  scoring: scoringSchema,
}

export const scoringInstructions = `可选 scoring 是两版共用的正式评分方案。简单任务可沿用内置判分。若整题比对会漏掉错误、误伤等价答案或混淆多项要求，按需组合方法。先依据用户规则逐项推导预期，覆盖全部输入，核对遗漏、重复和不应出现的结果。不得用候选实现、参考的偶然写法或自定阈值作标准。
顶层 expected 仅用于预期答复正文，match=exact 仅修饰逐字正文。用 scoring 时省略这两个字段，把要求和预期写到各判项中，背景资料按授权另附。
有交付文件且检查正文时，reply 须明确为 required 或 optional。可选正文缺席时正文项不适用，forbidden 不能核对正文。仅交付文件时不必提供正文判据。
outputMode=open 收取实际文件。没有命名约定时，按需用无 path 的 python 判项读取 answer["artifacts"]，或先观察再用实际路径补判。不要凭文件名与隐藏参考不同判为缺交。
文件参考 outputs 触发实际比较，允许多种答案时可用同路径判项替代默认比较。明确只查交付的路径可列入 presenceOnly，允许另查联合关系。不得抵消已有参考、文件判项或固定比较规则。缺少依据的路径保留未核。
criteria 逐条写稳定且唯一的 id、关联的 requirement 和 kind。requirement 优先照录 requirements 中已声明的完整标题。也可引用明确给出的要求编号，如公开约定 R1 或验收条件 C1。不要从列表顺序猜测编号。同次拟定 protocol 时，按不重复的要求依次编号 R1、R2 等。一个要求可以拆成多个判据。只列本题实测项，保证每个声称覆盖的要求都有对应判据。
除 python 外每项须声明 expected，内容填写文本。json 须传 JSON 原文字符串，不要先解析再转回文本。普通判项默认核对正文，文件判项用 path 指明路径。requiredFiles 声明本项依赖且可读取的交付文件。text 只用于明确规定的逐字结果，bytes 仅用于声明为 base64 的二进制文件。csv、json 比较结构化结果，仅按用户约定使用唯一 key 或数字容差 absoluteTolerance、relativeTolerance。
model 核对开放性要求，写清针对当前目标的具体可证伪依据。阅卷人可见题面、输入附件（二进制仅元数据）、交付清单和目标原文，不见服务配置或操作记录。需联合核对其他文件的内容时，在 contextFiles 仅列有关的其他文本交付路径。可读、依赖或列入清单都不能证明已核对该文件内容。可直接计算的跨文件关系优先用 python。
当这些方法不足以可靠判定时，可选 python，以 script 引用 scripts 中同名源码，省略 expected。无 path 的脚本可检查任务或联合关系，不自动要求正文。检查某个文件内容时填 path。写纯函数 def grade(task, answer, params)，仅用标准库，禁止网络、外部程序及读写文件。task 含 prompt、inputs、本次须判的 id 数组 criteria，answer 含 output、artifacts、extraArtifactCount，二进制内容为 bytes。仅用户要求过程证据时设 trace=true，可读匿名 executions 的 kind 和 status。空列表只说明未观察到调用，不能断言未使用工具。核对本地任务服务与交付物的关联时，python 可设 serviceTrace=true，读取 answer.service 的 initial、state 和有序 calls（method、path、status、from、to，无状态时省略状态字段）。评分样例填 serviceCalls 数组，每项只填 method、path 和 status（成功 200 或状态冲突 409），转换由系统重放。params 为指定的 JSON 对象，默认 {}。从输入重算，不要绑定特定案例、身份或测试数据。若提供 reusableScoring，核对适用条件后可按 script 名复用原脚本，不重复抄写源码。仍须为本题填写完整判项、参数和预期。
已有纯 Python 评测模块时，可在该项的 modules 中按英文标识符提供独立源码，主脚本通过 evaluators['inventory'] 等名称调用。复用同一脚本且保留判项 id 时会一并复用该项的模块。
按 task["criteria"] 返回以 id 为键的字典，每值含 status、简短非空 reason 和 evidence 字符串。status 只能用 pass、fail、uncertain、clarify、not_applicable。仅确有量化意义时声明 metric，此时 pass 或 fail 还需给有限数值 value。可用 tests 提交模拟交付，expected 按 id 声明预期状态，values 可写预期指标。`

const reviewScoringInstructions = `先从原始数据与用户规则独立推导结果，再核对参考和拟用的 proposedScoring。仅有候选自身的计算值时只能说明一致性，相关判项标为非独立。共用文件读写工具不等于共用业务判据。判项的 expectedSource 指向 sources 中带行号的判据原文。检查是否有漏判、误判、越权加严或放宽限制。若方案适用，省略 scoring。对自拟题可在 scoring 提交完整的替代方案，保留所有适用要求并标明实际关联，不能修改用户指定的交付或比对规则。若参考有错，按 answer 提交具体反例，不得靠换判法让错误参考通过。原始规则存在影响结论的歧义时按 evidence 处理。
通过验题时，有 contrasts.changes 的内置文件任务优先只给错误推导和文件修改，程序生成用例并运行检查。其他情况可在 controls 独立设计评分检查。脚本或样例通过仅说明所查内容，能否检验用户要求需对照原件与实际判据判断。按需构造等价正确表达和外观合理但有实质错误的完整交付，遗漏、重复等错误应能分别识别。不要只靠空答、缺文件或解析失败来验证业务规则。一次用例可检验多项，其他正确项不连带判错。name 简述检验点和改变的事实，output 或 artifacts 放实际模拟交付，expected 按判据 id 指定预期状态。无显式方案时内置分项按确认覆盖的要求顺序用 Q1、Q2 等，整题、逐字和文件汇总用 Q1。内置单文件用 @file:交付路径，清单及正文交付约束用 @delivery。同一错误造成的多文件变化可联合检验，单项归因则仅改变目标文件。清单或汇总失败不能代替单项内容被检出。`

export interface CriterionBinding {
  id: string
  requirement: string
}

const bindingInstructions = `有评分方案时核对最终方案每个判项实际能检验的结果。在 criterionBindings 中为每个明确归属的判项各提供一次 id 和 requirement。requirement 是本次 requirements 列表中的一基序号，必须属于 origins 列出的要求。可将多个判项归到同一要求，但不得用一项覆盖多个要求，也不能凭排列顺序、编号相似或措辞接近认定语义一致。省略无法可靠对应的判项，不影响其他要求。多个判项合起来才能证明同一要求时，必须全部确认才列入。`

export function scoringReview(check: Check, userProvided?: boolean, requirements?: string[]) {
  const plan = check.scoring
  const bind = (plan || !userProvided) && requirements?.length
  return {
    instructions: (userProvided ? '用户给定的评分规则与原文不可改写。' : scoringInstructions + '\n') +
      reviewScoringInstructions + (bind ? '\n' + bindingInstructions : ''),
    // Keep the author's tests out of the conversation that supplies independent controls.
    context: plan ? {
      proposedScoring: {
        criteria: plan.criteria.map(({ expected, ...c }, i) => expected === undefined
          ? c : c.kind === 'bytes' ? { ...c, expected: binaryDescription(expected) }
            : { ...c, expectedSource: 'expected/' + (i + 1) }),
        scripts: plan.scripts,
      },
    } : {},
    fields: {
      ...(!userProvided && { scoring: scoringSchema }),
      controls,
      ...(bind && {
        criterionBindings: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'requirement'],
            additionalProperties: false,
            properties: {
              id: text,
              requirement: { type: 'integer', minimum: 1, maximum: requirements.length },
            },
          },
        },
      }),
    },
  }
}

export function reviewedScoring(
  result: Record<string, unknown>,
  check: Check,
  userProvided?: boolean,
  requirements?: string[],
  covers?: string[],
) {
  if (userProvided && result.scoring !== undefined)
    throw new SubmissionIssue('验题不能替换用户给出的评分方式。')
  let scoring: ScoringPlan | undefined
  if (result.scoring !== undefined) {
    const proposed = authoredScoring(result.scoring, check.scoring)
    validateScoringIntent({ fileTask: check.fileTask, scoring: proposed })
    scoring = bindScoring({ fileTask: check.fileTask, scoring: proposed })
  }
  const plan = scoring ?? check.scoring
  const controls = result.controls === undefined ? undefined : readControls(result.controls)
  if (plan) validateControls(controlMethods({ ...check, scoring: plan }), [...(plan.tests ?? []), ...(controls ?? [])])
  const bindings = result.criterionBindings
  let criterionBindings: CriterionBinding[] | undefined
  if (bindings !== undefined) {
    if (!plan || !requirements?.length) throw new SubmissionIssue('criterionBindings 需要明确的评分方案和要求列表。')
    if (!Array.isArray(bindings)) throw new SubmissionIssue('criterionBindings 应为数组。')
    const validIds = new Set(plan.criteria.map((c) => c.id))
    const seen = new Set<string>()
    criterionBindings = bindings.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        throw new SubmissionIssue('criterionBindings 各项须包含 id 和 requirement。')
      const { id, requirement } = item as { id?: unknown; requirement?: unknown }
      if (typeof id !== 'string' || !validIds.has(id) || seen.has(id))
        throw new SubmissionIssue('criterionBindings 包含未知或重复的判项 id。')
      seen.add(id)
      const resolved =
        typeof requirement === 'number' && Number.isInteger(requirement) && requirements
          ? requirements[requirement - 1]
          : typeof requirement === 'string'
            ? requirement
            : undefined
      if (!resolved || !covers?.includes(resolved))
        throw new SubmissionIssue('criterionBindings 的 requirement 须属于已确认覆盖的要求。')
      return { id, requirement: resolved }
    })
  }
  return {
    ...(scoring && { scoring }),
    ...(controls && { controls }),
    ...(criterionBindings !== undefined && { criterionBindings }),
  }
}

// A new answer may reuse the method, never the previous answer or its test cases.
export function scoringContext(input: { requirements?: string[]; reusableScoring?: ScoringPlan }) {
  const { requirements, reusableScoring: prior } = input
  return {
    ...(requirements?.length && { requirements }),
    ...(prior && {
      reusableScoring: {
        criteria: prior.criteria.map(({ expected: _, params: __, ...method }) => method),
        scripts: prior.scripts,
      },
    }),
  }
}

// Resolve only explicitly referenced scripts. No implicit reuse of criteria,
// expected values, parameters or controls from another task.
export function authoredScoring(value: unknown, prior?: ScoringPlan) {
  if (!prior?.scripts || !value || typeof value !== 'object' || Array.isArray(value)) return readScoring(value)
  const { criteria, scripts } = value as Partial<ScoringPlan>
  if (
    !Array.isArray(criteria) ||
    (scripts !== undefined && (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)))
  )
    return readScoring(value)
  const reusable = new Map(prior.criteria.map((item) => [item.id, item]))
  const sources = prior.scripts
  const inherited = new Map<string, string>()
  const resolved = criteria.map((item) => {
    const script = item?.script
    if (
      item?.kind !== 'python' ||
      typeof script !== 'string' ||
      !Object.hasOwn(sources, script) ||
      (scripts && Object.hasOwn(scripts, script))
    )
      return item
    inherited.set(script, sources[script])
    const prior = reusable.get(item.id)
    return prior?.script === script && prior.modules && item.modules === undefined
      ? { ...item, modules: prior.modules }
      : item
  })
  const plan = readScoring(inherited.size
    ? { ...value, criteria: resolved, scripts: { ...Object.fromEntries(inherited), ...scripts } }
    : value)
  for (const [name, ref] of Object.entries(prior.scriptRefs ?? {}))
    if (inherited.has(name)) (plan.scriptRefs ??= {})[name] = { ...ref }
  return plan
}
