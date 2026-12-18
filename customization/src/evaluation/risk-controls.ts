import { isDeepStrictEqual } from 'node:util'
import type { Check } from '../../contract.ts'
import type { RequirementOrigin, RiskContrast } from '../acceptance-contract.ts'
import type { ReviewScope } from '../evidence.ts'
import { csv, validateExpectedFile } from '../file-content.ts'
import { ReviewIssue } from '../review-session.ts'
import { comparator, controlMethods, wholeDelivery } from './plan.ts'
import type { Control } from './types.ts'

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// Complete assertions *before* executing any control. A changed byte is not
// a failed check: the actual comparator (including numeric tolerances) must
// still reject the reviewer's example. Never synthesize a script's verdict.
export function bindFileContrasts(
  check: Check, origins: RequirementOrigin[], controls: unknown,
  risks?: ReviewScope['risks'], paths?: Map<RiskContrast, string>,
) {
  const methods = controlMethods(check)
  const files = check.fileTask
  const aggregate = wholeDelivery(check)
  const samples = Array.isArray(controls) ? controls : []
  for (const origin of origins) {
    for (const link of origin.contrast ? [origin.contrast, ...origin.additionalContrasts ?? []] : []) {
      const path = paths?.get(link) ?? 'contrasts'
      const risk = risks?.find(r => r.id === link.riskId)
      const at = (key: 'positive' | 'negative') => {
        const test = samples[link[key] - 1]
        if (!record(test)) throw new ReviewIssue('请引用本次提交的检查样例。', {
          code: 'control', path: path + '.' + key, relatedPath: 'controls',
        })
        return test as unknown as Control
      }
      const good = at('positive')
      const bad = at('negative')
      const fail = (message: string): never => {
        throw new ReviewIssue(message, { code: 'criterion', path: path + '.criterion', relatedPath: path + '.changes' })
      }
      if (risk?.criterion && link.criterion && link.criterion !== risk.criterion)
        fail('请使用预先登记的判项。')
      link.criterion ||= risk?.criterion ?? ''
      const changed = Object.keys(files?.outputs ?? {}).filter(name =>
        good.artifacts?.[name] !== bad.artifacts?.[name])
      if (risk?.targetFiles && changed.some(p => !risk.targetFiles!.includes(p)))
        fail('对照修改了本风险未登记的交付文件，请核对风险编号和修改范围。')
      if (!link.criterion && aggregate) {
        const file = changed.length === 1 ? changed[0] :
          (!changed.length && risk?.targetFiles?.length === 1 ? risk.targetFiles[0] : undefined)
        link.criterion = file ? '@file:' + file : 'Q1'
      }
      const method = methods.find(m => m.id === link.criterion)
      if (!method) fail('请引用本题实际存在的判项。')
      if (risk?.targetFiles && link.criterion.startsWith('@file:') && !risk.targetFiles.includes(link.criterion.slice(6)))
        fail('目标判项超出已登记的文件范围。')
      if (link.criterion === '@delivery' && (risk?.targetFiles || (changed.length > 0 &&
          (good.output ?? '') === (bad.output ?? '') &&
          isDeepStrictEqual(Object.keys(good.artifacts ?? {}).sort(), Object.keys(bad.artifacts ?? {}).sort()))))
        fail('交付清单不能检查文件内容，请选择对应的内容判项。')
      if (!files || !aggregate || link.criterion === '@delivery') continue
      const joint = link.criterion === 'Q1'
      if (!joint && !link.criterion.startsWith('@file:')) continue
      if (link.positive !== link.negative && joint && origins.length > 1 && changed.length < 2 &&
          !risk?.targetFiles?.length) fail('单一文件的差异请使用该文件判项，或省略 criterion 自动定位。')
      const ids = changed.map(name => '@file:' + name)
      const complete = (test: Control) => record(test.artifacts) &&
        isDeepStrictEqual(Object.keys(test.artifacts).sort(), Object.keys(files.outputs).sort())
      if (!complete(good) || !complete(bad) || (good.output ?? '') !== (bad.output ?? ''))
        fail('内容对照须保持交付清单及正文不变。检验清单或正文约束请使用 @delivery。')
      if (joint && link.positive !== link.negative) {
        if (!ids.length) fail('请指出能区分该错误的交付差异，结果相同时正反例填同一序号。')
        // A malformed file or a header edit can reject a whole answer even
        // when the intended content comparator is blind to the error.
        for (const name of changed) {
          const file = methods.find(m => m.id === '@file:' + name)
          if (!file || file.kind === 'files') return fail('缺少能够核实本项内容的文件判项。')
          try {
            const rule = comparator(file)
            const body = bad.artifacts![name]
            validateExpectedFile(name, body, rule)
            if (rule.kind === 'csv' && !isDeepStrictEqual(csv(good.artifacts![name]).next().value, csv(body).next().value))
              throw new Error()
          } catch {
            fail('联合内容对照须保持文件格式及表头有效。请将格式错误单独作为文件对照。')
          }
        }
      }
      // A named comparator is deliberately narrower than Q1. A change on
      // a sibling alone leaves this pair indistinguishable on its target.
      link.targets = joint ? ids : [link.criterion]
      for (const [test, index] of [[good, link.positive], [bad, link.negative]] as const) {
        if (test.expected === undefined) test.expected = {}
        if (!record(test.expected)) throw new ReviewIssue('请按判项指定检查预期。', {
          code: 'expected', path: 'controls.' + (index - 1) + '.expected',
        })
        const wrong = test === bad && changed.length > 0
        test.expected.Q1 ??= wrong ? 'fail' : 'pass'
        test.expected['@delivery'] ??= 'pass'
        for (const name of Object.keys(files.outputs))
          test.expected['@file:' + name] ??= wrong && changed.includes(name) ? 'fail' : 'pass'
      }
    }
  }
}
