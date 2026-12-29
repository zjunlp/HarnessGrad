import type { Comparison, Run, TrialMode, TrialSide } from '../contract.ts'
import { comparisonGroupId, isGroupRevoked, isRootDevelopmentRevoked } from './controls.ts'
import { requirementMessage } from './conversation.ts'
import { authoritySchema, extractPassage, requirementLink, validQuote } from './protocol.ts'
import { differentStart, isUngradedTrial, reusedExecution } from './assessment-score.ts'
import { developmentAssignments, developmentObligations, matchesDevelopment, requestedSides, type DevelopmentAssignment } from './public-cases.ts'
import { sameCheck } from './evidence-overlap.ts'
import { matchesPublicTrial, publicResult } from './trial-files.ts'
import { verifiedTrialReuse } from './trial-outcomes.ts'
import { statusForReview } from './field/disputes.ts'
import { deliveryInventory, openCollection, replyMode } from './file-contract.ts'
import { comparisonCaseId } from './opinions.ts'
import { caseKey, type Records } from './records.ts'
import { digest, taskInput } from './execution.ts'
import { CheckIssue } from './trials.ts'
import type { Execution } from './project-contract.ts'
import type { EfficiencyTarget } from './decision-efficiency.ts'

const text = { type: 'string', minLength: 1 }
const scopes = ['all', 'specified', 'development', 'review', 'cases', 'unknown'] as const
const sides = ['selected', 'original', 'candidate', 'both'] as const

export interface SampleScope {
  scope: typeof scopes[number]
  caseIds?: string[]
  fresh?: boolean
  unit: 'inputs' | 'files'
}

export interface Measurement extends SampleScope {
  requirementId: string
  requirementVersion: string
  quote: string
  messageId?: string
  count: number
  repeats: number
  side: TrialSide
  mode?: TrialMode
  rationale?: string
}

export const sampleFields = {
  quote: { ...text, description: '委托原文或补充消息的原文。' },
  messageId: { ...text, description: '引用已送达的用户补充时填写，原文从这条消息核对。' },
  scope: { type: 'string', enum: scopes, description:
    'all 所有实际试验，specified 仅指定题，development 研发，review 独立复核新测，cases 限定具体任务，unknown 范围未明确。业务分类请说明依据，按已有任务编号引用，可在出题后补充。' },
  caseIds: { type: 'array', items: text, minItems: 1, uniqueItems: true, description: '仅 scope=cases。按任务编号引用，不按题面匹配。' },
  fresh: { type: 'boolean', description: '明确要求本次新测时填 true，沿用旧答卷不算新测。' },
  unit: { type: 'string', enum: ['inputs', 'files'], description: 'inputs 按不同任务输入，files 按每次提交的单个输入文件内容。多文件合批的逐文件结果无法由整答推断。' },
}
export const measurementSchema = {
  type: 'array',
  description: '仅解释用户原话中的数量、范围和次数。指定任务按委托直接核对，无需重录。不同要求可引用同一结果，复答不增加输入数。',
  items: {
    type: 'object', additionalProperties: false, required: ['count', 'side', 'scope', 'unit'],
    properties: {
      ...sampleFields, lines: authoritySchema,
      count: { type: 'integer', minimum: 1 },
      repeats: { type: 'integer', minimum: 0, description: '每个输入每侧首答以外的额外复答次数。' },
      side: { type: 'string', enum: sides, description: '原版 original，候选 candidate，两版各答 both，选定版 selected。' },
      mode: { type: 'string', enum: ['observe', 'grade'] },
      rationale: { ...text, description: '分类、适用条件、单位换算与仍有疑问的地方。' },
    },
  },
}

export function sampleScope(run: Run, raw: Record<string, unknown>): SampleScope {
  const { scope, unit, caseIds, fresh } = raw
  if (!scopes.some(s => s === scope) || (unit !== 'inputs' && unit !== 'files') ||
      (fresh !== undefined && typeof fresh !== 'boolean'))
    throw new CheckIssue('请明确样本范围、计数单位和是否需要新测。')
  if (scope === 'cases') {
    const known = new Set([run.trialId, ...run.developmentCases?.map(item => item.id) ?? [],
      ...(run.comparisons ?? []).map(comparisonCaseId), ...(run.publicObservations ?? []).map(comparisonCaseId)])
    if (!Array.isArray(caseIds) || !caseIds.length || new Set(caseIds).size !== caseIds.length ||
        caseIds.some(id => !id || !known.has(id))) throw new CheckIssue('请引用已存在且不重复的任务编号。')
  } else if (caseIds !== undefined) throw new CheckIssue('只在 scope=cases 时指定 caseIds。')
  return { scope: scope as SampleScope['scope'], unit, ...(fresh && { fresh }),
    ...(Array.isArray(caseIds) && { caseIds: [...caseIds] }) }
}

export function quotedRequirement(run: Run, raw: Record<string, unknown>) {
  const message = requirementMessage(run, raw.messageId)
  if (raw.messageId !== undefined && !message) throw new CheckIssue('请引用本版本截止前已送达的用户消息。')
  const source = message?.text ?? run.goal
  const passage = raw.lines === undefined ? undefined : extractPassage(source, raw.lines)
  const quote = raw.quote === undefined ? passage?.quote : raw.quote
  if ((raw.lines !== undefined && !passage) || !validQuote(passage?.quote ?? source, quote))
    throw new CheckIssue('请引用本次用户委托的原话。自拟探索无需登记为要求。')
  return { quote, ...requirementLink(run, 'goal', quote, undefined, message) }
}

export function readMeasurements(run: Run, raw: unknown): Measurement[] | undefined {
  if (raw === undefined) return
  if (!Array.isArray(raw)) throw new CheckIssue('请用数组列出用户要求的数量和范围。')
  const result: Measurement[] = []
  for (const item of raw) {
    const { count, repeats = 0, mode, side, rationale } = item ?? {}
    if (!sides.includes(side) || (mode !== undefined && mode !== 'observe' && mode !== 'grade') ||
        !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(repeats) || repeats < 0 ||
        !Number.isSafeInteger(count * (repeats + 1) * (side === 'both' ? 2 : 1)) ||
        (rationale !== undefined && (typeof rationale !== 'string' || !rationale.trim())))
      throw new CheckIssue('请明确版本、测试方式、正整数输入数和非负整数额外复答次数。')
    const measurement = { ...quotedRequirement(run, item), ...sampleScope(run, item), count, repeats, side,
      ...(mode && { mode }), ...(rationale && { rationale }) }
    if (!result.some(other => digest(other) === digest(measurement))) result.push(measurement)
  }
  return result.length ? result : undefined
}

export function checkScope(row: Comparison, mandatory?: boolean): 'specified' | 'registered' | 'exploration' {
  if (mandatory ?? row.source === 'user') return 'specified'
  const covered = new Set([...(row.review?.covers ?? []), ...(row.check.requirements ?? []),
    ...(row.check.scoring?.criteria.map(c => c.requirement) ?? [])])
  return row.check.protocol?.requirements.some(r => covered.has(r.id) || covered.has(r.quote) ||
    covered.has(r.quote + '（' + r.comparison + '）')) ? 'registered' : 'exploration'
}

type Side = 'original' | 'candidate'
type Moment = { row: Comparison; ordinal: number }
type Sample = { key: string; caseId: string; moments: Moment[] }
type Context = Partial<Run>

// Task identity defines the roster. A separate input key is used only when
// counting distinct samples, never for importing the answer of another task.
export function matchesAssignment(row: Comparison, ref: DevelopmentAssignment, run: Context) {
  if (run.variant && row.kind === 'ablation' && row.source === 'history')
    return !!ref.id && comparisonCaseId(row) === ref.id && row.materialGroupId === ref.groupId &&
      (ref.prompt === undefined || caseKey(row.check.prompt, row.check.fileTask) === caseKey(ref.prompt, ref.fileTask))
  return matchesDevelopment(row, ref)
}

function inputKey(row: Comparison, unit: SampleScope['unit']) {
  const { prompt, fileTask } = row.check
  if (unit === 'inputs') return caseKey(prompt, fileTask)
  if (!fileTask || Object.keys(fileTask.inputs).length !== 1) return
  const [path] = Object.keys(fileTask.inputs)
  return caseKey('', { inputs: { file: fileTask.inputs[path] }, outputs: {},
    ...(fileTask.encodings?.[path] && { encodings: { file: fileTask.encodings[path] } }) })
}

function sampleIdentity(run: Context, row: Comparison, selection: SampleScope, assignments?: DevelopmentAssignment[]) {
  if (row.historyOf || (row.source === 'history' && !run.variant) || isGroupRevoked(run, comparisonGroupId(row))) return
  const caseId = comparisonCaseId(row)
  if (!caseId || (selection.scope === 'cases' && !selection.caseIds?.includes(caseId)) ||
      (selection.scope === 'development' && row.kind !== 'development')) return
  if (selection.scope === 'specified' &&
      !(assignments ?? developmentObligations(run)).some(item => matchesAssignment(row, item, run))) return
  const key = inputKey(row, selection.unit)
  if (key) return { caseId, key }
}

export function measurableEfficiency(target: EfficiencyTarget) {
  return target.scope !== 'unknown' && target.window === 'answer' &&
    target.statistic !== 'unsupported' && target.includeFailures !== undefined
}

// Reuse is decided before a new dispatch, after recovering the same operation.
// A saved answer can witness content but cannot supply a new timing or request count.
export function requiresFreshAnswer(run: Run, row: Comparison, side: Side) {
  if (!run.interpretation || row.kind !== 'development') return false
  const { measurements, efficiency } = run.interpretation
  const selected = run.selectedAttempt ?? (run.versionKind === 'baseline' ? 0 : undefined)
  function applies(target: SampleScope, requested: TrialSide) {
    if (target.scope === 'review' || target.scope === 'unknown') return false
    // Before lock either requested answer could become the selected version.
    const versions = requested === 'selected' && selected === undefined ? 'both' : requested
    return requestedSides(versions, selected ?? 0).includes(side) && !!sampleIdentity(run, row, target)
  }
  if (measurements?.some(item => item.fresh && applies(item, item.side))) return true
  return !!efficiency?.some(item => {
    if (!item.fresh && (!measurableEfficiency(item) || (!item.includeFailures && isUngradedTrial(row)))) return false
    return applies(item, item.comparison === 'paired' ? 'both' : item.side ?? 'selected')
  })
}

export function samplesFor(run: Context, rows: Comparison[], selection: SampleScope, candidate?: number, ref?: DevelopmentAssignment) {
  const samples: Sample[] = []
  if (selection.scope === 'unknown' || isRootDevelopmentRevoked(run)) return samples
  const assignments = ref ? [ref] : developmentObligations(run)
  const observations = (run.publicObservations ?? []).filter(item =>
    (!item.candidateNo || item.candidateNo === candidate) && item.revision === (run.conversation?.revision ?? 1))
  const first = [...rows, ...observations.filter(item => !item.repeatOf)]
  const requested = ref && first.filter(row => matchesAssignment(row, ref, run))
  if (requested && requested.length !== 1) return samples
  for (const row of requested ?? first) {
    const identity = sampleIdentity(run, row, selection, assignments)
    if (!identity) continue
    const { caseId, key } = identity
    const moments: Moment[] = []
    const append = (item: Comparison) => {
      if (isGroupRevoked(run, comparisonGroupId(item))) return
      if (selection.scope !== 'review' || item.kind === 'validation') moments.push({ row: item, ordinal: 0 })
      for (const [i, repeat] of (item.repetitions ?? []).entries()) {
        if (repeat.kind === item.kind && sameCheck(item, repeat) &&
            (!comparisonCaseId(repeat) || comparisonCaseId(repeat) === comparisonCaseId(item)) &&
            (selection.scope !== 'review' || item.kind === 'validation'))
          moments.push({ row: repeat, ordinal: i + 1 })
      }
    }
    append(row)
    if (row.kind === 'development' && selection.scope !== 'development') {
      for (const extra of rows) if (extra.kind === 'validation' && extra.historyOf === caseId && sameCheck(row, extra))
        append(extra)
    }
    for (const repeat of observations) {
      if (!repeat.repeatOf || isGroupRevoked(run, comparisonGroupId(repeat)) || !sameCheck(row, repeat)) continue
      const side = repeat.candidateNo ? 'candidate' : 'original'
      if (selection.scope !== 'review' && repeat.repeatOf.execution === row.executionIds?.[side])
        moments.push({ row: repeat, ordinal: repeat.repeatOf.ordinal })
    }
    if (moments.length) samples.push({ key, caseId, moments })
  }
  return samples
}

export function ticketIndex(run: Context) {
  const all = new Map<string, Execution | undefined>()
  for (const ticket of run.executionHistory ?? []) all.set(ticket.id, all.has(ticket.id) ? undefined : ticket)
  return all
}

// A dispatched or failed operation, an answer with missing files and an
// answer with an unresolved grade are three separate observations.
export function submission(run: Context, tickets: ReturnType<typeof ticketIndex>, row: Comparison, side: Side, candidate?: number,
  records?: Pick<Records, 'get'>) {
  const answer = row[side], id = row.executionIds?.[side]
  if (!answer || !id) return
  const reused = row.reusedExecutions?.[side]
  if (reused && reused.executionId !== id) return
  const crossRun = reused && reused.sourceRunId !== run.id
  const version = side === 'original' ? 0 : candidate
  if (crossRun && (!run.id || version === undefined || !verifiedTrialReuse(run as Run, row, version, records))) return
  const ticket = crossRun ? undefined : tickets.get(id)
  if (!ticket && !crossRun) return
  if (ticket) {
    const recovered = reused && ticket.status === 'interrupted' && ticket.receipt?.complete
    if ((ticket.status !== 'completed' && ticket.status !== 'reused' && !recovered) ||
        ticket.side !== side || ticket.scope !== row.kind || !ticket.version ||
        ticket.input !== taskInput(row.check) || ticket.answerDigest !== digest(answer) ||
        (ticket.receipt && (!ticket.receipt.complete || ticket.receipt.version !== ticket.version)) ||
        (ticket.publicTrial && (version === undefined || ticket.publicTrial.candidate !== version ||
          !matchesPublicTrial(run as Run, ticket, row, version))) ||
        (run.executionEnvironment && ticket.environment !== run.executionEnvironment)) return
  }
  const files = row.check.fileTask
  if (files) {
    const inventory = deliveryInventory(files, answer)
    const open = openCollection(files), reply = replyMode(files)
    if (inventory.unavailable || (!open && inventory.missing.length) ||
        (open && (inventory.missing.length || reply === 'forbidden') && !inventory.present.length) ||
        (reply === 'required' && !inventory.replyPresent) ||
        Object.values(answer.artifactOmissions ?? {}).some(n => n > 0)) return
  }
  const sourceRunId = reused?.sourceRunId ?? ticket?.reusedFrom?.runId ?? run.id
  const executionId = ticket?.reusedFrom?.id ?? id
  return { ticket, sourceRunId, executionId, key: JSON.stringify([sourceRunId, executionId]),
    reused: reusedExecution(row, side, ticket) }
}

export interface RequirementProgress {
  caseId?: string
  requirementId?: string
  quote: string
  side: TrialSide
  candidate?: number
  count: number
  repeats: number
  unit: SampleScope['unit']
  scope: SampleScope['scope']
  fresh?: boolean
  mode?: TrialMode
  inputs: number
  answered: number
  required: number
  passed: number
  failed: number
  observed: number
  unverified: number
  missing: number
  unresolved: number
  reused: number
  incomparable: number
  // Neither state has an aggregate score. The selected version is still
  // unknown, or the counts belong to each corresponding candidate row.
  pendingSelection?: true
  byCandidate?: true
  executions: { sourceRunId?: string; executionId: string; caseId: string; side: Side; repeat: number; reused: boolean; status: TaskStatus }[]
}
export interface CommissionProgress {
  requirements: RequirementProgress[]
  gaps: string[]
  candidates?: { candidate: number; requirements: RequirementProgress[] }[]
}

type Target = SampleScope & Pick<Measurement, 'count' | 'repeats' | 'side' | 'mode' | 'quote'> & {
  requirementId?: string
  assignment?: DevelopmentAssignment
}
function measure(run: Run, rows: Comparison[], candidate: number | undefined, targets: Target[],
  records?: Pick<Records, 'get'>) {
  const tickets = ticketIndex(run)
  const read = statusForReview(rows, run.acceptance?.field)
  return targets.map(target => {
    const { count, repeats, side, mode, unit, scope, quote, assignment, requirementId } = target
    const pending = candidate === undefined && side === 'selected'
    // Without a locked target there is no single pair to count. A request
    // for a candidate can still be measured independently on each draft.
    const byCandidate = candidate === undefined && !!run.attempts?.length && (side === 'both' || side === 'candidate')
    const sides = pending || byCandidate ? [] : requestedSides(side, candidate ?? 0)
    const required = count * (1 + repeats) * sides.length
    const progress: RequirementProgress = {
      quote, requirementId, caseId: assignment?.id, side, mode, count, repeats, unit, scope, required,
      ...(target.fresh && { fresh: true }), ...(pending && { pendingSelection: true }),
      ...(byCandidate && { byCandidate: true }),
      ...(candidate && sides.includes('candidate') && { candidate }),
      inputs: 0, answered: 0, passed: 0, failed: 0, observed: 0, unverified: 0, missing: required,
      unresolved: 0, reused: 0, incomparable: 0, executions: [],
    }
    if (!sides.length) return progress
    const seen = new Set<string>(), inputs = new Map<string, number>()
    for (const { key, caseId, moments } of samplesFor(run, rows, target, candidate, assignment)) {
      const credits = new Map<Side, Set<number>>(sides.map(s => [s, new Set()]))
      for (const { row, ordinal } of moments) {
        if (ordinal > repeats) continue
        if (sides.length === 2 && differentStart(row)) progress.incomparable++
        for (const s of sides) {
          if (s === 'candidate' && !candidate) continue
          const item = submission(run, tickets, row, s, candidate, records)
          if (!item || seen.has(item.key)) continue
          seen.add(item.key)
          if (item.reused) progress.reused++
          if (item.reused && (target.fresh || scope === 'review' || ordinal)) continue
          const slots = credits.get(s)!
          if (slots.has(ordinal)) continue
          slots.add(ordinal)
          const grade = isUngradedTrial(row) || mode === 'observe' ? 'observed' : read(row, s)
          const status = !grade || grade === 'uncertain' ? 'unverified' : grade
          progress.executions.push({ sourceRunId: item.sourceRunId, executionId: item.executionId,
            caseId, side: s, repeat: ordinal, reused: item.reused, status })
          progress.answered++
          if (status === 'observed') {
            progress.observed++
            if (mode === 'grade') progress.unresolved++
          } else {
            if (status === 'pass') progress.passed++
            else if (status === 'fail') progress.failed++
            else { progress.unverified++; progress.unresolved++ }
          }
        }
      }
      // Keep partial work on either side. Multiple rows with identical input
      // cannot replace an omitted input or fuse unrelated tasks into a pair.
      const completed = [...credits.values()].reduce((sum, slots) => sum + slots.size, 0)
      if (completed) inputs.set(key, Math.max(inputs.get(key) ?? 0, completed))
    }
    progress.inputs = inputs.size
    progress.missing = required - [...inputs.values()].sort((a, b) => b - a).slice(0, count).reduce((s, n) => s + n, 0)
    return progress
  })
}

function assignedTask(run: Run, assignment: DevelopmentAssignment): Target {
  return {
    assignment, quote: assignment.id ?? assignment.groupId, count: 1, repeats: assignment.repeats,
    scope: 'specified', unit: 'inputs', mode: assignment.mode, side: run.variant ? 'both' : assignment.side,
  }
}

// Keep the same ordered set of tasks in each version. Optional tasks are
// included in the case report, but cannot influence the required counts.
function measurements(run: Run, rows: Comparison[], candidate: number | undefined,
  assignments: DevelopmentAssignment[], records?: Pick<Records, 'get'>) {
  const targets: Target[] = [
    ...assignments.map(assignment => assignedTask(run, assignment)),
    ...(run.interpretation?.measurements ?? []),
  ]
  const candidates: NonNullable<CommissionProgress['candidates']> = []
  if (!targets.length) return { requirements: [], candidates }
  const requirements = measure(run, rows, candidate, targets, records)
  if (candidate === undefined || (!candidate && targets.some(t => t.side === 'both' || t.side === 'candidate'))) {
    for (const [i, version] of (run.attempts ?? []).entries()) {
      const actual = rows.map(row => publicResult(version, row) ?? row)
      candidates.push({ candidate: i + 1, requirements: measure(run, actual, i + 1, targets, records) })
    }
    if (candidate === 0 && candidates.length) {
      const explicit = (item: RequirementProgress) => item.side === 'candidate' || item.side === 'both'
      const missing = (items: RequirementProgress[]) => items.reduce((sum, item, i) =>
        sum + (explicit(item) && targets[i].assignment?.mandatory !== false ? item.missing : 0), 0)
      const best = candidates.reduce((a, b) => missing(b.requirements) < missing(a.requirements) ? b : a)
      const useWitness = missing(best.requirements) < missing(requirements)
      for (const [i, item] of requirements.entries()) {
        if (!explicit(item)) continue
        if (targets[i].assignment?.mandatory === false) {
          for (const version of candidates)
            if (version.requirements[i].missing < requirements[i].missing) requirements[i] = version.requirements[i]
        } else if (useWitness) requirements[i] = best.requirements[i]
      }
    }
  }
  return { requirements, candidates }
}

// Explicit assignments are available even with no agent or interpretation.
export function commissionProgress(run: Run, rows = run.comparisons ?? [],
  candidate = run.versionKind ? run.selectedAttempt ?? 0 : undefined, records?: Pick<Records, 'get'>): CommissionProgress {
  const progress = measurements(run, rows, candidate, developmentObligations(run), records)
  return { requirements: progress.requirements, gaps: requirementGaps(progress),
    ...(progress.candidates.length && { candidates: progress.candidates }) }
}

// A gap in the commission can describe an actual failure on either side.
// Each version's grade is derived separately from its own answers.
export function requirementGaps({ requirements, candidates = [] }: Pick<CommissionProgress, 'requirements' | 'candidates'>,
  includeGrades = true) {
  const gaps = (item: RequirementProgress, label: string) => [
    ...(item.scope === 'unknown' ? [label + ' 的适用范围未明确。'] : []),
    ...(item.missing ? [label + ' 尚缺 ' + item.missing + ' 次完整作答。'] : []),
    ...(includeGrades && item.failed ? [label + ' 有 ' + item.failed + ' 次未通过判据。'] : []),
    ...(includeGrades && item.unresolved ? [label + ' 有 ' + item.unresolved + ' 次判定未核实。'] : []),
    ...(item.incomparable ? [label + ' 两版的执行初态不一致。'] : []),
  ]
  return requirements.flatMap((item, i) => {
    const label = item.caseId ? '指定案例 ' + item.caseId : '要求 ' + (i + 1)
    if (item.pendingSelection) return [label + ' 尚未定版。']
    if (item.byCandidate) return candidates.flatMap(version => gaps(version.requirements[i],
      label + (item.side === 'both' ? '（起始版与候选版 #' : '（候选版 #') + version.candidate + '）'))
    return gaps(item, label)
  })
}

type TaskStatus = 'pass' | 'fail' | 'observed' | 'unverified' | 'missing' | 'error'
export interface DevelopmentCoverage extends Omit<DevelopmentAssignment, 'id' | 'prompt' | 'fileTask' | 'primary'> {
  caseId?: string
  candidate?: number
  comparison?: number
  incomparable?: boolean
  versions: {
    side: 'original' | 'candidate'
    first: TaskStatus
    repeats: number
    missingRepeats: number
  }[]
}

// The per-task report displays the same receipts as the quantity check.
// An optional task can show a different attempted version, but never counts
// towards the choice of a common witness for the required measurements.
export function developmentCoverage(run: Run, rows = run.comparisons ?? [], records?: Pick<Records, 'get'>): DevelopmentCoverage[] {
  const assignments = developmentAssignments(run)
  if (!assignments.length) return []
  const candidate = run.versionKind ? run.selectedAttempt ?? 0 : undefined
  const { requirements, candidates } = measurements(run, rows, candidate, assignments, records)
  return assignments.flatMap((ref, i) => {
    const { groupId, mode, mandatory, id: caseId, repeats } = ref
    const result = requirements[i]
    const side = result.side
    const index = rows.findIndex(row => matchesAssignment(row, ref, run))
    const results = result.byCandidate ? candidates.map(v => v.requirements[i]) : [result]
    return results.map(item => {
      const versions = item.pendingSelection ? [] : requestedSides(side, candidate ?? 0).map(side => {
        const answers = item.executions.filter(e => e.side === side)
        const first = answers.find(e => !e.repeat)?.status ?? (rows[index]?.error ? 'error' : 'missing')
        const measured = answers.filter(e => e.repeat).length
        return { side, first, repeats: measured, missingRepeats: Math.max(0, repeats - measured) }
      })
      return { caseId, groupId, mode, side, repeats, mandatory, versions,
        ...(index >= 0 && { comparison: index + 1 }),
        ...(item.candidate && { candidate: item.candidate }),
        ...(item.incomparable && { incomparable: true }) }
    })
  })
}
