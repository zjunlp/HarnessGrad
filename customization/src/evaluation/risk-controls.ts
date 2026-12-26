import { isDeepStrictEqual } from 'node:util'
import type { Check } from '../../contract.ts'
import type { AcceptanceRisk, FileChange, RequirementOrigin, RiskContrast } from '../acceptance-contract.ts'
import type { ReviewScope } from '../evidence.ts'
import { compareFile } from '../file-content.ts'
import { deliveryPaths } from '../file-contract.ts'
import { fileControls } from '../file-controls.ts'
import { SubmissionIssue } from '../planner.ts'
import { ReviewIssue } from '../review-session.ts'
import { comparator, controlMethods, readControls, wholeDelivery } from './plan.ts'
import type { Control } from './types.ts'

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// A change of representation can be immaterial under a declared comparison.
// Never infer equivalence for a model or program from the filename alone.
export function fileChanges(check: Check, good: Control, bad: Control): FileChange[] {
  const before = good.artifacts ?? {}
  const after = bad.artifacts ?? {}
  const methods = controlMethods(check)
  const changes: FileChange[] = []
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(after, path)) changes.push({ path, kind: 'missing' })
    else if (!Object.hasOwn(before, path)) changes.push({ path, kind: 'added' })
    else if (before[path] !== after[path]) {
      const rules = methods.filter(m => m.kind !== 'files' &&
        (m.path === path || (m.kind === 'model' && m.contextFiles?.includes(path))))
      const equivalent = !!rules.length && rules.every(m =>
        m.kind !== 'files' && m.kind !== 'python' && m.kind !== 'model' &&
        !compareFile(path, m.expected!, before[path], comparator(m)) &&
        !compareFile(path, m.expected!, after[path], comparator(m)))
      changes.push({ path, kind: after[path] === '' ? 'empty' : equivalent ? 'equivalent' : 'content' })
    }
  }
  return changes
}

type Target = Pick<AcceptanceRisk, 'change' | 'targetFiles'>

// Check only observable facts. The reviewer separately determines whether a
// content change follows from the proposed business error on this input.
export function matchesFileChange(risk: Target, changes: FileChange[], criterion: string) {
  const { targetFiles } = risk
  const change = risk.change ?? (criterion === '@delivery' && targetFiles ? 'missing' : undefined)
  if (change && (change === 'missing') !== (criterion === '@delivery')) return false
  if (change === 'missing')
    return !!changes.length && changes.every(c => c.kind === 'missing' && (!targetFiles || targetFiles.includes(c.path)))
  const affected = changes.filter(c => c.kind !== 'equivalent')
  if (targetFiles && affected.some(c => !targetFiles.includes(c.path))) return false
  if (criterion.startsWith('@file:')) {
    const path = criterion.slice(6)
    if (targetFiles && !targetFiles.includes(path)) return false
    return !change || affected.some(c => c.path === path && c.kind === change)
  }
  return !change || affected.some(c => c.kind === change)
}

// Complete the declared assertions before running controls. For a joint
// rejection only the summary is expected to fail. The actual readings record
// which (if any) of the changed files failed their individual comparisons.
export function bindFileContrasts(
  check: Check, origins: RequirementOrigin[], controls: unknown,
  risks?: ReviewScope['risks'], paths?: Map<RiskContrast, string>,
) {
  for (const origin of origins) {
    for (const link of origin.contrast ? [origin.contrast, ...origin.additionalContrasts ?? []] : []) {
      bindFileContrast(check, link, controls, risks?.find(r => r.id === link.riskId), paths?.get(link))
    }
  }
}

type ControlPair = Pick<RiskContrast, 'positive' | 'negative' | 'criterion' | 'changes' | 'targets'>

function bindFileContrast(
  check: Check, link: ControlPair, controls: unknown, risk?: Target & { criterion?: string }, path = 'contrasts',
) {
  const methods = controlMethods(check)
  const files = check.fileTask
  const aggregate = wholeDelivery(check)
  const samples = Array.isArray(controls) ? controls : []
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
  const changes = fileChanges(check, good, bad)
  link.changes = changes
  const affected = changes.filter(c => c.kind !== 'equivalent')
  const inventory = affected.some(c => c.kind === 'missing' || c.kind === 'added')
  if (!link.criterion && aggregate) {
    const file = affected.length === 1 ? affected[0].path :
      !affected.length && changes.length === 1 ? changes[0].path :
        !changes.length && risk?.targetFiles?.length === 1 ? risk.targetFiles[0] : undefined
    link.criterion = inventory || risk?.change === 'missing' ? '@delivery' : file ? '@file:' + file : 'Q1'
  }
  if (!methods.some(m => m.id === link.criterion)) fail('请引用本题实际存在的判项。')
  const same = link.positive === link.negative
  const delivery = link.criterion === '@delivery'
  if (risk && !same && !matchesFileChange(risk, changes, link.criterion))
    fail('本次变化与登记的文件范围或变化类型不符。漏交须从正例中删除指定文件。')
  if (!files) return
  const sameReply = (good.output ?? '') === (bad.output ?? '')
  const complete = (test: Control) => isDeepStrictEqual(
    Object.keys(test.artifacts ?? {}).sort(), [...deliveryPaths(files)].sort())
  if (delivery) {
    if (!same && !inventory && sameReply)
      fail('交付清单不能检查文件内容，请选择对应的内容判项。')
    if ((risk?.targetFiles || risk?.change === 'missing') && (!complete(good) || !sameReply))
      fail('检查漏交时仅删除指定文件，保持正例完整及正文不变。')
  } else {
    if (!aggregate || (link.criterion !== 'Q1' && !link.criterion.startsWith('@file:'))) return
    if (!complete(good) || !complete(bad) || !sameReply)
      fail('内容对照须保持交付清单及正文不变。检验清单或正文约束请使用 @delivery。')
    link.targets = link.criterion === 'Q1' ? affected.map(c => '@file:' + c.path) : [link.criterion]
  }
  for (const [test, index] of [[good, link.positive], [bad, link.negative]] as const) {
    if (test.expected === undefined) test.expected = {}
    if (!record(test.expected)) throw new ReviewIssue('请按判项指定检查预期。', {
      code: 'expected', path: 'controls.' + (index - 1) + '.expected',
    })
    const negative = !same && test === bad
    test.expected['@delivery'] ??= negative && delivery ? 'fail' : 'pass'
    if (!aggregate) continue
    test.expected.Q1 ??= negative && (delivery || affected.length) ? 'fail' : 'pass'
    for (const name of Object.keys(files.outputs)) {
      const id = '@file:' + name
      if (!negative || !affected.some(c => c.path === name)) test.expected[id] ??= 'pass'
      else if (link.criterion === id) test.expected[id] ??= 'fail'
    }
  }
}

// Both blind supplements and later diagnostics operate on copies of the
// locked task. No references or proposed examples come from actor answers.
export function supplementalControls(
  check: Check, args: Record<string, unknown>, risk?: AcceptanceRisk,
) {
  let { positive, negative, tests } = args
  const { changes, criterion } = args
  if (criterion !== undefined && (typeof criterion !== 'string' || !criterion.trim()))
    throw new SubmissionIssue('请指定有效判项。')
  if (changes !== undefined) {
    if (tests !== undefined || positive !== undefined || negative !== undefined)
      throw new SubmissionIssue('使用 changes 时请省略 tests 及样例编号。')
    const generated = fileControls(check, changes)
    tests = generated.controls
    positive = generated.positive
    negative = generated.negative
  }
  if (!Array.isArray(tests) || typeof positive !== 'number' || !Number.isSafeInteger(positive) ||
      typeof negative !== 'number' || !Number.isSafeInteger(negative) || !tests[positive - 1] ||
      !tests[negative - 1] || positive === negative)
    throw new SubmissionIssue('请提供能区分该风险的正反交付。')
  const pair: ControlPair = { criterion: criterion ?? risk?.criterion ?? '', positive, negative }
  const samples = structuredClone(tests)
  if (check.fileTask) bindFileContrast(check, pair, samples, risk)
  const controls = readControls(samples)
  if (risk && (!pair.criterion || controls[positive - 1].expected[pair.criterion] !== 'pass' ||
      controls[negative - 1].expected[pair.criterion] !== 'fail'))
    throw new SubmissionIssue('请提交预定判项上可通过的正例和应拒绝的反例。')
  return { controls, pair }
}
