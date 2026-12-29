import type { Check, Comparison, ResearchEvidence, Run } from '../contract.ts'
import type { AcceptanceSpace } from './acceptance-contract.ts'
import { type AuthorityRecords, developmentFilesRevoked, isMaterialGroupRevokedLive } from './controls.ts'
import { caseEvidenceIds, findingHistory, linkedFindings } from './citation-links.ts'
import { researchSecret } from './research-privacy.ts'
import { RunCatalog } from './run-catalog.ts'
import type { Records } from './records.ts'

// A stored analysis can continue to cite a development attachment after a
// grant changes. Check the grant when reading, including during an open session.
export function canReadResearch(run: Pick<Run, 'id'> & Partial<Run>, records?: AuthorityRecords, privateWorkspace = false) {
  return (item: ResearchEvidence) => {
    if (!privateWorkspace && (item.id.startsWith('ace-') || item.sourceId?.startsWith('ace-') ||
        item.fileIds?.some(id => id.startsWith('ace-')) || item.sourceIds?.some(id => id.startsWith('ace-')) ||
        item.outputs?.some(output => output.id.startsWith('ace-')))) return false
    if (item.materials?.length && (isMaterialGroupRevokedLive(run, 'development-inputs', records) ||
        isMaterialGroupRevokedLive(records?.get?.(run.id), 'development-inputs', records))) return false
    if (item.pluginFiles?.length) {
      try {
        const live = records?.get?.(run.id)
        if (!live || !records || !('savedOriginals' in records)) return false
        const catalog = RunCatalog.forRun(live, records as Records)
        catalog.refreshRestrictions(run)
        if (item.pluginFiles.some(ref => catalog.original(ref).sha256 !== ref.sha256)) return false
      } catch { return false }
    }
    return !developmentFilesRevoked(run, item.developmentFiles, records)
  }
}

export function publicResearch(run: Run, records?: AuthorityRecords, allowed?: (entry: ResearchEvidence) => boolean) {
  const canRead = canReadResearch(run, records)
  const evidence = (run.evidence ?? []).filter(item => canRead(item) && (!allowed || allowed(item)) && !researchSecret(item))
  const visible = new Set(evidence.map(item => item.id))
  const findings = findingHistory(run.findings ?? [], item => !item.id.startsWith('ace-') && !researchSecret(item) &&
    (item.evidenceId ? visible.has(item.evidenceId) : item.relation === 'gap'))
  const documents = new Map(run.evidence?.filter(item => item.kind === 'document').map(item => [item.sourceId, item.id]))
  const sources = (run.sources ?? []).filter(item => {
    if (item.id?.startsWith('ace-') || researchSecret(item)) return false
    const document = item.id && documents.get(item.id)
    return !document || visible.has(document)
  })
  return { evidence, visible, findings, sources }
}

// Keep the association with a criterion without publishing local handles
// from the evaluator workspace. Never resolve an absent ID by name or URL.
export function publicTrialMaterials(
  materials: Check['trialMaterials'], visible: ReadonlySet<string>, includeFiles: boolean,
): Check['trialMaterials'] {
  if (!materials) return
  const evidenceIds = materials.evidenceIds?.filter(id => visible.has(id))
  const files = includeFiles && materials.files?.filter(file =>
    !file.id.startsWith('ace-') && (!file.evidenceId || visible.has(file.evidenceId)))
  const criterionEvidence = materials.criterionEvidence?.flatMap(({ criterion, evidenceIds }) => {
    const ids = evidenceIds.filter(id => visible.has(id))
    return ids.length ? [{ criterion, evidenceIds: ids }] : []
  })
  if (evidenceIds?.length || (files && files.length) || criterionEvidence?.length) return {
    ...(evidenceIds?.length && { evidenceIds }),
    ...(files && files.length && { files }),
    ...(criterionEvidence?.length && { criterionEvidence }),
  }
}

export function caseResearch(
  { visible, findings }: ReturnType<typeof publicResearch>, row: Pick<Comparison, 'check' | 'review'>,
) {
  const ids = caseEvidenceIds(row).filter(id => visible.has(id))
  const trialMaterials = publicTrialMaterials(row.check.trialMaterials, visible, true)
  const history = linkedFindings(findings, ids)
  return {
    ...(trialMaterials && { trialMaterials }),
    ...(ids.length && { sourceEvidenceIds: ids }),
    ...(history.length && { researchFindings: history }),
  }
}

// A supplemental grade can introduce new reference files. The original
// observation's permission alone cannot authorize those expected answers.
export function observationAssessmentsFor(
  run: Run, execution: string | undefined, records?: AuthorityRecords, space?: AcceptanceSpace,
): NonNullable<Run['observationAssessments']> {
  const reviews = space && space === run.acceptance ? space.field?.publicAssessments : undefined
  const entries = [...run.observationAssessments ?? [], ...reviews ?? []]
    .filter(a => execution === undefined || a.execution === execution)
  if (!entries.some(a => a.criteria.trialMaterials)) return entries
  const canRead = canReadResearch(run, records)
  const canReadPrivate = canReadResearch(run, records, true)
  const workspace = space?.resources
  const privateEvidence = workspace?.runId === run.id && workspace.spaceId === space?.id &&
    workspace.projectId === (run.projectId ?? run.id) ? workspace.evidence : undefined
  return entries.filter(entry => {
    const materials = entry.criteria.trialMaterials
    if (!materials) return true
    const own = reviews?.includes(entry)
    const allowed = (id: string) => run.evidence?.some(item => item.id === id && canRead(item)) ||
      (own && privateEvidence?.some(item => item.id === id && canReadPrivate(item)))
    return !materials.files?.some(file =>
      (!own && file.id.startsWith('ace-')) || (file.evidenceId && !allowed(file.evidenceId)) ||
      developmentFilesRevoked(run, file.developmentFiles, records)) &&
      !materials.evidenceIds?.some(id => !allowed(id)) &&
      !materials.criterionEvidence?.some(link => link.evidenceIds.some(id => !allowed(id)))
  })
}
