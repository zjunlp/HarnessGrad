import type { Check } from '../contract.ts'
import { boundMethods } from './evaluation/bindings.ts'
import { SubmissionIssue } from './planner.ts'
import { evidenceIds } from './research-review.ts'

type Materials = NonNullable<Check['trialMaterials']>

export const criterionEvidenceSchema = {
  type: 'array',
  description: '可选。按判项 id 指明实际采用的本题依据编号。默认正文为 Q1，文件为 @file:路径。不要推测未用过的依据。',
  items: {
    type: 'object', additionalProperties: false, required: ['criterion', 'evidenceIds'],
    properties: {
      criterion: { type: 'string', minLength: 1 },
      evidenceIds: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 } },
    },
  },
}

export function readCriterionEvidence(value: unknown): Materials['criterionEvidence'] {
  if (value === undefined) return
  if (!Array.isArray(value)) throw new SubmissionIssue('请用数组提供 criterionEvidence。')
  if (!value.length) return
  const seen = new Set<string>()
  return value.map(item => {
    const ids = evidenceIds(item?.evidenceIds)
    if (!ids?.length || typeof item.criterion !== 'string' || !item.criterion.trim() || seen.has(item.criterion))
      throw new SubmissionIssue('请为每个判项提供一次非空的依据编号列表。')
    seen.add(item.criterion)
    return { criterion: item.criterion, evidenceIds: ids }
  })
}

function selected(materials?: Materials) {
  return new Set([...(materials?.evidenceIds ?? []), ...(materials?.files ?? []).flatMap(f => f.evidenceId ? [f.evidenceId] : [])])
}

export function citationFields(materials?: Materials) {
  return selected(materials).size ? { criterionEvidence: criterionEvidenceSchema } : {}
}

export function verifyCitations(check: Check) {
  const materials = check.trialMaterials
  if (!materials?.criterionEvidence?.length) return
  const methods = new Set(boundMethods(check).map(m => m.id))
  const allowed = selected(materials)
  for (const { criterion, evidenceIds } of materials.criterionEvidence) {
    if (!methods.has(criterion) || evidenceIds.some(id => !allowed.has(id)))
      throw new SubmissionIssue('判项引用须对应本题实际判项和已选依据。请核对 criterionEvidence。')
  }
}

// A revised case draft may reuse an ID for a different criterion.
// Never mutate a previous measurement's associations.
export function retainCitations(previous: Check, next: Check) {
  const materials = previous.trialMaterials
  if (!materials?.criterionEvidence?.length) return
  const before = new Map(boundMethods(previous).map(m => [m.id, m.dependency]))
  const methods = boundMethods(next)
  const retained = materials.criterionEvidence.filter(({ criterion }) =>
    methods.some(m => m.id === criterion && m.dependency && m.dependency === before.get(criterion)))
  next.trialMaterials = { ...materials }
  if (retained.length) next.trialMaterials.criterionEvidence = retained
  else delete next.trialMaterials.criterionEvidence
}

export function derivedCheck(check: Check, materials: Materials | undefined, refs: unknown) {
  const criterionEvidence = readCriterionEvidence(refs)
  if (criterionEvidence) {
    check.trialMaterials = { ...materials, criterionEvidence }
    verifyCitations(check)
  }
  return check
}
