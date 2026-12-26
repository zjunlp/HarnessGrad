import type { Harness, Run } from '../contract.ts'

export interface BaselineResolution {
  baselineId?: string
  incompatibleReason?: string
  isBareSelection?: true
}

function isSnapshotArchivedRun(run?: Pick<Run, 'restoreContinuity'>): boolean {
  return Boolean(run?.restoreContinuity?.mode === 'snapshot' || run?.restoreContinuity?.archived)
}

// The comparison is pinned at submission. Explicit choices and a pending
// clarification always take precedence over the project's moving selection.
// Never silently substitute an incompatible project selection, and exclude
// snapshot-archived runs from automatic default baseline inheritance (Plan §3.3).
export function resolveDefaultBaseline(
  parent: Run,
  harness: Harness = parent.harness ?? 'codex',
  version = parent.harnessVersion,
  reuseSkill = false,
  selectedRun?: Pick<Run, 'restoreContinuity'>,
): BaselineResolution {
  const selected =
    parent.projectSelection ??
    (parent.active && (parent.stage === 'ready' || parent.versionKind === 'bare')
      ? {
          id: parent.id,
          bare: parent.versionKind === 'bare',
          harness: parent.harness,
          harnessVersion: parent.harnessVersion,
        }
      : undefined)
  if (!selected) return {}
  if (selected.bare) {
    return { isBareSelection: true }
  }
  const targetArchived = selectedRun ? isSnapshotArchivedRun(selectedRun) : isSnapshotArchivedRun(parent)
  if (targetArchived) {
    return {
      incompatibleReason:
        '项目当前选用版本 ' +
        selected.id +
        ' 来自历史时点快照归档，已排除自动默认基线继承；如需复用作为对照基线，请显式传入 --baseline ' +
        selected.id +
        '（或显式指定 --baseline bare），由服务按当前许可核实。',
    }
  }
  if ((selected.harness ?? 'codex') !== harness || selected.harnessVersion !== version) {
    return {
      incompatibleReason:
        '项目当前选用版本 ' +
        selected.id +
        ' 对应 ' +
        (selected.harness ?? 'codex') +
        ' ' +
        selected.harnessVersion +
        '，与本次目标底座或版本不兼容，未自动沿用为对照基线，也未静默回退到裸底座（如需裸底座对照请显式传入 --baseline bare）。',
    }
  }
  if (reuseSkill && selected.id === parent.id) {
    return { incompatibleReason: '沿用当前选用版本自身作为候选时，不能同时以同一版本作为对照基线。' }
  }
  return { baselineId: selected.id }
}

export function defaultBaseline(
  parent: Run,
  harness = parent.harness ?? 'codex',
  version = parent.harnessVersion,
  reuseSkill = false,
  selectedRun?: Pick<Run, 'restoreContinuity'>,
) {
  return resolveDefaultBaseline(parent, harness, version, reuseSkill, selectedRun).baselineId
}

export function comparisonVersion(run: Run) {
  const id = run.variant || run.omitSkill ? run.parentId : run.baselineId
  const selected = run.projectSelection
  const differs = !!selected && (selected.bare ? !!id : id !== selected.id)
  return { id, differs }
}
