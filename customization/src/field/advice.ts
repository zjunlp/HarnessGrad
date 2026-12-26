import { isDeepStrictEqual } from 'node:util'
import { commitmentFacts } from './commitment-facts.ts'
import type { Run, Skill } from '../../contract.ts'
import type { Runtime } from '../config.ts'
import type { Assessment, ObservationCounts } from '../decision-contract.ts'
import type { DeliverySummary, FieldVersionCounts } from '../delivery-contract.ts'
import { candidateResults, reviewedPairsLimit, versionResults } from '../delivery-field.ts'
import { comparisonCaseId, projectRunOpinions, validateOriginalRefs } from '../opinions.ts'
import { CheckIssue } from '../trials.ts'
import { sameDeployment } from '../contrast-contract.ts'
import type { assemble } from './observations.ts'
import type { FieldArea, FieldReport, OriginalRef } from './types.ts'
import { bindRequirements, requirementEvidenceSchema } from './qualification.ts'
import { enrichFieldLink, projectChoices } from './choices.ts'
import { actionSchema, describeChoices, selectionFor } from './choice-contract.ts'
import { review } from './brief.ts'

type Snapshot = ReturnType<typeof assemble>
const areas: FieldArea[] = ['batch', 'reuse', 'replacement', 'permission']
const originalRefKinds: OriginalRef['kind'][] = [
  'case', 'plan', 'material', 'component', 'source', 'delivery', 'recomputation',
]
export const string = { type: 'string', minLength: 1 }
const list = { type: 'array', items: string }
const originalRefSchema = {
  type: 'array',
  description: '可选，引用案例、计划、材料、组件、来源、交付或复算原件（不伪造执行编号）。当 evidence 为空时必填。',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'id'],
    properties: {
      kind: { type: 'string', enum: originalRefKinds },
      id: string,
      sourceRunId: string,
      label: string,
    },
  },
}
export const adviceSchema = {
  requirementEvidence: requirementEvidenceSchema,
  findings: {
    type: 'array', description: '按用途说明证据和适用条件。同一版本在不同条件下可并存多条独立建议（用 condition 标明条件）。未涉及的用途可省略。',
    items: {
      type: 'object', additionalProperties: false, required: ['area', 'text'],
      properties: {
        id: { ...string, description: '可选，稳定的意见编号（如 F-1）。省略时由系统分配。' },
        area: { type: 'string', enum: areas, description: '这批结果、以后复用、替换起始版、操作权限。只写有依据且与需求相关的部分。' },
        condition: { ...string, description: '可选，自然语言适用条件（如输入规模、格式或业务场景边界）。' },
        assessment: {
          type: 'string', enum: ['meets', 'violates', 'undetermined'],
          description: '只用于 batch，表示引用的整份答卷可用、不可用或未定。只核对局部时省略。清单缺内容判据可补充核对，不会改分。',
        },
        action: actionSchema,
        text: { ...string, description: '该条发现的独立核查说明、依据、适用条件及未解决的疑点。' },
        evidence: { ...list, description: '可选，引用 evidence.list 中的 cite，可同时引用起始版和定制版。陈述原件或计划相关事实时可省略并改填 originalRefs。' },
        originalRefs: originalRefSchema,
        supersedes: { ...string, description: '可选，仅用于更正本角色之前发表的意见编号。' },
        rebuts: { ...string, description: '可选，用于反驳其他角色已有意见的编号。' },
      },
    },
  },
  limitations: { ...list, description: '列明建议的前提、未核实情况、分歧及需用户决定之处。没有则传空数组。' },
}

export function statement(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()) throw new CheckIssue('需要非空文字。')
  return value.trim()
}

function parseOriginalRefs(raw: unknown): OriginalRef[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new CheckIssue('originalRefs 须为原件引用数组。')
  return raw.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      !originalRefKinds.includes((item as OriginalRef).kind)
    ) {
      throw new CheckIssue('originalRefs 条目须包含有效的 kind 和 id。')
    }
    const entry = item as Record<string, unknown>
    return {
      kind: entry.kind as OriginalRef['kind'],
      id: statement(entry.id),
      ...(entry.sourceRunId !== undefined && { sourceRunId: statement(entry.sourceRunId) }),
      ...(entry.label !== undefined && { label: statement(entry.label) }),
    }
  })
}

function validateSnapshotOriginalRefs(snapshot: Snapshot, refs: OriginalRef[]) {
  const validByKind = new Map<OriginalRef['kind'], Set<string>>([
    ['case', new Set()],
    ['plan', new Set()],
    ['material', new Set()],
    ['component', new Set()],
    ['source', new Set()],
    ['delivery', new Set()],
    ['recomputation', new Set()],
  ])
  const add = (kind: OriginalRef['kind'], value?: string) => {
    if (value?.trim()) validByKind.get(kind)!.add(value.trim())
  }
  if (snapshot.requirements.length) add('material', 'goal')
  for (const item of snapshot.index.list) {
    add('case', item.cite)
    add('case', String(item.comparison))
    add('case', item.caseId)
  }
  for (const source of snapshot.sources.values()) {
    const row = source.row
    add('case', comparisonCaseId(row))
    add('case', String(source.comparison))
    add('plan', row.planId)
    add('material', row.materialGroupId)
    for (const key of Object.keys(row.check.fileTask?.inputs ?? {})) add('material', key)
    add('component', row.check.fileTask?.environment)
    for (const c of row[source.side]?.environment?.components ?? []) add('component', c.id)
    for (const sid of row.review?.sourceEvidenceIds ?? []) add('source', sid)
  }
  for (const rev of snapshot.index.coverage.referenceReviews ?? []) {
    add('recomputation', rev.receipt)
  }
  for (const ref of refs) {
    const allowed = validByKind.get(ref.kind)
    if (!allowed || !allowed.has(ref.id)) {
      throw new CheckIssue(`originalRefs 引用的 ${ref.kind} 对象（${ref.id}）在当前验收范围中不存在。`)
    }
  }
}

// The system checks attribution, integrity and scope. It does not choose
// the business tradeoff or require an arbitrary number of examples.
export function bindReport(
  snapshot: Snapshot,
  args: Record<string, unknown>,
  context?: { run?: Run; baseline?: Skill[] },
) {
  return projectChoices(snapshot, draftReport(snapshot, args, context))
}

// Only authenticate the observations here. A new objection may still
// trigger an independent ruling before any advice can be evaluated.
export function draftReport(
  snapshot: Snapshot,
  args: Record<string, unknown>,
  context?: { run?: Run; baseline?: Skill[] },
): FieldReport {
  const { report, keys, aliases, index, room } = snapshot
  if ('selection' in args || 'recommendation' in args || !Array.isArray(args.findings) || !Array.isArray(args.limitations))
    throw new CheckIssue('请用 findings 按用途提出建议，并提供 limitations。无需全局选版或总评。')
  const limitations = args.limitations.map(statement)
  const valid = new Set(index.list.filter(entry => entry.inspectable).map(entry => entry.cite))
  const usedIds = new Set<string>()
  for (const raw of args.findings) {
    if (raw && typeof raw === 'object' && 'id' in raw && (raw as Record<string, unknown>).id !== undefined) {
      const explicit = statement((raw as Record<string, unknown>).id)
      if (usedIds.has(explicit)) throw new CheckIssue('意见编号重复：' + explicit)
      usedIds.add(explicit)
    }
  }
  let nextId = 1
  const allocateId = () => {
    while (usedIds.has(`F-${nextId}`)) nextId++
    const id = `F-${nextId++}`
    usedIds.add(id)
    return id
  }
  const findings = args.findings.map(f => {
    if (!f || typeof f !== 'object' || Array.isArray(f) || !areas.includes(f.area))
      throw new CheckIssue('每条判断需指定用途并引用可核对的记录或原件依据。没有材料时请把缺口写在 limitations。')
    if (f.evidence !== undefined && !Array.isArray(f.evidence))
      throw new CheckIssue('evidence 须为 cite 数组。')
    const evidence = [...new Set(((f.evidence ?? []) as unknown[]).map(statement))]
    for (const cite of evidence) {
      if (!valid.has(cite)) throw new CheckIssue('无可核对的答卷 ' + cite + '，请通过 acceptance_state 查看当前可引用的 cite。')
    }
    const originalRefs = parseOriginalRefs(f.originalRefs)
    if (!evidence.length && !originalRefs?.length)
      throw new CheckIssue('每条判断需引用可核对的答卷 evidence 或原件/计划依据 originalRefs。没有材料时请把缺口写在 limitations。')
    if (originalRefs?.length) {
      if (context?.run) {
        const check = validateOriginalRefs(context.run, originalRefs, { baseline: context.baseline })
        if (!check.ok) throw new CheckIssue(check.error)
      } else {
        validateSnapshotOriginalRefs(snapshot, originalRefs)
      }
    }
    if (f.action !== undefined) {
      if (f.area !== 'reuse' && f.area !== 'replacement')
        throw new CheckIssue('只有 reuse 与 replacement 使用 action。')
      if (!actionSchema.enum.includes(f.action))
        throw new CheckIssue('action 无效，请按用途填写或省略。')
    }
    const assessment = f.assessment
    if (assessment !== undefined) {
      if (f.area !== 'batch' || !['meets', 'violates', 'undetermined'].includes(assessment))
        throw new CheckIssue('assessment 仅供 batch 判断，可省略。请填写 meets、violates 或 undetermined。')
      if (!evidence.length)
        throw new CheckIssue('batch 的整体使用判断 assessment 需要引用具体答卷 evidence。')
    }
    const id = f.id !== undefined ? statement(f.id) : allocateId()
    const condition = f.condition !== undefined ? statement(f.condition) : undefined
    const supersedes = f.supersedes !== undefined ? statement(f.supersedes) : undefined
    const rebuts = f.rebuts !== undefined ? statement(f.rebuts) : undefined
    return {
      id,
      text: statement(f.text),
      area: f.area as FieldArea,
      evidence,
      originalRefs,
      condition,
      assessment,
      action: f.action,
      supersedes,
      rebuts,
    }
  })
  const citedFindings = findings
    .filter(({ evidence }) => evidence.length > 0)
    .map(({ text, evidence }) => ({ text, evidence: evidence.map(c => keys.get(c)!) }))
  const bound = room.bind({
    use: '按用途核对', limitations,
    findings: citedFindings,
  })
  if (review(report, bound).state !== 'current') throw new CheckIssue('验收记录已变化，请刷新后再核对。')
  return {
    ...(snapshot.interpretation && { interpretation: snapshot.interpretation }),
    version: 2, includesToolEvents: true, includesRepositoryChanges: true, includesEnvironmentTools: true,
    selection: 'no_selection', revision: report.revision, recommendation: '', limitations,
    findings: findings.map(({ id, text, area, evidence, originalRefs, condition, assessment, action, supersedes, rebuts }) => ({
      id,
      author: 'reviewer' as const,
      text,
      area,
      ...(condition && { condition }),
      links: evidence.map(c => enrichFieldLink(snapshot, aliases.get(c)!)),
      ...(originalRefs?.length && { originalRefs }),
      ...(assessment && { assessment }),
      ...(action && { action }),
      ...(supersedes && { supersedes }),
      ...(rebuts && { rebuts }),
    })),
    coverage: structuredClone(index.coverage),
    ...(args.requirementEvidence !== undefined && { requirementEvidence: bindRequirements(snapshot, args.requirementEvidence) }),
  }
}

function counts(): ObservationCounts {
  return { passed: 0, failed: 0, unverified: 0, unmeasured: 0, invalid: 0, notApplicable: 0 }
}

function totals(snapshot: Snapshot, side: string) {
  const first = counts(), repeats = counts()
  for (const row of snapshot.report.evidence) {
    if (row.subject !== side) continue
    const source = snapshot.sources.get(row.id)!
    const bucket = source.repeat ? repeats : first
    if (!source.verified) bucket.unmeasured++
    else if (row.state === 'pass') bucket.passed++
    else if (row.state === 'fail') bucket.failed++
    else bucket.unverified++
  }
  return { first, repeats }
}

function versionLimits(name: string, { first, repeats }: FieldVersionCounts, limits: string[]) {
  const failed = first.failed + repeats.failed
  const unverified = first.unverified + repeats.unverified
  const unmeasured = first.unmeasured + repeats.unmeasured
  if (failed) limits.push(name + '有 ' + failed + ' 份作答未通过，使用前请查看失败条件。')
  if (unverified) limits.push(name + '有 ' + unverified + ' 份作答没有明确的自动判分结果。')
  if (unmeasured) limits.push(name + '有 ' + unmeasured + ' 项未取得可核实的答卷。')
}

export function matchesFieldReport(snapshot: Snapshot, saved: FieldReport) {
  if (saved.version !== 2 || saved.revision !== snapshot.report.revision ||
      saved.interpretation !== snapshot.interpretation) return false
  try {
    const manual = [...snapshot.sources.values()].some(row => !row.repeat && row.status === 'unknown' &&
      saved.coverage.independent?.[row.side].includes(row.comparison))
    const observations = manual || saved.recheckBindings ? snapshot.currentViews(saved.findings) : saved.observations
    const { coverage, recheckBindings } = projectChoices(snapshot, { ...saved, recheckBindings: undefined, observations })
    return isDeepStrictEqual(saved.recheckBindings, recheckBindings) &&
      isDeepStrictEqual(saved.coverage.independent, coverage.independent) &&
      isDeepStrictEqual(saved.coverage.reviewedIndependentPairs, coverage.reviewedIndependentPairs) &&
      isDeepStrictEqual(saved.coverage.daily, coverage.daily)
  } catch (error) {
    if (error instanceof CheckIssue) return false
    throw error
  }
}

// These are observations about the actual submitted contracts, never a
// claim that future inputs will pass. Do not export private reviewer prose.
export function fieldSummary(run: Run, snapshot: Snapshot, runtime?: Runtime, starting?: Skill[]) {
  return assessField(run, snapshot, runtime, starting).summary
}

export function assessField(run: Run, snapshot: Snapshot, runtime?: Runtime, starting?: Skill[]) {
  const field = run.acceptance?.field?.report
  if (!field || run.acceptance?.status !== 'completed' || !matchesFieldReport(snapshot, field) ||
      run.acceptance.candidate !== (run.selectedAttempt ?? 0)) throw new Error('独立验收材料与当前锁定版本不符。')
  const { pairs } = snapshot.report
  const selected = totals(snapshot, snapshot.report.scope.subject)
  const baseline = run.skills ? totals(snapshot, 'original') : undefined
  const { coverage, deploymentScope } = snapshot.index
  const repeat = sameDeployment(deploymentScope)
  const checked = selected.first.passed + selected.first.failed
  const passed = selected.first.passed
  const first = [...snapshot.sources.values()].filter(s => !s.repeat)
  const slots = new Set(first.map(s => s.row.reservedIndex))
  const absent = coverage.missing.filter(index => !slots.has(index)).length
  const controls = run.skills ? first.filter(s => s.side === 'original').length : 0
  const singles = run.skills ? first.length - 2 * controls : 0
  const independent = field.coverage.independent!
  const checks = { fixed: 0, regressed: 0, unchanged: 0, unknown: 0 }
  let gains = 0, losses = 0, settled = 0, publicGains = 0
  for (const [i, pair] of pairs.entries()) {
    if (![pair.before, pair.after].every(s => s === 'pass' || s === 'fail')) continue
    const items = snapshot.index.changes[i].checks
    for (const item of items) checks[item.change]++
    const fixed = pair.before === 'fail' && pair.after === 'pass' || items.some(item => item.change === 'fixed')
    const regressed = pair.before === 'pass' && pair.after === 'fail' || items.some(item => item.change === 'regressed')
    settled++
    if (fixed) {
      gains++
      if (snapshot.sources.get(pair.candidate)?.row.kind === 'development') publicGains++
    }
    if (regressed) losses++
  }
  const unverifiedPairs = repeat ? 0 : controls - settled
  const limitations = ['按本轮受测输入记录，不能据此保证其他输入或授权实际操作。']
  if ([...snapshot.sources.values()].some(s => s.serviceRechecks?.some(r => r.current && r.finding.status !== 'pass')))
    limitations.push('当前解释下有操作复核未通过或无法确认。本批成绩保留原判，使用范围请结合验收意见核对。')
  if (first.some(s => s.row.observeOnly))
    limitations.push('本轮另有合成输入的作答只供观察，未验题或评分，不计入通过和改善。')
  const binary = field.observations?.flatMap(item => item.files?.binary ? [item.files.binary] : []) ?? []
  if (binary.some(item => !item.fetched || item.fetched.inputs < item.inputs || item.fetched.artifacts < item.artifacts))
    limitations.push('部分二进制附件缺少脚本取值记录，无法据此确认是否核对过。')
  if (binary.some(item => item.fetched?.inputs || item.fetched?.artifacts))
    limitations.push('二进制文件的取值记录只说明观察到脚本取得文件值，不能证明文件内容正确。')
  const disputed = field.disputes?.some(item => !item.ungraded)
  if (field.disputes?.some(item => item.ungraded))
    limitations.push('验收者对尚无内容判据的交付另有意见。统计仍保留原检查结果。')
  if (disputed) limitations.push('验收者仍有判分异议。汇总仅反映现有检查结果，请结合分歧记录阅读。')
  if (coverage.referenceReviews?.some(r => r.outcome === 'corrected'))
    limitations.push('部分自拟文件检查经独立核算更正，统计采用复核后的判项，原判留存。')
  if (coverage.referenceReviews?.some(r => r.method === 'possibilities'))
    limitations.push('部分结果按完整交付组合核对，依赖独立推导是否列全了所有可能。')
  if (coverage.referenceReviews?.some(r => r.method === 'predicate'))
    limitations.push('部分交付有多种合规结果，已按独立复核的判定程序核对。')
  if (coverage.referenceReviews?.some(r => r.outcome === 'unresolved'))
    limitations.push('部分文件参考仍有争议，相关内容尚未核实。')
  if (coverage.missing.length) limitations.push('有预留案例未取得可核实的答卷。')
  if (coverage.reusedFiles?.length) limitations.push('有 ' + coverage.reusedFiles.length + ' 项预留任务使用了已有的整组附件，按具体要求另核独立性。')
  if (coverage.repeats) limitations.push('同一输入的复测单独记录，不增加独立样本。')
  if (repeat) limitations.push('两版实际部署相同。各次作答单独保留，结果差异不能计作版本改善或退步。')
  else if (run.skills && !settled) limitations.push(coverage.bothVersions
    ? '两版均有作答，没有可据自动判分确认改善的同题对照。'
    : '没有结果明确、条件可比的同题对照。')
  // Derive a fresh projection from the closed report, including its disputes.
  const findings = repeat ? field.findings.map(finding => finding.area === 'replacement'
    ? { ...finding, action: 'defer' as const } : finding) : field.findings
  const projectedReport = projectChoices(snapshot, { ...field, findings })
  const projectedRun: Run = {
    ...run,
    acceptance: {
      ...run.acceptance,
      field: { ...run.acceptance.field!, report: projectedReport },
    },
  }
  const opinionProjection = projectRunOpinions(projectedRun, undefined, runtime, { reader: 'development' })
  const choices = opinionProjection.choices ?? projectedReport.choices!
  for (const note of opinionProjection.limitations) {
    if (!limitations.includes(note)) limitations.push(note)
  }
  if (choices.reviewedPairs) limitations.push(reviewedPairsLimit)
  const fieldResults = baseline && {
    choices,
    candidate: { number: run.acceptance.candidate, ...selected }, original: baseline,
    candidateOnly: singles, unrecordedReserved: absent,
  }
  if (fieldResults) {
    versionLimits('候选版', selected, limitations)
    versionLimits('起始版', fieldResults.original, limitations)
    if (!controls) limitations.push('本轮未测起始版。')
    else if (singles) limitations.push('有 ' + singles + ' 项仅安排了候选版，未测起始版。')
  } else versionLimits('起始版', selected, limitations)
  const { facts, issues, failed } = commitmentFacts(run, field, starting)
  limitations.push(...issues)
  const decision = selectionFor(choices)
  const proposed = decision !== 'no_selection' ||
    choices.reuse.some((r) => !r.validity || r.validity === 'valid') ||
    choices.batch.ready + choices.batch.reviewed > 0 || field.findings.some(f => f.assessment === 'violates')
  const message = describeChoices(choices, !!run.skills)
  const summary: DeliverySummary & { assessment: Assessment } = {
    decision, checked, passed, limitations,
    ...(fieldResults && { fieldResults }),
    conclusion: message + (fieldResults ? candidateResults(fieldResults) :
      '本轮只评估起始版。' + versionResults('起始版', selected, absent)) +
      (disputed ? '有判项仍存在分歧，请查阅验收报告。' : ''),
    assessment: {
      observations: { selected, ...(baseline && { baseline }) },
      // No formal attestation of the whole request from a collection of case scores.
      fulfillment: failed ? 'unmet' : issues.length || (run.dailyRequest &&
        !field.coverage.daily?.[run.skills ? 'candidate' : 'original'].length) ? 'unverified' : 'notAssessed',
      ...facts, publicGains,
      recommendation: field.withdrawn !== undefined ? 'stale' : proposed ? 'proposed' : 'abstained',
      ...(deploymentScope && { scope: deploymentScope }),
      comparison: !run.skills ? 'notCompared' : repeat ? 'repeat' : !settled ? 'inconclusive' : gains && losses
        ? 'mixed' : gains ? 'gain' : losses ? 'loss' : unverifiedPairs || singles || checks.unknown ? 'inconclusive' : 'tie',
      gains, losses, paired: settled, unverifiedPairs, unpaired: singles,
      independentInputs: independent[run.skills ? 'candidate' : 'original'].length,
      independentGains: independent.gains.length, independentPairs: independent.paired.length,
      ...(Object.values(checks).some(Boolean) && { checks }),
      contribution: repeat ? 'unchanged' : run.skills ? 'unverified' : 'notCompared',
    },
  }
  return { summary, choices }
}
