import { isDeepStrictEqual } from 'node:util'
import type { Check } from '../contract.ts'
import type { Control } from './evaluation/types.ts'
import { deliveryPaths } from './file-contract.ts'
import { ReviewIssue } from './review-session.ts'

// Only a complete, executable file reference can be the base for a mutation.
// Do not turn a rubric, a missing artifact or an author's tests into a positive.
export function referenceFiles(check: Check) {
  const task = check.fileTask
  if (!task || check.scoring || task.reply === 'required' || Object.keys(task.encodings ?? {}).length) return
  const paths = deliveryPaths(task)
  if (paths.length && paths.every((p) => Object.hasOwn(task.outputs, p))) return task.outputs
}

export function fileChangesField(files?: string[]) {
  return {
    type: 'array',
    description: '按序修改完整参考交付，省略 controls 和序号。漏交用 remove: true，空文件用 replace: ""。find 必须唯一，省略表示替换整个文件。相同行为填 []。',
    items: {
      type: 'object', additionalProperties: false, required: ['path'],
      oneOf: [{ required: ['replace'] }, { required: ['remove'] }],
      properties: {
        path: { type: 'string', ...(files && { examples: files }), description: '本题的交付路径，不加 outputs/ 前缀。' },
        find: { type: 'string', minLength: 1 }, replace: { type: 'string' }, remove: { const: true },
      },
    },
  }
}

function mutate(files: Record<string, string>, changes: unknown, prefix: string) {
  if (!Array.isArray(changes))
    throw new ReviewIssue('请列出文件修改，相同结果用空数组。', { path: prefix, code: 'changes' })
  const artifacts = { ...files }
  for (const [i, edit] of changes.entries()) {
    const path = prefix + '.' + i
    if (!edit || typeof edit !== 'object' || Array.isArray(edit) || typeof edit.path !== 'string' || !Object.hasOwn(artifacts, edit.path))
      throw new ReviewIssue('请选择一份有完整参考的交付文件。', { path: path + '.path', code: 'file', allowed: Object.keys(files) })
    if (edit.remove !== undefined) {
      if (edit.remove !== true || edit.find !== undefined || edit.replace !== undefined)
        throw new ReviewIssue('漏交仅提供 path 和 remove: true。', { code: 'remove', path: path + '.remove' })
      delete artifacts[edit.path]
      continue
    }
    if (typeof edit.replace !== 'string')
      throw new ReviewIssue('replace 需要填写替换后的原文。', { path: path + '.replace', code: 'replace' })
    if (edit.find === undefined) artifacts[edit.path] = edit.replace
    else {
      const old = artifacts[edit.path]
      const at = typeof edit.find === 'string' ? old.indexOf(edit.find) : -1
      if (typeof edit.find !== 'string' || !edit.find.length || at < 0 || old.lastIndexOf(edit.find) !== at)
        throw new ReviewIssue('find 需要在当前文件中唯一匹配，请加上相邻原文或直接替换整个文件。', {
          code: 'find', path: path + '.find',
        })
      // A replacement is literal text, including any dollar sequences.
      artifacts[edit.path] = old.slice(0, at) + edit.replace + old.slice(at + edit.find.length)
    }
  }
  return artifacts
}

export function fileControls(check: Check, changes: unknown, prefix = 'changes') {
  const files = referenceFiles(check)
  if (!files) throw new ReviewIssue('请选择有完整参考的内置文件题。', { code: 'changes', path: prefix })
  const artifacts = mutate(files, changes, prefix)
  const controls: Control[] = [{ name: '参考交付', artifacts: { ...files }, expected: {} }]
  if (!isDeepStrictEqual(files, artifacts))
    controls.push({ name: '错误交付', artifacts, expected: {} })
  return { controls, positive: 1, negative: controls.length }
}
