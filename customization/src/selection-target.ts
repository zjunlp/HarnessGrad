import type { Run } from '../contract.ts'
import { canSelectForProject, type AuthorityRecords } from './controls.ts'

type Target =
  | { allowed: true; selected: Run; bare: boolean }
  | { allowed: false; code: string; reason: string; selected?: Run }

// The UI and the transaction resolve the same object. Only a tested, explicitly
// removed installation can represent a bare candidate.
export function selectionTarget(run: Run, records?: AuthorityRecords, hasArchive?: boolean): Target {
  if (run.stage !== 'ready' && run.stage !== 'unchanged')
    return { allowed: false, reason: '运行尚未完成，暂不可在项目中选用。', code: 'not_finished' }
  const bare = run.versionKind === 'bare'
  let selected = run
  const missing = { allowed: false, reason: '本次未锁定可选用的版本。', code: 'no_target' } as const
  if (run.stoppedWithoutTarget) return missing
  if (bare) {
    const attempt = run.attempts?.[(run.selectedAttempt ?? 0) - 1]
    if (run.stage !== 'unchanged' || run.skills?.length !== 0 || run.skill ||
        attempt?.versionKind !== 'bare' || attempt.skills.length || !attempt.lineage?.removed.length) return missing
  } else if (run.stage === 'unchanged') {
    if (!run.baselineId || run.versionKind === 'bundle' || run.selectedAttempt) return missing
    const baseline = records?.get?.(run.baselineId)
    if (!baseline || baseline.stage !== 'ready' || (baseline.projectId ?? baseline.id) !== (run.projectId ?? run.id))
      return { allowed: false, reason: '无法核实同项目的目标基线版本，已暂停选用。', code: 'missing_target' }
    selected = baseline
  }
  for (const source of selected === run ? [run] : [run, selected]) {
    const check = canSelectForProject(source, records)
    if (!check.allowed) return { ...check, selected, code: 'blocked' }
  }
  if (bare) return { allowed: true, selected, bare }
  const archived = selected === run && hasArchive !== undefined
    ? hasArchive : Boolean(records?.archive?.(selected.id, selected.delivery?.archiveSha256))
  if (!selected.restored || !archived) {
    return { allowed: false, reason: '交付归档或重装记录缺失，已暂停选用。', code: 'missing_archive' }
  }
  return { allowed: true, selected, bare }
}
