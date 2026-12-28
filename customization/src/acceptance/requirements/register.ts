import { isDeepStrictEqual } from 'node:util'
import type { RequirementLink, Run } from '../../../contract.ts'
import type { AcceptanceCondition, AcceptanceSpace } from '../../acceptance-contract.ts'
import { isRootDevelopmentRevoked } from '../../controls.ts'
import { requirementMessage } from '../../conversation.ts'
import { authoritySchema, extractPassage, passageSchema, quoteLocation, requirementLink, validQuote } from '../../protocol.ts'
import { CheckIssue } from '../../trials.ts'

export const requirementFields = {
  messageId: {
    type: 'string', minLength: 1,
    description: '引用当前用户补充或更正时传该条消息编号。此时 goal 的原文和行号指向该消息 text。只将明确要求列为必检，保留问题与背景。',
  },
  dailyRequest: {
    type: 'string', minLength: 1,
    description: '仅 behavior。专门核实日常请求能否触发工作时填写用户指定的日常原话，不可要求其他业务条件都使用同一句话。',
  },
  passages: {
    type: 'array', items: passageSchema, minItems: 1, uniqueItems: true,
    description: '按行定位用户要求及关联前提，可跨段。首段是主引文。涉及资料条款时首段选 reference。可同时用 requirement 转述要核查的要求。',
  },
  authorityLines: authoritySchema,
  sameInputAs: {
    type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, uniqueItems: true,
    description: '仅当用户要求的行为本身必须与其他行为同时发生，列出需在同一次作答实测的已登记行为条件编号。',
  },
  scope: {
    type: 'string',
    enum: ['required', 'preference', 'permission', 'context', 'diagnostic'],
    description: '按原文区分必要要求、用户偏好、允许的选择、背景和验收建议。只有源于用户原文的 required 登记为条件，须填写 kind 和 method。',
  },
  origin: {
    type: 'string',
    enum: ['user', 'agent'],
    description: '默认 user（引自用户要求或授权资料，转述请附 passages）。agent 自拟的核查条件填 agent，仅记入诊断与说明，不扩大用户硬性要求。',
  },
  artifactScope: {
    type: 'string',
    enum: ['required', 'new', 'delivered', 'implementation', 'internal'],
    description: '仅 artifact。必交物件、仅新增或修改、仅实际安装的组件、无条件的组件实现约束、底座内部或临时代码。',
  },
  applicability: {
    type: 'string', minLength: 1,
    description: '逐字引用用户限定适用对象或触发条件的原文，保留前提。不要根据选版结果补写限制。',
  },
}

export const requirementInstructions = `按完整原文填写 scope。required 是用户明确要求的结果或限制，preference 是尽量满足的偏好，permission 是允许的做法或取舍，context 是背景，diagnostic 是你补充的建议。后四类不参与判分或阻塞验收。同一句有不同约束时分开记录，不可截掉前提。条件式硬要求仍是 required。不得因工具看不到就把硬要求降为偏好，也不得因用户允许某做法就要求必须采用。
优先用 passages 选择原文行号。资料授权可用 authorityLines 选择 goal 行号。登记后独立核对 preflight 中的原文上下文，确认否定、前提、例外和授权范围。引文能在原文定位不代表理解正确。对照全部用户目标检查漏项，发现疑义时说明影响。
用户明确要求多种行为同时发生时，登记对应行为条件并在联合要求用 sameInputAs 列出有关的已登记条件。只想合并测试时不填。仅用户要求同题稳定性才用 verification=stability。
先看 capabilities，按要求的对象选证据。每条硬要求用 method 说明什么事实能证实或推翻它，有限定时用 applicability 引用原话。artifact 必须注明 artifactScope。要求一定交付组件用 required。仅约束本次新增或修改时用 new。只约束实际安装组件，且允许不安装时用 delivered，含沿用的组件。无条件约束组件的实现用 implementation。只有原文明示要审查底座内部或临时程序实现才用 internal。不要把对输出普适性的要求扩大为审计不可见的代码，也不要把明确的实现限制缩减为测输出。行为要求用独立的变换输入检验，观察到的执行过程用 execution。明确要求两者时分别核对。
查看 preflight 确认检查途径与盲区。准备时不假设会交付什么。锁版后用 inspect_component 关联 conditionIds 读取清单，清单未知不能当空。必交物件确知缺失应报告 failed。仅当清单证实未触发适用前提时，才能引用清单及原文提交 not_applicable 并说明原因。适用时逐一审查有关文件并说明范围。清单、答对题目、命令摘要均不能证明代码细节。缺证保留 unverified 并说明缺口，只有需要用户裁定规则时才用 clarify。`

export function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new CheckIssue('请补充非空文字。')
  return value.trim()
}
export const conditionKinds = ['behavior', 'source', 'artifact', 'execution', 'research']

function citation(run: Run, item: Record<string, unknown>, required: boolean) {
  const message = requirementMessage(run, item.messageId)
  if (item.messageId !== undefined && !message) throw new CheckIssue('请引用本版本截止前已送达的用户消息。')
  const goal = message?.text ?? run.goal
  const passages: NonNullable<RequirementLink['passages']> = []
  let primary: string | undefined
  const refAvailable = !isRootDevelopmentRevoked(run) ? run.reference : undefined
  if (item.passages !== undefined) {
    if (!Array.isArray(item.passages) || !item.passages.length)
      throw new CheckIssue('passages 若提供须为非空数组。')
    for (const entry of item.passages) {
      const source = entry?.source
      if (source !== 'goal' && source !== 'reference') throw new CheckIssue('要求出处只接受 goal 或 reference。')
      const selected = extractPassage(source === 'goal' ? goal : refAvailable, entry)
      if (!selected) throw new CheckIssue('passages 指向的来源不可用或行号越界。')
      const { first, last, quote } = selected
      if (!passages.some(p => p.source === source && p.first === first && p.last === last))
        passages.push({ source, first, last })
      primary ??= quote
    }
  }
  const source = item.source === undefined ? passages[0]?.source ?? 'goal' : item.source
  if (source !== 'goal' && source !== 'reference') throw new CheckIssue('要求出处只接受 goal 或 reference。')
  if ((passages.length && passages[0].source !== source) ||
      (source !== 'reference' && passages.some(p => p.source === 'reference')))
    throw new CheckIssue('引用资料条款时首段请用 reference，并核对授权。所选 source 须与首段一致。')
  const requirement = typeof item.requirement === 'string' && item.requirement.trim() ? item.requirement.trim() : primary
  if (!requirement) throw new CheckIssue('请提供要求内容 requirement 或有效的 passages。')
  const original = source === 'goal' ? goal : refAvailable
  if (!original)
    throw new CheckIssue(source === 'reference' ? '所引用的参考资料不存在或已被撤权。' : '请提供有效的要求内容。')
  // A paraphrase can accompany any cited passage. Mere assertion cannot
  // create a binding user instruction without an identifiable source.
  const grounded = !!primary || validQuote(original, requirement)
  if (!passages.length) {
    const lines = quoteLocation(original, requirement)
    if (lines) passages.push({ source, ...lines })
  }
  const lines = item.authorityLines !== undefined ? extractPassage(goal, item.authorityLines) : undefined
  if (item.authorityLines !== undefined && !lines) throw new CheckIssue('authorityLines 的授权原文行号无效。')
  const authority = typeof item.authorityQuote === 'string' && item.authorityQuote.trim()
    ? item.authorityQuote.trim()
    : lines?.quote
  if (source === 'reference' && (required || authority !== undefined) &&
      !validQuote(lines?.quote ?? goal, authority))
    throw new CheckIssue('引用资料条款时，authorityQuote 或 authorityLines 须说明 goal 中授权该资料的依据。仅供参考时请用 diagnostic。')
  if (source === 'goal' && authority !== undefined)
    throw new CheckIssue('只有引用用户指定资料时才需填写 authorityQuote 或 authorityLines。')
  const authorityQuote = typeof authority === 'string' ? authority.trim() : undefined
  const authorityLines = lines ? { first: lines.first, last: lines.last } : authorityQuote ? quoteLocation(goal, authorityQuote) : undefined
  const link = {
    ...requirementLink({ goal: run.goal, reference: refAvailable }, source, primary ?? requirement, authorityQuote, message),
    ...(passages.length && { passages }),
    ...(authorityLines && { authorityLines }),
  }
  return { source, requirement, link, grounded, goal, original } as const
}

export function addConditions(run: Run, space: AcceptanceSpace, inputs: unknown) {
  if (!Array.isArray(inputs) || !inputs.length) throw new CheckIssue('请列出要验证的条件。')
  const next = [...space.conditions]
  const notes = [...space.notes]
  const considerations = [...(space.considerations ?? [])]
  const result = inputs.flatMap((item) => {
    const scope = item?.scope
    if (!requirementFields.scope.enum.includes(scope))
      throw new CheckIssue('请核对原文并明确填写 scope，区分要求、偏好、许可、背景与诊断建议。未分类的条目尚未登记。')
    const origin = item?.origin
    if (origin !== undefined && origin !== 'user' && origin !== 'agent')
      throw new CheckIssue('origin 仅支持 user 或 agent。')
    const description = text(item.description)
    const { source, requirement, link, grounded, goal, original } = citation(run, item, scope === 'required' && origin !== 'agent')
    if ((scope === 'required' || item.kind !== undefined) && !conditionKinds.includes(item.kind))
      throw new CheckIssue('请指定要核对的行为、来源、交付文件、答题执行或定制查阅记录。')
    const found = next.find(
      (c) => (c.source ?? 'goal') === source && c.messageId === link.messageId && (item.kind === undefined || c.kind === item.kind) &&
        c.requirement === requirement && c.description === description,
    )
    const joint: unknown = item.sameInputAs
    if (joint !== undefined &&
        (scope !== 'required' || origin === 'agent' || !grounded || item.kind !== 'behavior' ||
          !Array.isArray(joint) || !joint.length || new Set(joint).size !== joint.length ||
          joint.some(id => id === found?.id || !next.some(c => c.id === id && c.kind === 'behavior'))))
      throw new CheckIssue('sameInputAs 仅适用于用户要求的联合行为，请引用其他已登记的行为条件编号。')
    const sameInputAs = Array.isArray(joint) ? [...joint].sort() : undefined
    const selfAuthored = scope === 'required' && (origin === 'agent' || !grounded)
    if (scope !== 'required' || selfAuthored) {
      if (found) throw new CheckIssue('不能用非强制项替换已登记的验收条件。')
      const recordedScope = selfAuthored ? ('diagnostic' as const) : scope
      const method = item.method === undefined ? undefined : text(item.method)
      if (!considerations.some(c => c.scope === recordedScope && c.source === source && c.messageId === link.messageId &&
          c.requirement === requirement && c.description === description && c.kind === item.kind))
        considerations.push({
          registeredAt: Date.now(), scope: recordedScope, source, requirement, description, ...link,
          ...(item.kind && { kind: item.kind }), ...(method && { method }),
        })
      if (recordedScope === 'diagnostic') {
        const prefix = selfAuthored ? '仅供诊断（自拟条件，非用户明示硬要求）。' : '仅供诊断，不作为验收条件。'
        const note = prefix + description + (method ? '。' + method : '')
        if (!notes.includes(note)) notes.push(note)
      }
      return []
    }
    if (considerations.some(c => c.scope !== 'diagnostic' && c.source === source && c.messageId === link.messageId && c.requirement === requirement &&
        c.description === description && (!c.kind || c.kind === item.kind)))
      throw new CheckIssue('此项已记为非强制项。若原文另有硬要求，请单独引用并说明其约束。')
    if (item.method === undefined) throw new CheckIssue('硬要求请填写 method，说明可核验的依据。')
    const method = text(item.method)
    const dailyRequest = item.dailyRequest
    if (dailyRequest !== undefined) {
      const allowedDaily = [run.dailyRequest, ...(run.usageScenarios?.filter(s => s.source !== 'agent').map(s => s.request) ?? [])].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
      if (
        item.kind !== 'behavior' ||
        typeof dailyRequest !== 'string' ||
        !dailyRequest.trim() ||
        !allowedDaily.includes(dailyRequest) && !validQuote(goal, dailyRequest)
      )
        throw new CheckIssue('dailyRequest 仅适用于 behavior 条件，且须使用用户声明的日常请求原话。')
    }
    const verification = item.verification
    const artifactScope = item.artifactScope
    if (item.kind === 'artifact' && !artifactScope && !found)
      throw new CheckIssue('请用 artifactScope 指明交付要求的适用对象。')
    if (artifactScope !== undefined &&
        (item.kind !== 'artifact' || !requirementFields.artifactScope.enum.includes(artifactScope)))
      throw new CheckIssue('仅 artifact 条件可以指定实现适用范围 artifactScope。')
    const applicability = item.applicability === undefined ? undefined : text(item.applicability)
    if (applicability && !validQuote(original, applicability) && !validQuote(goal, applicability))
      throw new CheckIssue('applicability 须逐字引用本条件对应的用户原文。')
    if (verification !== undefined &&
        (item.kind !== 'behavior' || !['fixed', 'scenario', 'stability'].includes(verification)))
      throw new CheckIssue('行为条件可选固定约定、独立场景或同题稳定性。')
    if (found) {
      if (dailyRequest !== undefined && found.dailyRequest !== dailyRequest)
        throw new CheckIssue('不能更换该条件的日常请求。')
      if ((found.requirementVersion && found.requirementVersion !== link.requirementVersion) ||
          (found.passages && !isDeepStrictEqual(found.passages, link.passages)) ||
          (found.authorityLines && !isDeepStrictEqual(found.authorityLines, link.authorityLines)))
        throw new CheckIssue('已登记的条件不能更改原文位置或授权范围。')
      if ((artifactScope !== undefined && found.artifactScope !== artifactScope) ||
          (applicability !== undefined && found.applicability !== applicability))
        throw new CheckIssue('已登记的条件不能更改适用范围。')
      if (sameInputAs && !isDeepStrictEqual(found.sameInputAs, sameInputAs))
        throw new CheckIssue('已登记的联合行为要求不能更改。')
      if (verification !== undefined && (found.verification ?? 'scenario') !== verification)
        throw new CheckIssue('已登记的条件不能更改验证方式。')
      return found
    }
    const c: AcceptanceCondition = {
      id: 'C' + (next.length + 1), registeredAt: Date.now(),
      source,
      ...link,
      requirement,
      description,
      method,
      kind: item.kind,
      ...(dailyRequest && { dailyRequest }),
      ...(artifactScope && { artifactScope }),
      ...(applicability && { applicability }),
      ...(verification && { verification }),
      ...(sameInputAs && { sameInputAs }),
      status: 'missing',
    }
    next.push(c)
    return c
  })
  space.conditions = next
  if (considerations.length) space.considerations = considerations
  space.notes = notes
  return result
}
