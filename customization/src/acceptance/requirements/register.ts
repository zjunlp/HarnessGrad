import type { Run } from '../../../contract.ts'
import type { AcceptanceCondition, AcceptanceSpace } from '../../acceptance-contract.ts'
import { requirementLink, validQuote } from '../../protocol.ts'
import { CheckIssue } from '../../trials.ts'

export const requirementFields = {
  scope: {
    type: 'string',
    enum: ['required', 'preference', 'permission', 'context', 'diagnostic'],
    description: '按原文区分必要要求、用户偏好、允许的选择、背景和验收建议。只有 required 登记为条件，须填写 kind 和 method。',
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
先看 capabilities，按要求的对象选证据。每条硬要求用 method 说明什么事实能证实或推翻它，有限定时用 applicability 引用原话。artifact 必须注明 artifactScope。要求一定交付组件用 required。仅约束本次新增或修改时用 new。只约束实际安装组件，且允许不安装时用 delivered，含沿用的组件。无条件约束组件的实现用 implementation。只有原文明示要审查底座内部或临时程序实现才用 internal。不要把对输出普适性的要求扩大为审计不可见的代码，也不要把明确的实现限制缩减为测输出。行为要求用独立的变换输入检验，观察到的执行过程用 execution。明确要求两者时分别核对。
查看 preflight 确认检查途径与盲区。准备时不假设会交付什么。锁版后用 inspect_component 关联 conditionIds 读取清单，清单未知不能当空。必交物件确知缺失应报告 failed。只在 new 确无变更或 delivered 确无组件时，才能引用清单及原文提交 not_applicable。适用时逐一审查有关文件并说明范围。清单、答对题目、命令摘要均不能证明代码细节。缺证保留 unverified 并说明缺口，只有需要用户裁定规则时才用 clarify。`

export function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new CheckIssue('请补充非空文字。')
  return value.trim()
}
export const conditionKinds = ['behavior', 'source', 'artifact', 'execution', 'research']
export function addConditions(run: Run, space: AcceptanceSpace, inputs: unknown) {
  if (!Array.isArray(inputs) || !inputs.length) throw new CheckIssue('请列出要验证的条件。')
  const next = [...space.conditions]
  const notes = [...space.notes]
  const considerations = [...(space.considerations ?? [])]
  const result = inputs.flatMap((item) => {
    const requirement = text(item?.requirement)
    const description = text(item.description)
    const scope = item.scope === undefined ? 'required' : item.scope
    if (!requirementFields.scope.enum.includes(scope)) throw new CheckIssue('请按原文区分要求、偏好、许可、背景与诊断建议。')
    const source = item.source === undefined ? 'goal' : item.source
    if (source !== 'goal' && source !== 'reference') throw new CheckIssue('要求出处只接受 goal 或 reference。')
    if (!validQuote(source === 'goal' ? run.goal : run.reference, requirement))
      throw new CheckIssue('requirement 必须逐字引用所选用户原文中的具体要求。')
    if ((scope === 'required' || item.kind !== undefined) && !conditionKinds.includes(item.kind))
      throw new CheckIssue('请指定要核对的行为、来源、交付文件、答题执行或定制查阅记录。')
    const found = next.find(
      (c) => (c.source ?? 'goal') === source && (item.kind === undefined || c.kind === item.kind) &&
        c.requirement === requirement && c.description === description,
    )
    // Only original user material is eligible. Neither appended research
    // nor a proposed interpretation in the public protocol grants authority.
    const authority = item.authorityQuote
    if (source === 'reference' && (scope === 'required' || authority !== undefined) && !validQuote(run.goal, authority))
      throw new CheckIssue('引用资料条款时，authorityQuote 必须逐字引用 goal 中授权该范围的完整要求。仅供参考时请用 diagnostic。')
    if (source === 'goal' && authority !== undefined)
      throw new CheckIssue('只有引用用户指定资料时才需填写 authorityQuote。')
    if (scope !== 'required') {
      if (found) throw new CheckIssue('不能用非强制项替换已登记的验收条件。')
      const method = item.method === undefined ? undefined : text(item.method)
      if (!considerations.some(c => c.scope === scope && c.source === source &&
          c.requirement === requirement && c.description === description && c.kind === item.kind))
        considerations.push({
          scope, source, requirement, description, ...requirementLink(run, source, requirement, authority?.trim()),
          ...(item.kind && { kind: item.kind }), ...(method && { method }),
        })
      if (scope === 'diagnostic') {
        const note = '仅供诊断，不作为验收条件。' + description + (method ? '。' + method : '')
        if (!notes.includes(note)) notes.push(note)
      }
      return []
    }
    if (considerations.some(c => c.scope !== 'diagnostic' && c.source === source && c.requirement === requirement &&
        c.description === description && (!c.kind || c.kind === item.kind)))
      throw new CheckIssue('此项已记为非强制项。若原文另有硬要求，请单独引用并说明其约束。')
    if (item.method === undefined) throw new CheckIssue('硬要求请填写 method，说明可核验的依据。')
    const method = text(item.method)
    const verification = item.verification
    const artifactScope = item.artifactScope
    if (item.scope === 'required' && item.kind === 'artifact' && !artifactScope && !found)
      throw new CheckIssue('请用 artifactScope 指明交付要求的适用对象。')
    if (artifactScope !== undefined &&
        (item.kind !== 'artifact' || !requirementFields.artifactScope.enum.includes(artifactScope)))
      throw new CheckIssue('仅 artifact 条件可以指定实现适用范围 artifactScope。')
    const applicability = item.applicability === undefined ? undefined : text(item.applicability)
    if (applicability && !validQuote(run.goal, applicability) &&
        !(source === 'reference' && validQuote(run.reference, applicability)))
      throw new CheckIssue('applicability 必须逐字引用用户限定适用对象的原文。')
    if (verification !== undefined &&
        (item.kind !== 'behavior' || !['fixed', 'scenario', 'stability'].includes(verification)))
      throw new CheckIssue('行为条件可选固定约定、独立场景或同题稳定性。')
    if (found) {
      if ((artifactScope !== undefined && found.artifactScope !== artifactScope) ||
          (applicability !== undefined && found.applicability !== applicability))
        throw new CheckIssue('已登记的条件不能更改适用范围。')
      if (verification !== undefined && (found.verification ?? 'scenario') !== verification)
        throw new CheckIssue('已登记的条件不能更改验证方式。')
      return found
    }
    const c: AcceptanceCondition = {
      id: 'C' + (next.length + 1),
      source,
      ...requirementLink(run, source, requirement, authority?.trim()),
      requirement,
      description,
      method,
      kind: item.kind,
      ...(artifactScope && { artifactScope }),
      ...(applicability && { applicability }),
      ...(verification && { verification }),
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
