import { isDeepStrictEqual } from 'node:util'
import type { Comparison, Run } from '../../contract.ts'
import type { Assessment, ObservationCounts } from '../decision-contract.ts'
import type { DeliverySummary, FieldVersionCounts } from '../delivery-contract.ts'
import { leadSelectionId, validateOriginalRefs } from '../opinions.ts'
import { CheckIssue } from '../trials.ts'
import { counts, observe } from '../acceptance/assessment/fulfillment.ts'
import { isUngradedTrial } from '../assessment-score.ts'
import { commissionSummary } from '../decision.ts'
import { sameDeployment } from '../contrast-contract.ts'
import type { assemble } from './observations.ts'
import type { FieldArea, FieldDispute, FieldReport, OpinionTarget, OriginalRef } from './types.ts'
import { usableChanges, measuredCoverage } from './qualification.ts'
import { citedFinding, currentDisputes, evidenceResult } from './disputes.ts'
import { sourceFor } from './recompute.ts'
import { actionSchema, replacementActions, reuseActions } from './choice-contract.ts'

type Snapshot = ReturnType<typeof assemble>
const areas: FieldArea[] = ['batch', 'reuse', 'replacement', 'permission']
const originalRefKinds: OriginalRef['kind'][] = [
  'case', 'plan', 'material', 'component', 'source', 'delivery', 'recomputation',
]
export const string = { type: 'string', minLength: 1 }
const list = { type: 'array', items: string }
const originalRefSchema = {
  type: 'array',
  description: '可选，引用案例、计划、材料、组件、来源、交付或复算原件。',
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
  text: { ...string, description: '可直接给出署名复核意见、反例或疑问。若要分别列出条件、对象或引用，可用 findings。' },
  findings: {
    type: 'array', description: '按用途说明证据和适用条件。同一版本在不同条件下可并存多条独立建议（用 condition 标明条件）。未涉及的用途可省略。',
    items: {
      type: 'object', additionalProperties: false, required: ['area', 'text'],
      properties: {
        id: { ...string, description: '可选，稳定的意见编号（如 F-1）。省略时由系统分配。' },
        area: { type: 'string', enum: areas, description: '这批结果、以后复用、替换起始版、操作权限。只写有依据且与需求相关的部分。' },
        target: {
          type: 'string', enum: ['candidate', 'baseline', 'comparison', 'run'],
          description: '可选，指定锁定候选版、起始版、两版对照或整个委托。未指定时记录为整个委托，换版意见默认针对两版对照。引用答卷不代表支持该版。',
        },
        condition: { ...string, description: '可选，自然语言适用条件（如输入规模、格式或业务场景边界）。' },
        assessment: {
          type: 'string', enum: ['meets', 'violates', 'undetermined'],
          description: '仅供 batch，表达你对整份交付的意见。不会改变判分、通过数或已测范围。',
        },
        action: actionSchema,
        text: { ...string, description: '该条发现的独立核查说明、依据、适用条件及未解决的疑点。' },
        evidence: {
          type: 'array',
          description: '可选，引用 evidence.list 中的 cite。字符串表示整份，限定判项可填 {cite, criterion}，使用 check.findings 的 id。无答卷的原件或计划可填 originalRefs。',
          items: { anyOf: [string, {
            type: 'object', additionalProperties: false, required: ['cite'], properties: { cite: string, criterion: string },
          }] },
        },
        originalRefs: originalRefSchema,
        supersedes: { ...string, description: '可选，仅用于更正本角色之前发表的意见编号。' },
        rebuts: { ...string, description: '可选，用于反驳其他角色已有意见的编号。' },
      },
    },
  },
  limitations: { ...list, description: '列明建议的前提、未核实情况、分歧及需用户决定之处。没有可省略。' },
}

export function prose(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()) throw new CheckIssue('需要非空文字。')
  return value
}

export function statement(value: unknown) {
  return prose(value).trim()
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

function opinionTarget(run: Run, requested: unknown): OpinionTarget {
  const candidate = run.acceptance?.candidate ?? run.selectedAttempt
  const target = requested ?? 'run'
  if (target === 'run') return { kind: 'run' }
  if (target === 'baseline') return { kind: 'baseline', side: 'original' }
  if (!run.skills) throw new CheckIssue('没有锁定候选版，请核对受评对象。')
  if (target === 'candidate') return { kind: 'candidate', candidate, side: 'candidate' }
  if (target === 'comparison') return { kind: 'comparison', candidate, sides: ['original', 'candidate'] }
  throw new CheckIssue('请指定有效的受评对象。')
}

// Resolve citations against the sealed snapshot. Optional opinions, including
// opinions about ungraded work, never contribute to the measured coverage.
export function bindReport(
  snapshot: Snapshot,
  args: Record<string, unknown>,
  disputes?: FieldDispute[],
): FieldReport {
  const { report, aliases, index } = snapshot
  const rawFindings = args.findings === undefined ? [] : args.findings
  const rawLimits = args.limitations === undefined ? [] : args.limitations
  if (!Array.isArray(rawFindings) || !Array.isArray(rawLimits))
    throw new CheckIssue('findings 和 limitations 应为数组。')
  const submitted = args.text === undefined ? rawFindings : [{ area: 'batch', text: args.text }, ...rawFindings]
  const limitations = rawLimits.map(prose)
  const valid = new Set(index.list.filter(entry => entry.inspectable).map(entry => entry.cite))
  const { run, records, baseline } = snapshot.context()
  const known = new Map<string, string>()
  if (run.selectionRationale?.reason?.trim()) known.set(leadSelectionId, 'planner')
  for (const rev of run.opinionRevisions ?? []) if (rev.audience !== 'private') known.set(rev.id, rev.author)
  const replaced = new Set<string>()
  const usedIds = new Set(known.keys())
  for (const raw of submitted) {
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
  const findings = submitted.map(f => {
    if (!f || typeof f !== 'object' || Array.isArray(f) || !areas.includes(f.area))
      throw new CheckIssue('每条判断需指定用途 area。直接回答可使用 text。')
    if (f.author !== undefined && f.author !== 'reviewer')
      throw new CheckIssue('验收 Agent 只能以本人身份提交意见。')
    if (f.evidence !== undefined && !Array.isArray(f.evidence))
      throw new CheckIssue('evidence 须为 cite 数组。')
    const references = new Map<string, { cite: string; criterion?: string }>()
    for (const ref of f.evidence ?? []) {
      if (typeof ref !== 'string' && (!ref || typeof ref !== 'object' || Array.isArray(ref) ||
          Object.keys(ref).some(key => key !== 'cite' && key !== 'criterion')))
        throw new CheckIssue('evidence 每项须为 cite 字符串或 {cite, criterion}。')
      const cite = statement(typeof ref === 'string' ? ref : ref.cite)
      if (!valid.has(cite)) throw new CheckIssue('无可核对的答卷 ' + cite + '，请通过 acceptance_state 查看当前可引用的 cite。')
      const criterion = ref.criterion === undefined ? undefined : statement(ref.criterion)
      if (criterion !== undefined) {
        const source = sourceFor(snapshot, cite)!
        if (!citedFinding(source.row, source.side, criterion))
          throw new CheckIssue(cite + ' 的 criterion 须为 check.findings 中的有效判项 id。')
      }
      references.set(JSON.stringify([cite, criterion]), { cite, criterion })
    }
    const evidence = [...references.values()]
    const originalRefs = parseOriginalRefs(f.originalRefs)
    if (originalRefs?.length) {
      const check = validateOriginalRefs(run, originalRefs, { baseline, records })
      if (!check.ok) throw new CheckIssue(check.error)
    }
    if (f.action !== undefined) {
      const actions = f.area === 'reuse' ? reuseActions : f.area === 'replacement' ? replacementActions : undefined
      if (!actions || (f.action !== 'defer' && !actions.some(action => action === f.action)))
        throw new CheckIssue('action 仅供 reuse 或 replacement，请核对动作与用途。')
    }
    const assessment = f.assessment
    if (assessment !== undefined) {
      if (f.area !== 'batch' || !['meets', 'violates', 'undetermined'].includes(assessment))
        throw new CheckIssue('assessment 仅供 batch 判断，可省略。请填写 meets、violates 或 undetermined。')
    }
    const id = f.id !== undefined ? statement(f.id) : allocateId()
    const condition = f.condition !== undefined ? prose(f.condition) : undefined
    const supersedes = f.supersedes !== undefined ? statement(f.supersedes) : undefined
    const rebuts = f.rebuts !== undefined ? statement(f.rebuts) : undefined
    if (supersedes && (known.get(supersedes) !== 'reviewer' || replaced.has(supersedes)))
      throw new CheckIssue('更正须引用本角色已有且未被替代的意见编号。')
    if (rebuts && !known.has(rebuts)) throw new CheckIssue('请引用已有意见编号进行反驳。')
    if (supersedes) replaced.add(supersedes)
    known.set(id, 'reviewer')
    const links = evidence.map(({ cite, criterion }) => ({
      ...aliases.get(cite)!, ...(criterion && { criterion }),
    }))
    const target = opinionTarget(run, f.target ?? (f.area === 'replacement' && run.selectedAttempt ? 'comparison' : 'run'))
    return {
      id, at: Date.now(), author: 'reviewer' as const,
      text: prose(f.text), area: f.area as FieldArea, target, links,
      ...(condition && { condition }),
      ...(originalRefs?.length && { originalRefs }),
      ...(assessment && { assessment }),
      ...(f.action && { action: f.action }),
      ...(supersedes && { supersedes }),
      ...(rebuts && { rebuts }),
    }
  })
  return {
    version: 2, revision: report.revision, limitations, findings,
    coverage: measuredCoverage(snapshot, disputes),
  }
}

function versionResults(name: string, { first, repeats }: FieldVersionCounts) {
  const totals = (c: ObservationCounts) =>
    '通过 ' + c.passed + ' 项，未通过 ' + c.failed + ' 项，另有 ' + (c.unverified + c.unmeasured) + ' 项未核实。' +
    (c.notApplicable ? c.notApplicable + ' 项不适用。' : '')
  const total = (c: ObservationCounts) => Object.values(c).reduce((n, value) => n + value, 0)
  if (!total(first) && !total(repeats)) return name + '没有计分作答。'
  return name + '首答' + totals(first) + (total(repeats) ? name + '同题复测' + totals(repeats) : '')
}

function totals(snapshot: Snapshot, side: string, disputes: FieldDispute[]) {
  const first = counts(), repeats = counts()
  for (const row of snapshot.report.evidence) {
    if (row.subject !== side) continue
    const source = snapshot.sources.get(row.id)!
    if (isUngradedTrial(source.row)) continue
    const bucket = source.repeat ? repeats : first
    if (!source.verified) bucket.unmeasured++
    else {
      const status = evidenceResult({ comparisons: snapshot.rows }, source, disputes)
      observe(bucket, source.row, source.side, status)
    }
  }
  return { first, repeats }
}

function versionLimits(name: string, { first, repeats }: FieldVersionCounts, limits: string[]) {
  const failed = first.failed + repeats.failed
  const unverified = first.unverified + repeats.unverified
  const unmeasured = first.unmeasured + repeats.unmeasured
  if (failed) limits.push(name + '有 ' + failed + ' 份作答未通过，使用前请查看失败条件。')
  if (unverified) limits.push(name + '有 ' + unverified + ' 份作答的自动判分结果尚待核实。')
  if (unmeasured) limits.push(name + '有 ' + unmeasured + ' 项未取得可核实的答卷。')
}

export function matchesFieldReport(snapshot: Snapshot, saved: FieldReport) {
  return saved.version === 2 && saved.revision === snapshot.report.revision &&
    isDeepStrictEqual(saved.coverage, measuredCoverage(snapshot))
}

// An unverified answer can still have a verdict in the historical row.
// The original commission must use the same receipts as the review totals.
function measuredRows(snapshot: Snapshot) {
  function measured(row: Comparison, comparison: number, repeat = 0): Comparison {
    const valid = (side: 'original' | 'candidate') => snapshot.sources.get([comparison, side, repeat].join('/'))?.verified
    return {
      ...row,
      ...(!valid('candidate') && { candidateVerdict: undefined }),
      ...(!valid('original') && { originalVerdict: undefined }),
      ...(row.repetitions && { repetitions: row.repetitions.map((r, i) => measured(r, comparison, i + 1)) }),
    }
  }
  return snapshot.rows.map((row, index) => measured(row, index + 1))
}

// Reconcile the original commission with authenticated records. The reviewer’s
// statements and cited evidence remain separate from the measurements.
export function fieldSummary(run: Run, snapshot: Snapshot) {
  const field = run.acceptance?.field?.report
  if (!field || run.acceptance?.status !== 'completed' || run.acceptance.candidate !== (run.selectedAttempt ?? 0) ||
      !matchesFieldReport(snapshot, field)) throw new Error('独立验收材料与当前锁定版本不符。')
  const disputes = currentDisputes(run)
  const selected = totals(snapshot, snapshot.report.scope.subject, disputes)
  const baseline = run.skills ? totals(snapshot, 'original', disputes) : undefined
  const { coverage, deploymentScope } = snapshot.index
  const repeat = sameDeployment(deploymentScope)
  const checked = selected.first.passed + selected.first.failed
  const passed = selected.first.passed
  const sources = [...snapshot.sources.values()]
  const first = sources.filter(s => !s.repeat && !isUngradedTrial(s.row))
  const candidates = first.filter(s => s.side === 'candidate')
  const pairedPlans = candidates.filter(s => snapshot.sources.has(s.comparison + '/original/0')).length +
    snapshot.linkedPairs.size
  const candidateOnly = candidates.length - pairedPlans
  const originalOnly = run.skills ? first.length - candidates.length - pairedPlans : 0
  const singles = candidateOnly + originalOnly
  const checks = { fixed: 0, regressed: 0, unchanged: 0, unknown: 0 }
  let gains = 0, losses = 0, settled = 0, publicGains = 0
  for (const { before, after, checks: items, row, whole } of usableChanges(snapshot, disputes)) {
    for (const item of items) checks[item.change]++
    const fixed = whole && before === 'fail' && after === 'pass' || items.some(item => item.change === 'fixed')
    const regressed = whole && before === 'pass' && after === 'fail' || items.some(item => item.change === 'regressed')
    if (whole) settled++
    if (fixed) {
      gains++
      if (row.kind === 'development') publicGains++
    }
    if (regressed) losses++
  }
  const unverifiedPairs = repeat ? 0 : pairedPlans - settled
  const limitations = ['按本轮受测输入记录，不能据此保证其他输入或授权实际操作。']
  if (sources.some(s => s.assessments?.some(r => r.verdict.status !== 'pass')))
    limitations.push('有事后评价未通过或无法确认。本批成绩保留原判，使用范围请结合验收意见核对。')
  if (sources.some(s => isUngradedTrial(s.row)))
    limitations.push('仅供观察的作答不计入通过和改善。')
  const binary = field.observations?.flatMap(item => item.files?.binary ? [item.files.binary] : []) ?? []
  if (binary.some(item => !item.fetched || item.fetched.inputs < item.inputs || item.fetched.artifacts < item.artifacts))
    limitations.push('部分二进制附件缺少脚本取值记录，无法据此确认是否核对过。')
  if (binary.some(item => item.fetched?.inputs || item.fetched?.artifacts))
    limitations.push('二进制文件的取值记录只说明观察到脚本取得文件值，不能证明文件内容正确。')
  if (coverage.reusedFiles?.length) limitations.push('有 ' + coverage.reusedFiles.length + ' 项复核任务复用了已有的整组附件。')
  if (coverage.repeats) limitations.push('同一输入的复测单列，不增加不同输入的数量。')
  if (repeat) limitations.push('两版实际部署相同。各次作答单独保留，结果差异不能计作版本改善或退步。')
  else if (!settled && (gains || losses)) limitations.push('只有部分判项可比，改善或退步均限于这些判项。')
  else if (run.skills && !settled) limitations.push(coverage.bothVersions
    ? '两版均有作答，没有可据自动判分确认改善的同题对照。'
    : '没有结果明确、条件可比的同题对照。')
  // Keep component use and its limitations from the same verified comparison.
  // Local checks and whole answers below have their own denominators.
  const main = commissionSummary({ ...run, comparisons: measuredRows(snapshot) }, snapshot.context().baseline)
  if (baseline) {
    versionLimits('候选版', selected, limitations)
    versionLimits('起始版', baseline, limitations)
    if (!pairedPlans && !originalOnly) limitations.push('本轮未测起始版。')
    else if (candidateOnly) limitations.push('有 ' + candidateOnly + ' 项仅安排了候选版，未测起始版。')
    if (originalOnly) limitations.push('有 ' + originalOnly + ' 项仅安排了起始版，未测候选版。')
  } else versionLimits('起始版', selected, limitations)
  const summary: DeliverySummary & { assessment: Assessment } = {
    checked, passed, limitations: [...new Set([...main.limitations, ...limitations])],
    conclusion: (baseline
      ? versionResults('候选版', selected) + versionResults('起始版', baseline)
      : versionResults('起始版', selected)) +
      (disputes.length ? '有判分分歧，请查阅验收报告。' : ''),
    assessment: {
      ...main.assessment,
      observations: { selected, ...(baseline && { baseline }) },
      publicGains,
      comparison: !run.skills ? 'notCompared' : repeat ? 'repeat' : gains && losses
        ? 'mixed' : gains ? 'gain' : losses ? 'loss' : !settled || unverifiedPairs || singles || checks.unknown ? 'inconclusive' : 'tie',
      gains, losses, paired: settled, unverifiedPairs, unpaired: singles,
      ...(Object.values(checks).some(Boolean) && { checks }),
    },
  }
  return summary
}
