import { isDeepStrictEqual } from 'node:util'
import type { Check } from '../../contract.ts'
import type { FileChange, RequirementOrigin, ReviewContrast } from '../acceptance-contract.ts'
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

// Complete the declared assertions before running controls. For a joint
// rejection only the summary is expected to fail. The actual readings record
// which (if any) of the changed files failed their individual comparisons.
export function bindFileContrasts(
  check: Check, origins: RequirementOrigin[], controls: unknown,
  paths?: Map<ReviewContrast, string>,
) {
  for (const origin of origins) {
    for (const link of origin.contrasts ?? []) {
      bindFileContrast(check, link, controls, paths?.get(link))
    }
  }
}

type ControlPair = Pick<ReviewContrast, 'positive' | 'negative' | 'criterion' | 'changes' | 'targets'>

function bindFileContrast(
  check: Check, link: ControlPair, controls: unknown, path = 'contrasts',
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
  const changes = fileChanges(check, good, bad)
  link.changes = changes
  const affected = changes.filter(c => c.kind !== 'equivalent')
  const inventory = affected.some(c => c.kind === 'missing' || c.kind === 'added')
  if (!link.criterion && aggregate) {
    const file = affected.length === 1 ? affected[0].path :
      !affected.length && changes.length === 1 ? changes[0].path :
        undefined
    link.criterion = inventory ? '@delivery' : file ? '@file:' + file : 'Q1'
  }
  if (!methods.some(m => m.id === link.criterion)) fail('请引用本题实际存在的判项。')
  const same = link.positive === link.negative
  const delivery = link.criterion === '@delivery'
  if (!files) return
  const sameReply = (good.output ?? '') === (bad.output ?? '')
  const complete = (test: Control) => isDeepStrictEqual(
    Object.keys(test.artifacts ?? {}).sort(), [...deliveryPaths(files)].sort())
  if (delivery) {
    if (!same && !inventory && sameReply)
      fail('交付清单不能检查文件内容，请选择对应的内容判项。')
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

// Simulated submissions run on a copy of the locked task.
export function supplementalControls(
  check: Check, args: Record<string, unknown>,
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
    throw new SubmissionIssue('请指定正反样例的不同序号。')
  const pair: ControlPair = { criterion: criterion ?? '', positive, negative }
  const samples = structuredClone(tests)
  if (check.fileTask) bindFileContrast(check, pair, samples)
  const controls = readControls(samples)
  if (!pair.criterion || controls[positive - 1].expected[pair.criterion] !== 'pass' ||
      (changes === undefined && controls[negative - 1].expected[pair.criterion] !== 'fail'))
    throw new SubmissionIssue('请明确要核对的判项及正反样例中预期的 pass 和 fail。')
  return { controls, pair }
}
