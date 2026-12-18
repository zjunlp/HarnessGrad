import type { Answer } from '../../contract.ts'
import type { Finding } from './types.ts'

export const environmentMethod = {
  id: '@environment', requirement: '任务环境验收', kind: 'environment', reads: ['environment'],
} as const

// The host checks private tests and remote state. Keep those details out of
// grader feedback and require a matching, sealed execution for this attempt.
export function checkTaskEnvironment(profile: string, answer: Answer, digest?: string): Finding {
  const { id, requirement, kind } = environmentMethod
  const info = { id, requirement, kind }
  const report = answer.environment
  if (!digest || report?.id !== profile || report.digest !== digest || !report.components.length)
    return { ...info, status: 'uncertain', outcome: 'error', reason: '缺少与本次执行匹配的环境验收记录。' }
  const failed = report.components.filter(c => c.status === 'fail')
  if (failed.length) return { ...info, status: 'fail', reason: '未通过环境检查的组件有 ' + failed.map(c => c.id).join('、') + '。' }
  if (!report.components.every(c => c.status === 'pass'))
    return { ...info, status: 'uncertain', outcome: 'error', reason: '部分环境组件未能确认执行结果。' }
  return { ...info, status: 'pass', reason: '已通过全部环境组件检查。' }
}
