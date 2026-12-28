import type { FileTask, Run } from '../contract.ts'
import { checkEnvironmentOutputs, planEnvironment, type EnvironmentPlan } from './environments/catalog.ts'
import { browserDigest } from './execution.ts'
import { deliveryPaths } from './file-contract.ts'
import type { Records } from './records.ts'

type Locks = Pick<Run, 'taskEnvironments' | 'browserEnvironment'>

// Automatic checks and an explicitly selected diagnostic use the same locks.
// A reference-only case can acquire its first lock when selected.
export function bindTaskEnvironment(
  locks: Locks, task?: FileTask, source?: Locks, plans = new Map<string, EnvironmentPlan>(),
) {
  if (!task) return
  const id = task.environment
  const plan = id && (plans.get(id) ?? planEnvironment(id))
  const browser = task.service?.browser && browserDigest()
  if (plan) checkEnvironmentOutputs(plan, deliveryPaths(task), task.environmentRequirement)
  for (const previous of [source, locks]) {
    const digest = id && previous?.taskEnvironments?.[id]
    if ((digest && plan && digest !== plan.digest) ||
        (browser && previous?.browserEnvironment && previous.browserEnvironment !== browser))
      throw new Error('任务环境不可用或版本已变化，请恢复原配置或重新提交材料。')
  }
  if (id && plan) {
    plans.set(id, plan)
    locks.taskEnvironments = { ...locks.taskEnvironments, [id]: plan.digest }
  }
  if (browser) locks.browserEnvironment = browser
}

export function bindSelectedEnvironment(run: Run, records: Records, groupId: string, task?: FileTask) {
  const origin = run.materialGroups?.find(g => g.id === groupId)?.sourceRunId
  const source = origin && records.get(origin, run.projectId)
  if (origin && !source) throw new Error('无法核实选测案例的来源环境。')
  bindTaskEnvironment(run, task, source || undefined)
}
