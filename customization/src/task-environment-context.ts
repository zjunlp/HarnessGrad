import type { Comparison, TaskReport } from '../contract.ts'
import { taskEnvironments } from './environments/catalog.ts'
import { SubmissionIssue } from './planner.ts'

// Only the profile selected on this task is relevant. Provider settings and
// the existence of other profiles (including reserved tasks) stay private.
export function environmentContext(id?: string) {
  if (id === undefined) return {}
  const environment = taskEnvironments().find(item => item.id === id)
  if (!environment) throw new SubmissionIssue('所选任务环境未在服务端登记，请核对配置。')
  return { environment }
}

export const environmentInstructions =
  '\nenvironment 是用户选定的任务环境。系统为每次作答准备同一配置的独立环境，并按组件实际执行结果核对。后续任务自动沿用，不要提交环境编号、环境配置或组件实现代码。可同时使用文件与本地服务。仅依据公开说明设计可在该环境完成的请求，不能虚构工具、初态、隐藏检查或运行结果。不能用文字回答或模拟服务代替真实操作。正文及文件内容另行核对。无文件交付时默认仍须提交正文，允许省略时指定 reply=optional。'

// Never forward provider-specific payloads or call digests to a model.
export function publicTaskReport({ id, components }: TaskReport) {
  return {
    id,
    components: components.map(({ id, type, status, reason, calls }) => ({
      id, type, status, reason, calls: calls.map(({ tool, ok }) => ({ tool, ok })),
    })),
  }
}

export function publicTrialAnswer(row: Comparison | undefined, side: 'original' | 'candidate') {
  if (row?.kind !== 'development') return
  const answer = row[side]
  if (!answer?.environment) return answer
  return { ...answer, environment: publicTaskReport(answer.environment) }
}
