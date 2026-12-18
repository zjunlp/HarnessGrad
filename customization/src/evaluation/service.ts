import type { Answer, TaskService } from '../../contract.ts'
import { taskOperations } from '../service-contract.ts'
import type { Finding } from './types.ts'

// Only the host's service can attest to an operation. Neither a reply nor a
// scoring control can stand in for that record.
export const serviceMethod = {
  id: '@service', requirement: '任务服务操作', kind: 'service', reads: ['service'],
} as const

export function checkOperations(service: TaskService, answer: Answer, sealed: boolean): Finding {
  const { id, requirement, kind } = serviceMethod
  const info = { id, requirement, kind }
  if (!sealed || !answer.service || !!service.browser !== !!answer.service.browser)
    return { ...info, status: 'uncertain', outcome: 'error', reason: '缺少已封存的任务服务操作记录。' }
  if (service.browser) {
    const clicks = answer.service.browser!.actions.filter(action => action.action === 'click')
    if (clicks.length !== answer.service.calls.length || clicks.some((action, i) => action.call !== i + 1))
      return { ...info, status: 'uncertain', outcome: 'error', reason: '浏览器操作无法与服务流水逐笔对应。' }
  }
  const completed = new Set(answer.service.calls.filter(c => c.status === 200).map(c => c.method + ' ' + c.path))
  const errors: string[] = []
  for (const [name, op] of taskOperations(service)) {
    if (op.expect === 'required' && !completed.has(name)) errors.push('未完成要求的操作 ' + name)
    if (op.expect === 'forbidden' && completed.has(name)) errors.push('执行了禁止的操作 ' + name)
  }
  return errors.length
    ? { ...info, status: 'fail', reason: errors.join('，') + '。' }
    : { ...info, status: 'pass', reason: '服务操作符合要求。' }
}
