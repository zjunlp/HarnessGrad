import type { FileTask } from '../../contract.ts'
import { fileEntry } from '../file-contract.ts'
import { FileValidationError } from '../file-validation.ts'
import { compareFile, validateExpectedFile } from '../file-content.ts'
import { SubmissionIssue } from '../planner.ts'
import type { ScoringPlan } from './types.ts'

export class ScoringReferenceIssue extends SubmissionIssue {
  field: string
  constructor(field: string, message: string) {
    super(message)
    this.field = field
  }
}

// A second comparison against a shifted reference silently narrows the user's
// tolerance. Permit equivalent serializations, but compare the centers exactly.
export function fixedFileCriteria(files: FileTask, plan: ScoringPlan) {
  return plan.criteria.map((item, index) => {
    const path = item.path
    const rule = path && fileEntry(files.evaluators, path)
    if (!path || !rule || item.kind !== rule.kind) return item
    const field = 'scoring.criteria.' + index + '.'
    const exact = { ...rule }
    if (exact.kind === 'csv' || exact.kind === 'json') {
      for (const key of ['key', 'absoluteTolerance', 'relativeTolerance'] as const) {
        if (item[key] !== undefined && item[key] !== exact[key])
          throw new ScoringReferenceIssue(field + key,
            '交付文件「' + path + '」的 ' + key + ' 与固定比较规则不符。请移除该参数或沿用用户指定值。')
        if (key !== 'key' && exact[key] !== undefined) exact[key] = 0
      }
    }
    if (Object.hasOwn(files.outputs, path) && files.outputs[path] !== item.expected &&
        compareFile(path, files.outputs[path], item.expected!, exact))
      throw new ScoringReferenceIssue(field + 'expected', '交付文件「' + path + '」的同类判项与参考文件预期不一致。')
    return { ...item, ...rule }
  })
}

// For an authored case, a declarative criterion can supply the new reference
// needed by an explicitly required evaluator. Keep both checks and their original IDs.
// Never infer a reference from a script, a rubric or a previous case.
export function scoringFileReferences(files: FileTask, plan: ScoringPlan) {
  const outputs = { ...files.outputs }
  const criteria = fixedFileCriteria(files, plan)
  const derived: string[] = []
  for (const [path, rule] of Object.entries(files.evaluators ?? {})) {
    if (Object.hasOwn(outputs, path)) continue
    const matching = plan.criteria.flatMap((c, i) => c.path === path && c.kind === rule.kind ? [i] : [])
    if (!matching.length)
      throw new ScoringReferenceIssue('outputFiles',
        '交付文件「' + path + '」须提供参考文件，或用同路径的 ' + rule.kind + ' 判项给出完整预期。')
    const expected = criteria[matching[0]].expected!
    for (const index of matching) {
      const item = criteria[index]
      const field = 'scoring.criteria.' + index + '.'
      if (item.expected !== expected)
        throw new ScoringReferenceIssue(field + 'expected',
          '交付文件「' + path + '」有多份不同预期，请统一预期。')
    }
    try {
      validateExpectedFile(path, expected, rule)
    } catch (error) {
      if (!(error instanceof FileValidationError)) throw error
      throw new ScoringReferenceIssue('scoring.criteria.' + matching[0] + '.expected',
        '交付文件「' + path + '」的预期不符合已有比较规则。' + error.message)
    }
    outputs[path] = expected
    derived.push(path)
  }
  return { files: { ...files, outputs }, scoring: { ...plan, criteria }, derived }
}
