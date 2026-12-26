import { isDeepStrictEqual } from 'node:util'
import { hash } from 'node:crypto'
import type { Check } from '../contract.ts'
import type { RequirementOrigin, RiskContrast } from './acceptance-contract.ts'
import type { ReviewScope } from './evidence.ts'
import { originContrasts } from './evidence-overlap.ts'
import { fileChangesField, fileControls, referenceFiles } from './file-controls.ts'
import { ReviewIssue } from './review-session.ts'
import { bindFileContrasts } from './evaluation/risk-controls.ts'
import { readScoring } from './evaluation/plan.ts'
import { withScripts } from './evaluation/authoring.ts'

const text = { type: 'string', minLength: 1 }
const index = { type: 'integer', minimum: 1 }

export function contrastsField(check: Check, scope: ReviewScope) {
  const files = referenceFiles(check)
  return {
    type: 'array',
    description: '可选。每条对照只模拟一个错误行为。同一错误可影响多个文件，也可多次引用同一 riskId 检验不同表现。未登记的探索性错误填 requirement 和 hypothesis。',
    items: {
      type: 'object', additionalProperties: false, required: ['derivation'],
      properties: {
        ...(scope.risks?.length && {
          riskId: { type: 'string', examples: scope.risks.map((r) => r.id), description: '直接引用已登记风险，条件与假设由程序关联。' },
        }),
        requirement: index,
        hypothesis: { ...text, description: '仅用于未登记的探索性错误。已登记的命题由 riskId 确定，不能改写。' },
        supportsHypothesis: {
          type: 'boolean',
          description: '独立判断本题对照是否能检验登记的具体错误，在 derivation 说明依据。不确定时省略。评分器拒绝样例本身不能确认业务假设。',
        },
        derivation: { ...text, description: '具体说明本题按错误做法会得出什么结果，或为何没有差别。' },
        ...(files && { changes: fileChangesField(Object.keys(files)) }),
        criterion: { ...text, description: '已登记或内置文件评分能确定时省略。其他情况填目标判项 ID。' },
        positive: { ...index, description: '手写 controls 时正确交付的一基序号。' },
        negative: { ...index, description: '手写 controls 时错误交付的一基序号，行为一致可与 positive 相同。' },
      },
    },
  }
}

type Data = Record<string, unknown>
const record = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v)
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim()

// Keep the persisted shape readable by historical reports. The model submits
// one flat list. Multiple contrasts for a risk are distinct measured samples.
export function attachContrasts(
  result: Data, check: Check, scope: ReviewScope, requirements: string[], origins: RequirementOrigin[],
) {
  const paths = new Map<RiskContrast, string>()
  const files = result.scoring === undefined && referenceFiles(check)
  const controls = Array.isArray(result.controls) ? result.controls : []
  const manual = controls.length
  const sample = (artifacts: Record<string, string>, name: string) => {
    const prior = controls.findIndex((item, i) => i >= manual && isDeepStrictEqual(item.artifacts, artifacts))
    if (prior >= 0) return prior + 1
    result.controls = controls
    return controls.push({ name, artifacts: { ...artifacts }, expected: {} })
  }
  const add = (raw: unknown, path: string, legacy?: number) => {
    if (!record(raw)) throw new ReviewIssue('请提交完整对照。', { code: 'contrast', path })
    const risk = scope.risks?.find((r) => r.id === raw.riskId)
    if (raw.riskId !== undefined && !risk)
      throw new ReviewIssue('请引用本次验题可见的风险编号。', {
        code: 'risk', path: path + '.riskId', allowed: scope.risks?.map((r) => r.id),
      })
    const id = legacy ?? raw.requirement ?? risk?.requirement
    const origin = typeof id === 'number' && origins.find((o) => o.requirement === requirements[id - 1])
    if (!origin || (risk && risk.requirement !== id))
      throw new ReviewIssue('请选择已覆盖的条件，已登记风险必须与该条件对应。', {
        code: 'condition', path: path + (legacy ? '.riskId' : '.requirement'),
        allowed: risk ? [risk.requirement] : origins.map((o) => requirements.indexOf(o.requirement) + 1),
      })
    const hypothesis = risk?.hypothesis ?? raw.hypothesis
    const supports = raw.supportsHypothesis
    if (supports !== undefined && typeof supports !== 'boolean')
      throw new ReviewIssue('请用布尔值说明对照是否检验到该错误。', { code: 'support', path: path + '.supportsHypothesis' })
    if (raw.hypothesis !== undefined && !nonempty(raw.hypothesis))
      throw new ReviewIssue('请说明错误行为。', { code: 'hypothesis', path: path + '.hypothesis' })
    const conflict = risk && nonempty(raw.hypothesis) && raw.hypothesis !== risk.hypothesis ? raw.hypothesis : undefined
    if (!nonempty(hypothesis) || !nonempty(raw.derivation))
      throw new ReviewIssue('请给出错误行为和基于本题的推导。', {
        code: 'derivation', path: path + (nonempty(hypothesis) ? '.derivation' : '.hypothesis'),
      })
    const criterion = raw.criterion ?? risk?.criterion ?? ''
    if (typeof criterion !== 'string' || (!criterion.trim() && (!files || raw.criterion !== undefined)) ||
        (risk?.criterion && risk.criterion !== criterion))
      throw new ReviewIssue('请核对目标判项是否与登记范围一致。', {
        code: 'criterion', path: path + '.criterion', ...(risk?.criterion && { allowed: [risk.criterion] }),
      })
    let positive = raw.positive, negative = raw.negative
    // A saved nested contrast has observed changes alongside its indices.
    // Recompute them from its controls instead of replaying them as edits.
    if (raw.changes !== undefined && !(legacy !== undefined && positive !== undefined && negative !== undefined)) {
      if (!files || positive !== undefined || negative !== undefined)
        throw new ReviewIssue('仅内置文件的完整参考可用 changes。使用时请省略对照序号。', {
          code: 'changes', path: path + '.changes',
        })
      const pair = fileControls(check, raw.changes, path + '.changes')
      positive = sample(files, '参考交付')
      negative = pair.negative === pair.positive ? positive :
        sample(pair.controls[1].artifacts!, '错误对照 ' + (controls.length + 1))
    } else {
      for (const [key, n] of Object.entries({ positive, negative })) {
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || (legacy === undefined && n > manual))
          throw new ReviewIssue('请引用本次提交的 controls 中的用例，从 1 开始。', {
            code: 'control', path: path + '.' + key, relatedPath: 'controls',
          })
      }
    }
    const previous = originContrasts(origin)
    const contrast: RiskContrast = {
      hypothesis, derivation: raw.derivation, criterion,
      ...(conflict ? { conflictingHypothesis: conflict } :
        supports !== undefined && { supportsHypothesis: supports }),
      positive: positive as number, negative: negative as number,
      ...(risk ? { riskId: risk.id, ...(risk.purpose === 'exploratory' && { exploratory: true }) } : {
        riskId: 'X' + hash('sha256', JSON.stringify([check.prompt, check.fileTask?.inputs, origin.requirement, previous.length])),
        exploratory: true,
      }),
    }
    if (previous.some((item) => isDeepStrictEqual(item, contrast))) return
    if (!origin.contrast) origin.contrast = contrast
    else (origin.additionalContrasts ??= []).push(contrast)
    paths.set(contrast, path)
  }
  // Read saved submissions made before the single-list interface.
  if (Array.isArray(result.origins)) for (const [i, origin] of result.origins.entries()) {
    const path = 'origins.' + i
    if (origin.contrast !== undefined) add(origin.contrast, path + '.contrast', origin.requirement)
    if (origin.additionalContrasts !== undefined) {
      if (!Array.isArray(origin.additionalContrasts))
        throw new ReviewIssue('请按列表登记对照。', { code: 'contrasts', path: path + '.additionalContrasts' })
      for (const [j, extra] of origin.additionalContrasts.entries())
        add(extra, path + '.additionalContrasts.' + j, origin.requirement)
    }
  }
  if (result.contrasts !== undefined) {
    if (!Array.isArray(result.contrasts))
      throw new ReviewIssue('请按列表登记对照。', { code: 'contrasts', path: 'contrasts' })
    for (const [i, contrast] of result.contrasts.entries()) add(contrast, 'contrasts.' + i)
  }
  if (check.fileTask && paths.size) {
    const target = result.scoring === undefined ? check :
      { ...check, scoring: readScoring(withScripts(result.scoring, check.scoring)) }
    bindFileContrasts(target, origins, result.controls, scope.risks, paths)
  }
}

// A repeated bad link is never evidence. Preserve the unaffected links, but
// re-parse the entire review (including the reference and mandatory tests)
// without the invalid attachment. Never weaken a rejected core decision.
export function pendingReview<T extends { status: string }>(
  validate: (raw: Data) => T, scope: ReviewScope,
) {
  return (raw: Data, initial: ReviewIssue) => {
    const fields = structuredClone(raw)
    const pendingEvidence: { code: string; path: string; riskId?: string }[] = []
    let issue = initial
    const positions = Array.isArray(fields.contrasts) ? fields.contrasts.map((_, i) => i) : []
    while (true) {
      const { code, path } = issue.detail
      const match = /^contrasts\.(\d+)(?:\.|$)/.exec(path)
      if (!match || !Array.isArray(fields.contrasts)) throw issue
      const index = Number(match[1])
      const original = positions[index]
      if (original === undefined) throw issue
      const id = fields.contrasts[index]?.riskId
      const riskId = scope.risks?.find((risk) => risk.id === id)?.id
      pendingEvidence.push({
        code, path: path.replace(/^contrasts\.\d+/, 'contrasts.' + original), ...(riskId && { riskId }),
      })
      positions.splice(index, 1)
      fields.contrasts.splice(index, 1)
      let reviewed: T
      try {
        reviewed = validate(structuredClone(fields))
      } catch (next) {
        if (!(next instanceof ReviewIssue)) throw next
        issue = next
        continue
      }
      if (reviewed.status !== 'accept') throw issue
      return { ...reviewed, pendingEvidence }
    }
  }
}
