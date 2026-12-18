import type { Run, Skill } from '../../../contract.ts'
import type { AcceptanceCondition, AcceptanceSpace } from '../../acceptance-contract.ts'
import { awaitingPlan } from '../../private-plan.ts'

export { requirementFields, requirementInstructions } from './register.ts'

// Same inventory as inspect_component. An unavailable prior installation
// cannot be treated as a known empty installation.
export function componentInventory(run: Run, space: AcceptanceSpace, prior?: Skill[]) {
  const baseline = prior ?? (run.baselineId || run.variant || run.omitSkill ? undefined : [])
  const selected = space.candidate ? run.attempts?.[space.candidate - 1]?.skills ?? run.skills : baseline
  return { baseline, selected }
}

function preflight(condition: AcceptanceCondition, components: 'pending' | 'unknown' | 'empty' | 'available', baselineKnown: boolean) {
  switch (condition.kind) {
    case 'behavior':
      return { subject: '答题结果', tool: 'run_case', ...(condition.verification === 'stability' && { repeat: 'repeat_case' }) }
    case 'execution':
      return { subject: '实际答题过程', tool: 'inspect_execution', limit: '只记录可观测的读取、命令和执行结果，不能审查临时代码。' }
    case 'research':
      return { subject: '主 Agent 查阅记录', tool: 'inspect_research' }
    case 'source':
      return { subject: '来源与引用', tool: 'inspect_citation' }
    case 'artifact': {
      const scope = condition.artifactScope
      if (scope === 'internal') return { subject: '底座内部或临时程序', limit: '当前无法读取实现，不能用组件文件或答卷代证。' }
      const subject = !scope ? '交付组件或脚本' : {
        new: '新增或修改的组件', delivered: '实际安装的组件', required: '必交组件', implementation: '组件实现',
      }[scope]
      const check = { subject, tool: 'inspect_component' }
      if (components === 'pending') return { ...check, limit: '正式核对时读取锁定版本清单。' }
      if (components === 'unknown') return { ...check, limit: '清单未知，不能认定没有组件。' }
      if (scope === 'new' && !baselineKnown) return { ...check, limit: '原版未知，无法确认哪些组件发生变化。' }
      if (components === 'empty') {
        if (scope === 'required') return { ...check, limit: '请用清单核实必交物件是否缺失。' }
        if (scope === 'new' || scope === 'delivered') return { ...check, limit: '请用清单核实是否适用。' }
        return { ...check, limit: '没有可审查的组件实现。' }
      }
      return check
    }
  }
}

// This preview describes possible checks, never a measurement. In particular
// the blind planner cannot discover the selected version or component count.
export function requirementCapabilities(run: Run, space: AcceptanceSpace, prior?: Skill[]) {
  const blind = space.status === 'preparing' || space.status === 'prepared' || awaitingPlan(run, space)
  const inventory = blind ? undefined : componentInventory(run, space, prior)
  const components = !inventory ? 'pending' : !inventory.selected ? 'unknown' : inventory.selected.length ? 'available' : 'empty'
  const baselineKnown = !!inventory?.baseline
  const preferences = space.considerations?.filter(c => c.scope === 'preference')
  const context = space.considerations?.filter(c => c.scope === 'context' || c.scope === 'permission')
  return {
    capabilities: {
      components,
      ...(inventory && { baselineKnown }),
      inspectable: ['behavior', 'execution', 'artifact', 'research', 'source'],
      unavailable: ['底座内部实现', '未留存的临时代码'],
    },
    preflight: space.conditions.map(c => ({ id: c.id, ...preflight(c, components, baselineKnown) })),
    ...(preferences?.length && { preferences }),
    ...(context?.length && { context }),
  }
}

export function considerationReport(space: AcceptanceSpace, label: (value: string) => string) {
  const considerations = space.considerations?.filter(c => c.scope !== 'diagnostic').map(c => ({
    scope: c.scope,
    source: c.source,
    requirement: label(c.requirement),
    description: label(c.description),
    ...(c.kind && { kind: c.kind }),
    ...(c.method && { method: label(c.method) }),
  }))
  return considerations?.length ? { considerations } : {}
}
