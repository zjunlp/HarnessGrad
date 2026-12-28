import type { Answer, Comparison, FileTask, TaskComponentReport, TaskReview } from '../../contract.ts'
import type { Finding } from './types.ts'

export const environmentMethod = {
  id: '@environment', requirement: '任务环境验收', kind: 'environment', reads: ['environment'],
} as const

export function isEnvironmentMethod(id?: string): id is '@environment' | `@environment:${string}` {
  return id === environmentMethod.id || !!id && /^@environment:[a-z][a-z0-9_-]*$/.test(id)
}

export function hostMethod(id: string) {
  if (id === environmentMethod.id) return environmentMethod
  const component = id.slice(environmentMethod.id.length + 1)
  return { id, requirement: '任务环境组件 ' + component, kind: environmentMethod.kind, reads: ['environment:' + component], component }
}

export function componentIds(review?: TaskReview) {
  return [...new Set(review?.origins?.map(o => o.delivery)
    .filter(isEnvironmentMethod).filter(id => id !== environmentMethod.id))].sort()
}

// A provider can grade delivered bytes or a reply directly in finish().
// Equal call journals alone cannot establish equal inputs for these checks.
export function submissionTargets(components: TaskComponentReport[]) {
  return {
    reply: components.some(c => c.verifies === 'reply'),
    artifacts: components.some(c => c.verifies === 'artifact'),
  }
}

// Keep positive infrastructure results on the record. They can support the
// verdict only when integrity itself was requested. Pre-scope receipts keep
// their recorded semantics and never consult the current provider registry.
function coversTarget(component: TaskComponentReport, goal: FileTask['environmentRequirement']) {
  if (component.verifies === 'integrity') return goal === 'integrity'
  return !!component.verifies && component.verifies !== 'unspecified'
}

export function contextPass(f: Finding) {
  return f.status === 'pass' &&
    ((f.kind === 'files' && !f.presenceOnly) || (f.kind === 'environment' && !!f.contextOnly))
}

// The host checks private tests and remote state. Keep those details out of
// grader feedback and require a matching, sealed execution for this attempt.
export function checkTaskEnvironment(
  profile: string, answer: Answer, digest?: string, methodId: string = environmentMethod.id,
  row?: Pick<Comparison, 'check' | 'review'>,
): Finding {
  const method = hostMethod(methodId)
  const { id, requirement, kind } = method
  const info = { id, requirement, kind }
  const report = answer.environment
  if (!digest || report?.id !== profile || report.digest !== digest || !report.components.length)
    return { ...info, status: 'uncertain', outcome: 'error', reason: '缺少与本次执行匹配的环境验收记录。' }
  const target = 'component' in method ? report.components.filter(c => c.id === method.component) : report.components
  if ('component' in method) {
    if (target.length !== 1 || !['pass', 'fail'].includes(target[0].status))
      return { ...info, status: 'uncertain', outcome: 'error', reason: '缺少可核对的组件验收结果。' }
    if (target[0].status === 'fail') return { ...info, status: 'fail', reason: requirement + ' 未通过检查。' }
  }
  const failed = target.filter(c => c.status === 'fail')
  if (failed.length) return { ...info, status: 'fail', reason: '未通过环境检查的组件有 ' + failed.map(c => c.id).join('、') + '。' }
  if (!target.every(c => c.status === 'pass'))
    return { ...info, status: 'uncertain', outcome: 'error', reason: '部分环境组件未能确认执行结果。' }
  const goal = row?.check.fileTask?.environmentRequirement
  if (goal && id === environmentMethod.id && !target.some(c => c.verifies === goal))
    return { ...info, status: 'uncertain', reason: '缺少指定的环境完整性检查。' }
  if (!target.some(c => coversTarget(c, goal))) {
    if (row?.review?.origins?.some(o => o.delivery === id))
      return { ...info, status: 'uncertain', reason: '环境自身检查已通过，未核对关联的要求。' }
    return { ...info, status: 'pass', contextOnly: true, reason: '环境自身检查已通过，未核对任务结果。' }
  }
  return { ...info, status: 'pass', reason: 'component' in method ? requirement + ' 已通过检查。' : '已通过全部环境组件检查。' }
}
