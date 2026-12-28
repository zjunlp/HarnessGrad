import { isDeepStrictEqual } from 'node:util'
import type { Check } from '../contract.ts'
import type { RequirementOrigin, ReviewContrast } from './acceptance-contract.ts'
import { fileChangesField, fileControls, referenceFiles } from './file-controls.ts'
import { ReviewIssue } from './review-session.ts'
import { bindFileContrasts } from './evaluation/file-contrasts.ts'
import { authoredScoring } from './evaluation/authoring.ts'

const text = { type: 'string', minLength: 1 }
const index = { type: 'integer', minimum: 1 }

export function contrastsField(check: Check) {
  const files = referenceFiles(check)
  return {
    type: 'array',
    description: '可选。按需核对具体判项对模拟交付的反应。requirement 填本题相应要求的一基序号。',
    items: {
      type: 'object', additionalProperties: false, required: ['requirement', 'hypothesis', 'derivation'],
      properties: {
        requirement: index,
        hypothesis: { ...text, description: '要检验的错误行为。' },
        derivation: { ...text, description: '具体说明本题按错误做法会得出什么结果，或为何没有差别。' },
        ...(files && { changes: fileChangesField(Object.keys(files)) }),
        criterion: { ...text, description: '从内置文件评分能确定时可省略。其他情况填目标判项 ID。' },
        positive: { ...index, description: '手写 controls 时正确交付的一基序号。' },
        negative: { ...index, description: '手写 controls 时错误交付的一基序号，行为一致可与 positive 相同。' },
      },
    },
  }
}

type Data = Record<string, unknown>
const record = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v)
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim()

export function attachContrasts(
  result: Data, check: Check, requirements: string[], origins: RequirementOrigin[],
) {
  const paths = new Map<ReviewContrast, string>()
  const files = result.scoring === undefined && referenceFiles(check)
  const controls = Array.isArray(result.controls) ? result.controls : []
  const manual = controls.length
  const sample = (artifacts: Record<string, string>, name: string) => {
    const prior = controls.findIndex((item, i) => i >= manual && isDeepStrictEqual(item.artifacts, artifacts))
    if (prior >= 0) return prior + 1
    result.controls = controls
    return controls.push({ name, artifacts: { ...artifacts }, expected: {} })
  }
  const add = (raw: unknown, path: string) => {
    if (!record(raw)) throw new ReviewIssue('请提交完整对照。', { code: 'contrast', path })
    const { requirement: id, hypothesis } = raw
    const origin = typeof id === 'number' && origins.find((o) => o.requirement === requirements[id - 1])
    if (!origin)
      throw new ReviewIssue('请选择本题实际检查的条件。', {
        code: 'condition', path: path + '.requirement',
        allowed: origins.map((o) => requirements.indexOf(o.requirement) + 1),
      })
    if (!nonempty(hypothesis) || !nonempty(raw.derivation))
      throw new ReviewIssue('请给出错误行为和基于本题的推导。', {
        code: 'derivation', path: path + (nonempty(hypothesis) ? '.derivation' : '.hypothesis'),
      })
    const criterion = raw.criterion ?? ''
    if (typeof criterion !== 'string' || (!criterion.trim() && (!files || raw.criterion !== undefined)))
      throw new ReviewIssue('请引用实际判项。', { code: 'criterion', path: path + '.criterion' })
    let positive = raw.positive, negative = raw.negative
    if (raw.changes !== undefined) {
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
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > manual)
          throw new ReviewIssue('请引用本次提交的 controls 中的用例，从 1 开始。', {
            code: 'control', path: path + '.' + key, relatedPath: 'controls',
          })
      }
    }
    const contrast: ReviewContrast = {
      hypothesis, derivation: raw.derivation, criterion,
      positive: positive as number, negative: negative as number,
    }
    const links = origin.contrasts ??= []
    if (links.some((item) => isDeepStrictEqual(item, contrast))) return
    links.push(contrast)
    paths.set(contrast, path)
  }
  if (result.contrasts !== undefined) {
    if (!Array.isArray(result.contrasts))
      throw new ReviewIssue('请按列表登记对照。', { code: 'contrasts', path: 'contrasts' })
    for (const [i, contrast] of result.contrasts.entries()) add(contrast, 'contrasts.' + i)
  }
  if (check.fileTask && paths.size) {
    const target = result.scoring === undefined ? check :
      { ...check, scoring: authoredScoring(result.scoring, check.scoring) }
    bindFileContrasts(target, origins, result.controls, paths)
  }
}

// A repeated bad link is never evidence. Preserve the unaffected links, but
// re-parse the entire review (including the reference and mandatory tests)
// without the invalid attachment. Never weaken a rejected core decision.
export function pendingReview<T extends { status: string }>(
  validate: (raw: Data) => T,
) {
  return (raw: Data, initial: ReviewIssue) => {
    const fields = structuredClone(raw)
    const pendingEvidence: { code: string; path: string }[] = []
    let issue = initial
    const positions = Array.isArray(fields.contrasts) ? fields.contrasts.map((_, i) => i) : []
    while (true) {
      const { code, path } = issue.detail
      const match = /^contrasts\.(\d+)(?:\.|$)/.exec(path)
      if (!match || !Array.isArray(fields.contrasts)) throw issue
      const index = Number(match[1])
      const original = positions[index]
      if (original === undefined) throw issue
      pendingEvidence.push({ code, path: path.replace(/^contrasts\.\d+/, 'contrasts.' + original) })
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
