import { digest } from '../execution.ts'
import {
  describeChoices,
  selectionFor,
  type FieldChoices,
  type ScopedReplacementChoice,
  type ScopedReuseChoice,
} from './choice-contract.ts'
import { verifiedCoverage } from './qualification.ts'
import { contentGap } from './content-gap.ts'
import { sameDeployment } from '../contrast-contract.ts'
import { comparisonCaseId } from '../opinions.ts'
import { sourceFor } from './recompute.ts'
import { CheckIssue } from '../trials.ts'
import type { assemble } from './observations.ts'
import type { FieldLink, FieldReport, OpinionTarget } from './types.ts'

type Snapshot = ReturnType<typeof assemble>
type Finding = FieldReport['findings'][number]

export function enrichFieldLink(snapshot: Snapshot, link: FieldLink): FieldLink {
  const source = snapshot.sources.get([link.comparison, link.side, link.repeat ?? 0].join('/'))
  const caseId = link.caseId ?? comparisonCaseId(source?.row)
  const executionId = link.executionId ?? source?.row.executionIds?.[link.side]
  const sourceRunId = link.sourceRunId ?? source?.row.sourceRunId
  const criteriaVersion = link.criteriaVersion ?? source?.row.grading?.version
  const verdict = source ? (source.side === 'candidate' ? source.row.candidateVerdict : source.row.originalVerdict) : undefined
  const evaluationVersion = link.evaluationVersion ?? verdict?.version
  return {
    comparison: link.comparison,
    ...(caseId && { caseId }),
    side: link.side,
    ...(link.repeat !== undefined && { repeat: link.repeat }),
    ...(executionId && { executionId }),
    ...(sourceRunId && { sourceRunId }),
    ...(criteriaVersion && { criteriaVersion }),
    ...(evaluationVersion && { evaluationVersion }),
    observation: link.observation,
  }
}

function inferTarget(links: FieldLink[]): OpinionTarget {
  if (!links.length) return { kind: 'run' }
  const sides = [...new Set(links.map((l) => l.side))] as ('candidate' | 'original')[]
  if (sides.length === 2) return { kind: 'comparison', sides }
  if (sides[0] === 'candidate') return { kind: 'candidate', side: 'candidate' }
  return { kind: 'baseline', side: 'original' }
}

// The reviewer chooses the action. Its evidence is local to the finding.
// Multiple conditional reuse/replacement opinions may coexist per version.
// A permission note or a positive score from another task cannot supply it.
export function projectChoices(snapshot: Snapshot, report: FieldReport) {
  const { index, aliases } = snapshot
  const selected = snapshot.report.scope.subject
  const views = new Map(report.observations?.map(o => [[o.comparison, o.side, o.repeat].join('/'), o]))
  const disputed = new Set(report.disputes?.filter(d => !d.ungraded).map(d => d.link.comparison))
  const batch = new Map<string, Finding['assessment']>()
  const current = new Map(index.list.filter(row => row.inspectable).map(row => {
    const link = aliases.get(row.cite)!
    return [link.observation, link] as const
  }))
  const usedIds = new Set(
    report.findings.map(f => f.id?.trim()).filter((id): id is string => Boolean(id)),
  )
  let nextId = 1
  const allocateId = () => {
    while (usedIds.has(`F-${nextId}`)) nextId++
    const id = `F-${nextId++}`
    usedIds.add(id)
    return id
  }
  const normalizedFindings = report.findings.map((f) => {
    const hasLinks = f.links.length > 0
    const hasOriginalRefs = (f.originalRefs?.length ?? 0) > 0
    if (!hasLinks && !hasOriginalRefs) {
      throw new CheckIssue('引用与当前答卷不符，请核对。')
    }
    if (
      hasLinks &&
      (new Set(f.links.map(l => l.observation)).size !== f.links.length ||
        f.links.some(l => {
          const sealed = current.get(l.observation)
          return !sealed || l.comparison !== sealed.comparison || l.side !== sealed.side || l.repeat !== sealed.repeat
        }))
    ) {
      throw new CheckIssue('引用与当前答卷不符，请核对。')
    }
    if (f.assessment) {
      if (!hasLinks) {
        throw new CheckIssue('batch 的整体使用判断需要引用当前答卷。')
      }
      for (const link of f.links) {
        const previous = batch.get(link.observation)
        if (previous && previous !== f.assessment) {
          throw new CheckIssue('同一答卷的整体使用判断矛盾。局部优缺点可另列事实，省略 assessment。')
        }
        batch.set(link.observation, f.assessment)
      }
    }
    const links = f.links.map(l => enrichFieldLink(snapshot, l))
    const id = f.id?.trim() || allocateId()
    const condition = typeof f.condition === 'string' && f.condition.trim() ? f.condition.trim() : undefined
    return {
      ...f,
      id,
      author: f.author ?? ('reviewer' as const),
      target: f.target ?? inferTarget(links),
      ...(condition !== undefined ? { condition } : {}),
      links,
    }
  })

  const choices: FieldChoices = { batch: { ready: 0, reviewed: 0, hold: 0, open: 0 }, reuse: [], replacement: [] }
  const unresolved = new Map<string, string>()
  const recheckBindings: Record<string, string> = {}
  const supported = new Set<string>()
  const trialEvidence = new Set<string>()
  const paired = new Set(index.paired)
  const settled = new Set<string>()
  const reviewable = new Set(index.coverage.reviewablePairs)
  const reviewed = new Map<string, boolean>()
  const judgments = new Map<string, Finding['assessment']>()
  const reserved = new Set<number>()
  for (const row of index.list) {
    const { cite, side, comparison, repeat, status } = row
    const id = aliases.get(cite)!.observation
    const assessment = batch.get(id)
    const view = views.get([comparison, side, repeat].join('/'))
    const rechecks = snapshot.sources.get([comparison, side, repeat ?? 0].join('/'))?.serviceRechecks
    if (rechecks?.length) {
      recheckBindings[id] = digest(rechecks)
      if (rechecks.some(r => r.current && r.finding.status !== 'pass') &&
          (!view?.delivered.includes('check') || !view.delivered.includes('actions') ||
            (assessment !== 'violates' && assessment !== 'meets'))) {
        const issue = cite + ' 有当前解释下未通过的操作复核。请调阅 check.serviceRechecks 和 actions，在 batch 给出明确判断并解释差异，或暂缓建议。'
        if (assessment === 'meets') throw new CheckIssue(issue)
        unresolved.set(id, issue)
      }
    }
    const contested = disputed.has(comparison)
    const evaluated = row.inspectable && !contested && (status === 'fail' || status === 'pass')
    if (evaluated && !repeat && paired.has(comparison)) settled.add(id)
    // A missing file-content check is different from a failed or disputed
    // check. The reviewer's own conclusion never changes the recorded grade.
    const source = !contested && status === 'unknown' && view?.files?.missingCriteria
      ? sourceFor(snapshot, cite) : undefined
    const gap = source && contentGap(source.row, side) &&
      !index.coverage.referenceReviews?.some(r => r.comparison === comparison && r.outcome === 'unresolved')
    const read = view?.delivered.includes('input') && view.delivered.includes('answer')
    // A reviewer may suggest a bounded trial on the strength of a delivered
    // observation. It never supplies a positive grade, batch or switch vote.
    if (row.observeOnly) {
      if (assessment === 'meets') throw new CheckIssue(cite + ' 仅供观察，不能确认整份通过。可记录事实或用 trial 说明试用条件。')
      const observed = sourceFor(snapshot, cite)
      if (read && observed && !assessment && !contested && !observed.row.error &&
          (!observed.hasActions || view?.delivered.includes('actions'))) trialEvidence.add(id)
    }
    const binary = view?.files?.binary
    const computed = binary ? !!binary.fetched?.allFiles : !!view?.calculationIds.length
    // Inspection shows only binary metadata. An opinion on the entire
    // delivery needs a fetch of each ungraded binary output. An input may
    // be irrelevant and a single defect can justify a negative judgment.
    if (gap && assessment === 'meets' && binary?.ungradedArtifacts &&
        binary.fetched?.ungradedArtifacts !== binary.ungradedArtifacts)
      throw new CheckIssue(cite + ' 有缺少判据的二进制交付物尚无取值记录。请用 recompute_records 核对相应 artifacts，或只说明已核实的范围。')
    // A successful script may print a constant or touch only one file.
    // Post-observation checks supplement the review of the original task
    // and delivery. They cannot substitute for that review.
    const supplement = gap && assessment === 'meets' && read
    const judged = !repeat && gap && (assessment === 'meets' || assessment === 'violates')
    if (judged && reviewable.has(comparison) && source?.observationKey) {
      const key = comparison + '/' + source.observationKey
      const prior = judgments.get(key)
      if (prior && prior !== assessment)
        throw new CheckIssue('同题的交付内容和操作相同，补核结论却相反。请核对答卷。耗时和实现差异可作为换版理由单列。')
      judgments.set(key, assessment)
    }
    // A calculation may have received a whole bundle and read only one item.
    // Switching additionally needs a delivered view and an explicit judgment.
    if (judged && read && view && source && (!source.hasActions || view.delivered.includes('actions'))) {
      // Closed reports predating file telemetry retain their original scope.
      const withBinary = binary || Object.keys(source.row[source.side]?.artifactEncodings ?? {}).length ||
        Object.keys(source.row.check.fileTask?.encodings ?? {}).length
      if (!withBinary || computed) reviewed.set(id, assessment === 'meets')
    }
    // A reviewer may be unsure about using a successful answer as-is, yet
    // consider its measured result a reason to run a bounded trial.
    if (supplement || (evaluated && status === 'pass' && assessment !== 'violates')) trialEvidence.add(id)
    if (supplement || (evaluated && status === 'pass' && (!assessment || assessment === 'meets'))) supported.add(id)
    if (assessment === 'meets' && !supported.has(id) && !contested)
      throw new CheckIssue(cite + ' 的记录无法确认整份可用。判分有误请提交 disputes。缺内容判据可核对输入和答卷。只说明局部事实时省略 assessment。')
    if (side !== selected || repeat) continue
    if (row.reserved) reserved.add(row.reserved)
    if (supplement) choices.batch.reviewed++
    else if (assessment === 'meets' && supported.has(id)) choices.batch.ready++
    else if (assessment === 'violates' || (evaluated && status === 'fail')) choices.batch.hold++
    else choices.batch.open++
  }
  choices.batch.open += index.coverage.missing.filter(n => !reserved.has(n)).length
  const allReviewedPairs = new Set<number>()
  for (const finding of normalizedFindings) {
    const { id: findingId, area, action, links, condition, target } = finding
    if (!action || action === 'defer') continue
    if (action !== 'avoid') for (const link of links) {
      const issue = unresolved.get(link.observation)
      if (issue) throw new CheckIssue(issue)
    }
    const positive = (link: FieldLink) => supported.has(link.observation)
    if (area === 'reuse' && (action === 'trial' || action === 'use' || action === 'avoid')) {
      let side: FieldLink['side']
      if (links.length) {
        side = links[0].side
        if (links.some(link => link.side !== side))
          throw new CheckIssue('单条后续使用建议只引用同一版本的答卷。如需跨版本对比请在 replacement 说明。')
      } else if (action === 'avoid' && (target?.kind === 'candidate' || target?.kind === 'baseline')) {
        side = target.side
      } else {
        throw new CheckIssue('给出使用建议需要引用对应版本的答卷。')
      }
      if (action === 'trial' && !links.some(link => trialEvidence.has(link.observation)))
        throw new CheckIssue('有限试用需要本版的正面依据。可以同条引用失败或未确认的答卷，说明试用范围。')
      if (action === 'use' && (!links.length || !links.every(positive)))
        throw new CheckIssue('建议使用须有相应答卷支持。仅建议试用可填 trial 并说明成功和失败的条件。')
      const entry: ScopedReuseChoice = {
        findingId,
        side,
        action,
        ...(condition && { condition }),
      }
      choices.reuse.push(entry)
    } else if (area === 'replacement' && (action === 'replace' || action === 'retain' || action === 'split')) {
      if (sameDeployment(index.deploymentScope))
        throw new CheckIssue('两版实际部署相同，重复作答不能支持换版判断。请省略 action 或用 defer，另列本批可用性和复用条件。')
      if (!links.length)
        throw new CheckIssue('换版判断须在同条引用条件可比、结果明确且无争议的同题双方首答。')
      const groups = new Set(links.map(link => link.comparison))
      // Repeats describe variability. They cannot supply, invalidate or
      // increase the number of matched first answers.
      const first = links.filter(link => !link.repeat)
      const withReview = new Set(first.filter(link => reviewable.has(link.comparison)).map(link => link.comparison))
      const resolved = (link: FieldLink) => {
        if (!reviewable.has(link.comparison)) return settled.has(link.observation)
        const verdict = batch.get(link.observation)
        const view = views.get([link.comparison, link.side, undefined].join('/'))
        if (disputed.has(link.comparison) || !view) return false
        if (view.recorded === 'unknown') return reviewed.has(link.observation)
        return view.recorded === 'pass' ? verdict !== 'violates' && verdict !== 'undetermined' :
          view.recorded === 'fail' && verdict !== 'meets' && verdict !== 'undetermined'
      }
      if (first.length !== 2 * groups.size || !first.every(resolved))
        throw new CheckIssue('换版判断须在同条引用条件可比、结果明确且无争议的同题双方首答。补核缺内容判据的答卷请先调阅 input 和 answer，二进制还需复算，并逐份给出 batch 判断。未决定用 defer。')
      for (const comp of withReview) allReviewedPairs.add(comp)
      for (const side of ['candidate', 'original'] as const) {
        const cited = first.filter(link => link.side === side)
        const recommended = action === 'replace' ? 'candidate' : 'original'
        const supportedHere = action === 'split' ? cited.some(positive) : side !== recommended || cited.every(positive)
        if (!supportedHere)
          throw new CheckIssue('推荐范围内的对照须支持被推荐的版本。仅有失败答卷的版本不能推荐。范围外的反例可另列 batch 或用 defer 说明，同题的相反复答仍须一并引用。')
      }
      // A repeat cannot turn a failed first attempt into a gain. A positive
      // recommendation must nevertheless address contrary repeat evidence.
      const cited = new Set(links.map(l => l.observation))
      const omitted = index.list.filter(row =>
        row.repeat && row.inspectable && groups.has(row.comparison) &&
        (action === 'split' || row.side === (action === 'replace' ? 'candidate' : 'original')) &&
        row.status !== 'pass' && !cited.has(aliases.get(row.cite)!.observation))
      if (omitted.length)
        throw new CheckIssue('所推荐版本在相同输入上还有失败或未核实的复答。请在本条一并引用 ' +
          omitted.map(r => r.cite).join('、') + ' 并说明对使用范围的影响，或选择 defer。')
      const entry: ScopedReplacementChoice = {
        findingId,
        action,
        ...(condition && { condition }),
        ...(withReview.size && { reviewedPairs: withReview.size }),
      }
      choices.replacement.push(entry)
    } else throw new CheckIssue('action 只用于 reuse 或 replacement，请按对应的用途填写。')
  }
  if (allReviewedPairs.size) choices.reviewedPairs = allReviewedPairs.size
  return Object.assign(report, {
    findings: normalizedFindings,
    ...(Object.keys(recheckBindings).length && { recheckBindings }),
    choices, coverage: verifiedCoverage(snapshot, report, reviewed),
    selection: selectionFor(choices),
    recommendation: describeChoices(choices, selected === 'candidate'),
  })
}
