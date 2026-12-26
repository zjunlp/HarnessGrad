import { digest } from '../execution.ts'
import { inputDigest } from '../file-content.ts'
import { inventory } from '../evaluation/plan.ts'
import { CheckIssue } from '../trials.ts'
import { sourceFor } from './recompute.ts'
import { citation, type assemble } from './observations.ts'
import type { FieldLink, FieldReport, RequirementEvidence } from './types.ts'

type Snapshot = ReturnType<typeof assemble>
type Side = FieldLink['side']
const text = { type: 'string', minLength: 1 }
const sources = ['prompt', 'attachment', 'service', 'binary']
export const requirementEvidenceSchema = {
  type: 'array',
  description: '按用户要求记录实际覆盖。先用 inspect_records 看 input、check，引用已观察服务返回时还须看 actions。' +
    '逐项说明实际测量支持的范围、材料复用和反馈的影响。单版可证实失败，换版主张需同题对照。',
  items: {
    type: 'object', additionalProperties: false,
    required: ['cite', 'requirement', 'source', 'fact', 'basis', 'independent'],
    properties: {
      cite: { ...text, description: '核实过的首答 cite。共同输入事实只需提交一次，服务事实仅限实际看到该返回的版本。' },
      requirement: { ...text, description: '逐字引用 goal 或由目标明确授权的 reference 条款（requirements 或 crossCase）。' },
      source: { type: 'string', enum: sources },
      attachment: { ...text, description: '引用附件可填写 input.files.inputs 的原始路径。多份附件含同一引文时须指明出处。' },
      calculation: { type: 'integer', minimum: 1, description: '仅 binary 必填。用 recompute_records 单独核算该 cite，读取 attachment 指定的二进制输入并打印实际内容差异，填返回的 index。' },
      fact: { ...text, description: '本题请求、文本附件或实际服务返回中的原文。binary 须引核算 stdout 中的具体内容事实，摘要、文件名或大小不能证明实质差异。保留有意义的空白。' },
      basis: { ...text, description: '此事实如何检验该要求，新的事实具体改变了什么判断。看过答卷后补核须说明依据的原有约束和核对范围，事后新增的指标不能证明原要求已满足。' },
      independent: { type: 'boolean', description: '仅经核对来源和实质差异的 canVerify 首答可选 true。只描述覆盖或不确定填 false。' },
      provenance: { ...text, description: '独立时必填。说明输入来源、复用情况和判断独立性的依据。' },
      criterion: { ...text, description: '引用 check.findings 中的判项 id，无 id 时用判项 requirement。多项时必填。仅清单缺内容判据时可省略，先调阅 input、answer 和 check 并给出明确 batch 补核判断。' },
      whitespaceRequirement: { ...text, description: '只有空白变化时，逐字引用用户对格式有实质要求的原文，在 basis 说明影响。' },
    },
  },
}

const valid = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.isWellFormed()

export function bindRequirements(snapshot: Snapshot, entries: unknown): RequirementEvidence[] | undefined {
  if (entries === undefined) return
  if (!Array.isArray(entries)) throw new CheckIssue('请用 requirementEvidence 数组逐项提交依据。')
  return entries.map(entry => {
    const link = snapshot.aliases.get(entry?.cite)
    if (!link || Object.keys(entry).some(key => !Object.hasOwn(requirementEvidenceSchema.items.properties, key)))
      throw new CheckIssue('请核对 requirementEvidence 字段及当前答卷 cite。')
    return { ...entry, observation: link.observation }
  })
}

export type SideDailyEvidence = {
  /** First-attempt verified non-observeOnly comparisons using the exact daily wording. */
  measured: number[]
  /** Subset of `measured` with independent verification eligibility (not reused/disputed/invalid). */
  independent: number[]
  /** Subset of `measured` with a passing result (regardless of independence). */
  passed: number[]
  /** Subset of `independent` with a passing result (feeds `coverage.daily`). */
  independentPassed: number[]
  /** Subset of `independent` with a failing result. */
  independentFailed: number[]
  /** Subset of `independent` with an unverified/unknown result. */
  independentUnverified: number[]
}

export type DailyEvidenceBreakdown = {
  candidate: SideDailyEvidence
  original: SideDailyEvidence
}

function emptySideDaily(): SideDailyEvidence {
  return {
    measured: [],
    independent: [],
    passed: [],
    independentPassed: [],
    independentFailed: [],
    independentUnverified: [],
  }
}

function pushUnique(list: number[], value: number) {
  if (!list.includes(value)) list.push(value)
}

function sortSideDaily(bucket: SideDailyEvidence, asc: (a: number, b: number) => number) {
  bucket.measured.sort(asc)
  bucket.independent.sort(asc)
  bucket.passed.sort(asc)
  bucket.independentPassed.sort(asc)
  bucket.independentFailed.sort(asc)
  bucket.independentUnverified.sort(asc)
}

// Separate verbatim daily-wording measurement, independence, and passing so
// callers can distinguish "not measured", "measured on reused/non-independent
// inputs", and "independently measured but failed/unverified".
export function dailyEvidenceBreakdown(
  snapshot: Snapshot,
  report: FieldReport,
  reviewed: ReadonlyMap<string, boolean>,
): DailyEvidenceBreakdown | undefined {
  if (!snapshot.index.coverage.daily) return undefined
  const breakdown: DailyEvidenceBreakdown = {
    candidate: emptySideDaily(),
    original: emptySideDaily(),
  }
  const reusedFileComparisons = new Set(snapshot.index.coverage.reusedFiles?.map(r => r.comparison) ?? [])
  const disputes = new Set(report.disputes?.map(d => d.link.comparison))
  const asc = (a: number, b: number) => a - b

  for (const source of snapshot.sources.values()) {
    if (source.repeat || !source.verified || source.row.observeOnly || !source.daily) continue
    const { row, comparison, side } = source
    const bucket = breakdown[side]
    pushUnique(bucket.measured, comparison)

    const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
    const validGrading =
      !row.grading || (row.grading.status === 'validated' && row.grading.version === verdict?.version)
    const hasIndependentCoverage =
      !row.review?.independentCoverage || row.review.independentCoverage.length > 0
    const isIndependent =
      Boolean(source.eligible) &&
      !disputes.has(comparison) &&
      !reusedFileComparisons.has(comparison) &&
      validGrading &&
      hasIndependentCoverage

    let outcome: 'pass' | 'fail' | 'unverified' = 'unverified'
    if (source.status === 'pass') outcome = 'pass'
    else if (source.status === 'fail') outcome = 'fail'
    else if (source.status === 'unknown') {
      const obsId = snapshot.aliases.get(citation(source))?.observation
      if (obsId && reviewed.has(obsId)) {
        outcome = reviewed.get(obsId) === true ? 'pass' : 'fail'
      }
    }

    if (outcome === 'pass') pushUnique(bucket.passed, comparison)
    if (isIndependent) {
      pushUnique(bucket.independent, comparison)
      if (outcome === 'pass') pushUnique(bucket.independentPassed, comparison)
      else if (outcome === 'fail') pushUnique(bucket.independentFailed, comparison)
      else pushUnique(bucket.independentUnverified, comparison)
    }
  }

  sortSideDaily(breakdown.candidate, asc)
  sortSideDaily(breakdown.original, asc)
  return breakdown
}

// Compute independent, daily, and reviewer-settled pair coverage directly from
// actual measured execution/verdict records, while keeping requirementEvidence
// strictly for authenticating explicit requirement <-> evidence linkages (never
// letting omitted or partial requirementEvidence erase measured execution facts).
export function verifiedCoverage(snapshot: Snapshot, report: FieldReport, reviewed: ReadonlyMap<string, boolean>) {
  const reviewedPairs = new Set<number>()
  const reviewable = new Set(snapshot.index.coverage.reviewablePairs)
  const dailyBreakdown = dailyEvidenceBreakdown(snapshot, report, reviewed)
  const daily = dailyBreakdown && {
    candidate: [...dailyBreakdown.candidate.independentPassed],
    original: [...dailyBreakdown.original.independentPassed],
  }
  const verified = { candidate: new Set<number>(), original: new Set<number>(), paired: new Set<number>(), gains: new Set<number>() }
  const reusedFileComparisons = new Set(snapshot.index.coverage.reusedFiles?.map(r => r.comparison) ?? [])
  const disputes = new Set(report.disputes?.map(d => d.link.comparison))
  const authorized = (quote: unknown): quote is string => {
    if (!valid(quote) || !snapshot.requirements.length) return false
    const norm = quote.replace(/\s+/gu, ' ').trim()
    return snapshot.requirements.some(req => req.includes(quote) || req.replace(/\s+/gu, ' ').includes(norm))
  }
  const addDaily = (version: Side, comparison: number) => {
    if (daily && !daily[version].includes(comparison)) daily[version].push(comparison)
  }
  const recordMeasured = (version: Side, comparison: number, requested: boolean | undefined, pass: boolean) => {
    verified[version].add(comparison)
    if (requested && pass) addDaily(version, comparison)
  }

  // 1. Execution-derived independent coverage directly from sealed records.
  //    Measurement, independence, and pass/fail status are kept distinct;
  //    only independently measured passing daily checks enter `coverage.daily`.
  for (const source of snapshot.sources.values()) {
    if (source.repeat || !source.verified || !source.eligible || source.row.observeOnly) continue
    const { row, comparison, side, daily: requested } = source
    if (disputes.has(comparison) || reusedFileComparisons.has(comparison)) continue
    const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
    if (row.grading && (row.grading.status !== 'validated' || row.grading.version !== verdict?.version)) continue
    if (row.review?.independentCoverage && row.review.independentCoverage.length === 0) continue
    if (source.status === 'pass' || source.status === 'fail') {
      recordMeasured(side, comparison, requested, source.status === 'pass')
    } else if (source.status === 'unknown') {
      const obsId = snapshot.aliases.get(citation(source))?.observation
      if (obsId && reviewed.has(obsId)) {
        recordMeasured(side, comparison, requested, reviewed.get(obsId) === true)
      }
    }
  }

  for (const pair of snapshot.index.changes) {
    const comparison = pair.comparison
    if (disputes.has(comparison)) continue
    const cand = snapshot.sources.get([comparison, 'candidate', 0].join('/'))
    const orig = snapshot.sources.get([comparison, 'original', 0].join('/'))
    if (!cand || !orig || cand.status === 'unknown' || orig.status === 'unknown') continue
    if (!verified.candidate.has(comparison) || !verified.original.has(comparison)) continue
    verified.paired.add(comparison)
    const indep = cand.row.review?.independentCoverage
    const relevantChecks = indep ? pair.checks.filter(c => indep.includes(c.label)) : pair.checks
    const hasGain = relevantChecks.length
      ? relevantChecks.some(c => c.change === 'fixed')
      : !indep && cand.row.originalVerdict?.status === 'fail' && cand.row.candidateVerdict?.status === 'pass'
    if (hasGain) verified.gains.add(comparison)
  }

  for (const comparison of reviewable) {
    if (disputes.has(comparison)) continue
    if (verified.candidate.has(comparison) && verified.original.has(comparison)) {
      reviewedPairs.add(comparison)
    }
  }

  // 2. Authenticate any explicit requirement <-> evidence linkages supplied by the reviewer.
  for (const entry of report.requirementEvidence ?? []) {
    const { cite, requirement, source, attachment, calculation, fact, basis, independent, provenance, whitespaceRequirement, criterion } = entry
    const item = sourceFor(snapshot, cite)
    if (!item || item.repeat || item.row.observeOnly || snapshot.aliases.get(cite)?.observation !== entry.observation ||
        !authorized(requirement) || !sources.includes(source) ||
        (source !== 'binary' && (calculation !== undefined ||
          (attachment !== undefined && (source !== 'attachment' || !valid(attachment))))) ||
        typeof fact !== 'string' || !fact.length || !fact.isWellFormed() || (!fact.trim() && !whitespaceRequirement) ||
        !valid(basis) || typeof independent !== 'boolean' || (criterion !== undefined && !valid(criterion)) ||
        (whitespaceRequirement !== undefined && !authorized(whitespaceRequirement)) ||
        (provenance !== undefined && !valid(provenance)))
      throw new CheckIssue('请在 requirementEvidence 引用已核实的计分首答和目标要求，并说明实际覆盖依据。')
    const { row, comparison, side, daily: requested } = item
    const read = new Set(snapshot.access?.flatMap(a =>
      a.delivered?.includes(snapshot.readIds.get(cite)!) ? a.sections : []))
    if (!read.has('input') || !read.has('check') || (source === 'service' && !read.has('actions')))
      throw new CheckIssue(cite + ' 请先用 inspect_records 查看 input 和 check，引用服务返回时也须查看 actions。')
    let matches = item.facts?.filter(f => f.source === source &&
      (attachment === undefined || f.attachment === attachment))
    if (source === 'binary') {
      if (!valid(attachment) || typeof calculation !== 'number' || !Number.isSafeInteger(calculation) || calculation < 1)
        throw new CheckIssue(cite + ' 请指明二进制输入路径 attachment 和核算编号 calculation。')
      const stdout = item.binaryInputs?.has(attachment) && snapshot.binaryCalculation(cite, attachment, calculation)
      if (!stdout)
        throw new CheckIssue(cite + ' 请用 recompute_records 单独读取该答卷的二进制输入，核对 attachment 和 calculation。')
      const body = row.check.fileTask!.inputs[attachment]
      if (independent && [digest(body), inputDigest(body, 'base64')].includes(fact.trim().toLowerCase()))
        throw new CheckIssue(cite + ' 附件摘要只能标识文件。请说明实际内容事实与差异。')
      matches = [{ source, attachment, value: stdout }]
    }
    if (!matches?.length) throw new CheckIssue(cite + ' 所引用的来源（prompt、attachment 或 service）在本题记录中不存在。')
    if (source === 'attachment' && attachment === undefined && matches.length > 1)
      throw new CheckIssue(cite + ' 本题有多份附件，请在 attachment 指明原始路径。')
    if (!independent) continue
    if (!item.eligible || disputes.has(comparison) || !valid(provenance))
      throw new CheckIssue(cite + ' 缺少独立来源依据、有效的新测量或明确无争议的判分。仅描述覆盖请填 independent=false。')
    const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
    const findings = verdict?.findings ?? []
    if (row.grading && (row.grading.status !== 'validated' || row.grading.version !== verdict?.version))
      throw new CheckIssue(cite + ' 的判据版本未通过核对。')
    const manual = item.status === 'unknown'
    if (manual && (!reviewed.has(entry.observation) || (criterion !== undefined && criterion !== inventory.id)))
      throw new CheckIssue(cite + ' 缺内容判据。请核对 input、answer 和交付文件，明确给出 batch 补核判断，criterion 可省略。')
    const checks = findings.filter(f => criterion === undefined || (f.id ?? f.requirement) === criterion)
    const checked = checks[0]
    if (!manual && (findings.length || criterion !== undefined)) {
      if (checks.length !== 1 || checked.contextOnly || checked.invalidCriterion ||
          !['pass','fail'].includes(checked.status) || (checked.outcome && checked.outcome !== checked.status))
        throw new CheckIssue(cite + ' 请在 criterion 引用一个已明确判分的有效判项。')
    }
    recordMeasured(side, comparison, requested, manual ? reviewed.get(entry.observation)! : item.status === 'pass')
    const paired = snapshot.index.changes.find(p => p.comparison === comparison)
    if (!paired && !reviewable.has(comparison)) continue
    const other = side === 'candidate' ? 'original' : 'candidate'
    const peer = snapshot.sources.get([comparison, other, 0].join('/'))
    if (!peer?.eligible || (paired && (manual || peer.status === 'unknown'))) continue
    // Only a shared observation supports both versions. A legitimate
    // decision not to call a service leaves the other score untouched.
    if (source === 'service' && !peer.facts?.some(p => p.source === 'service' && matches.some(m => m.value === p.value)))
      continue
    if (!paired) {
      const peerId = snapshot.aliases.get(citation(peer))!.observation
      const pass = peer.status === 'unknown' ? reviewed.get(peerId) : peer.status === 'pass'
      if (pass === undefined) continue
      recordMeasured(other, comparison, requested, pass)
      reviewedPairs.add(comparison)
      continue
    }
    const check = checked && paired.checks.find(c => c.id === (checked.id ?? checked.requirement))
    if (checked && (!check || check.change === 'unknown')) continue
    recordMeasured(other, comparison, requested, peer.status === 'pass')
    verified.paired.add(comparison)
    if (check ? check.change === 'fixed' : row.originalVerdict?.status === 'fail' && row.candidateVerdict?.status === 'pass')
      verified.gains.add(comparison)
  }

  const asc = (a: number, b: number) => a - b
  if (daily) {
    daily.candidate.sort(asc)
    daily.original.sort(asc)
  }
  const independent = {
    candidate: [...verified.candidate].sort(asc),
    original: [...verified.original].sort(asc),
    paired: [...verified.paired].sort(asc),
    gains: [...verified.gains].sort(asc),
  }
  return {
    ...snapshot.index.coverage,
    independent,
    ...(daily && { daily }),
    ...(reviewedPairs.size && { reviewedIndependentPairs: [...reviewedPairs].sort(asc) }),
  }
}
