import { scoringInputs } from '../evaluation/model-files.ts'
import { criterionReferences, fileChecks } from '../evaluation/plan.ts'
import { createHash } from 'node:crypto'
import type { Answer, Comparison, Run, Skill, Verdict } from '../../contract.ts'
import { comparisonGroupId, isMaterialGroupRevokedLive, isRootDevelopmentRevoked, resolveComparisonSource } from '../controls.ts'
import type { Records } from '../records.ts'
import { publicCase } from '../public-cases.ts'
import { observationAssessmentsFor } from '../public-research.ts'
import { sameCheck } from '../evidence-overlap.ts'
import { currentDisputes } from './disputes.ts'
import { comparablePair, freshPair, conflicts, criterionTiming, effectiveStatus, isUngradedTrial, pairedChecks, supplementalPair } from '../assessment-score.ts'
import { deployedComponentDigest } from '../components.ts'
import { componentChanges } from '../contrast.ts'
import { contrastScope, sameDeployment } from '../contrast-contract.ts'
import { singleTrialSide } from '../experiment-summary.ts'
import { digest, taskInput } from '../execution.ts'
import { filePrompt, publicFiles, visibleFiles } from '../file-task.ts'
import { collectionNotice, collectionScope, publicSubmissionFiles } from '../task-environment-context.ts'
import { recordedCapabilities } from '../trial-context.ts'
import { observedEnvironment, restoredChecks } from './observed-environment.ts'
import { observedService } from './recompute.ts'
import { observedTools } from './observed-tools.ts'
import { deliveryPaths, openCollection } from '../file-contract.ts'
import type { Execution } from '../project-contract.ts'
import { resolveComparisonReceipt, type ResolvedComparisonReceipt, verifySubmission } from '../sealed-submission.ts'
import { EnvironmentIntegrityError } from '../environments/index.ts'
import type { InteractionEvidence } from '../environments/interaction-evidence.ts'
import { exposedInputs, fileHistory } from './input-history.ts'
import { usesDailyRequest } from '../usage-scenarios.ts'
import { desk } from './desk.ts'
import { comparisonCaseId } from '../opinions.ts'
import { study, type Entry, type Outcome, type Trial } from './study.ts'
import type { FieldLink, FieldReport, FileReuse } from './types.ts'

type Side = FieldLink['side']
type Source = {
  comparison: number
  side: Side
  repeat?: number
  row: Comparison
  executionId?: string
  receipt?: Execution['receipt']
  status: Outcome
  verified: boolean
  assessments?: Run['observationAssessments']
  reusedInputs?: Map<string, FileReuse>
  timeSource?: 'measured' | 'reused'
  componentCall?: true
  seenInput?: boolean
  daily?: boolean
  reviewTarget: string
  raw?: Verdict['status']
}
type InteractionReader = (root: string, project: string, receipt: NonNullable<Execution['receipt']>) => InteractionEvidence
export type Archive = {
  root: string
  baseline: Skill[]
  interaction?: InteractionReader
  records?: Records
}
export function rowRevoked(
  run: Run, row: Comparison, records?: Pick<Records, 'get'>, live = records?.get(run.id) ?? run,
): boolean {
  const gid = comparisonGroupId(row)
  if (gid && isMaterialGroupRevokedLive(run, gid, records)) return true
  if (gid && live !== run && isMaterialGroupRevokedLive(live, gid, records)) return true
  return !resolveComparisonSource(run, row, records).usable
}
export const sections = ['input', 'answer', 'actions', 'check', 'reference'] as const
type Section = (typeof sections)[number]

export function citation({ comparison, side, repeat }: Pick<FieldLink, 'comparison' | 'side' | 'repeat'>) {
  return 'E' + comparison + (side === 'candidate' ? 'C' : 'O') + (repeat ? 'R' + repeat : '')
}

function attachments(files?: Record<string, string>, encodings?: Record<string, 'base64'>) {
  return Object.fromEntries(Object.entries(files ?? {}).map(([path, value]) => {
    if (encodings?.[path] !== 'base64') return [path, value]
    const bytes = Buffer.from(value, 'base64')
    return [path, { encoding: 'base64', bytes: bytes.length, digest: digest(value) }]
  }))
}

function grade(row: Comparison, side: Side) {
  return side === 'candidate' ? row.candidateVerdict : row.originalVerdict
}

function submission(source: Source, project: string, archive: Archive, tools?: ReturnType<typeof observedTools>) {
  const { row, side, receipt } = source
  const { check } = row
  const answer = row[side]
  const files = publicFiles(check)
  const visible = visibleFiles(files)
  const task = check.fileTask
  const v = grade(row, side)
  const delivered = answer && publicSubmissionFiles(answer, task)
  const actions = answer && {
    ...(tools && { observedTools: tools }),
    observedService: answer.service && observedService(task?.service, answer.service),
    observedEnvironment: answer.environment && observedEnvironment(answer.environment),
    ...(!receipt || !archive.interaction ? { coverage: '未核对拒绝事件，未见动作不能证明没有尝试。' }
      : { audit: archive.interaction(archive.root, project, receipt) }),
  }
  return {
    // Part of the sealed view hash. Never an inspectable section. Even
    // byte-identical submissions can come from different executions or rules.
    binding: digest([project, row.executionIds?.[side], receipt, row.grading?.version, check.scoring]),
    input: {
      prompt: filePrompt(check.prompt, files),
      ...(answer?.environment && {
        components: answer.environment.components.map(recordedCapabilities),
      }),
      ...(visible && { files: { ...visible, inputs: attachments(visible.inputs, visible.encodings) } }),
    },
    answer: answer ? {
      output: answer.output,
      artifacts: attachments(delivered?.artifacts, delivered?.artifactEncodings),
      collection: collectionNotice(task, answer),
      extraFiles: delivered?.extraArtifactCount, durationMs: answer.durationMs,
    } : null,
    actions: actions ?? null,
    check: {
      ...(isUngradedTrial(row) && { ungraded: true }),
      ...(source.assessments?.length && { assessments: source.assessments }),
      ...(row.historyOf && { historyOf: row.historyOf }),
      ...(row.postHocEvaluation && { postHocEvaluation: row.postHocEvaluation }),
      trialMaterials: check.trialMaterials, provenance: check.provenance, conditions: check.conditions, doubts: check.doubts,
      scoringInputs: scoringInputs(row, side),
      ...(row.grading?.methods.some(m => m.kind === 'python') && {
        scripts: row.grading.methods.filter(m => m.kind === 'python').map(({ id, requirement }) => ({
          id, requirement, controls: row.grading!.checks.filter(c => Object.hasOwn(c.actual, id)).map(c => ({
            source: c.source, expected: c.expected[id], actual: c.actual[id], exploratory: !!c.exploratory,
          })),
        })),
      }),
      status: source.status, raw: source.raw, reason: v?.reason, findings: v?.findings,
      ...(row.review?.scopeLimits?.length && { scopeLimits: row.review.scopeLimits }),
      review: row.review?.status, error: !!row.error,
      ...(!isUngradedTrial(row) && restoredChecks(answer?.environment)),
      requiredPaths: task && !openCollection(task) ? deliveryPaths(task) : [],
    },
    // Distinguish the oracle from what the actor saw. Do not include private
    // scripts, task service source, unvisited pages, or evaluator controls.
    reference: isUngradedTrial(row) ? { source: row.source, observeOnly: true } : {
      source: row.source,
      ...(check.scoring
        ? { criteria: criterionReferences(check.scoring), description: check.expected }
        : { expected: check.expected, match: check.match }),
      ...(task && {
        outputs: attachments(task.outputs, task.encodings), evaluators: task.evaluators,
        fileChecks: fileChecks(check, check.scoring).map(({ expected, ...method }) => method),
      }),
    },
  }
}

function summary(row: Comparison, answer: Answer | undefined, source: Source) {
  const task = row.check.fileTask
  const collection = task && answer && collectionScope(task, answer)
  return JSON.stringify({
    ...(isUngradedTrial(row) && { observeOnly: true }),
    ...(row.postHocEvaluation && { postHoc: true, priorInspected: !!row.postHocEvaluation.priorInspectedAt }),
    from: row.kind, origin: row.source,
    prompt: row.check.prompt, entry: row.check.fileTask?.actorView,
    inputs: Object.keys(row.check.fileTask?.inputs ?? {}),
    required: task && !openCollection(task) ? deliveryPaths(task) : [],
    delivered: collection?.present, collection: collection?.scope,
    extraFiles: collection?.extra || undefined, reply: !!answer?.output,
    observedCalls: answer?.service?.calls.length, laterEvaluations: source.assessments?.length, grade: source.raw, review: row.review?.status,
    missing: !answer, error: !!row.error,
  })
}

function outcomes(row: Comparison, side: Side, verified: boolean, disputes?: Set<string>): Outcome {
  if (!verified || isUngradedTrial(row) || row.error || (row.review && !['accept','overlap'].includes(row.review.status))) return 'unknown'
  const status = effectiveStatus(row, side, undefined, disputes)
  return status === 'pass' || status === 'fail' ? status : 'unknown'
}

// Bind only what is in the trusted execution journal. An attempt can be
// missing without making the entire project invalid. An inconsistent signed-in
// submission must never turn into a positive finding or be handed to Pi.
export function assemble(run: Run, archive: Archive) {
  const project = run.projectId ?? run.id
  const sources = new Map<string, Source>()
  const records = new Map<string, Buffer>()
  const tickets = new Map<string, Execution>()
  for (const item of run.executionHistory ?? []) {
    if (tickets.has(item.id)) throw new EnvironmentIntegrityError()
    tickets.set(item.id, item)
  }
  const receiptCache = new Map<string, ResolvedComparisonReceipt | null>()
  const resolveTicket = (targetRow: Comparison, side: Side) =>
    resolveComparisonReceipt(run, targetRow, side, {
      environmentRoot: archive.root,
      records: archive.records,
      localById: tickets,
      cache: receiptCache,
    })
  const live = archive.records?.get(run.id) ?? run
  const rootRevoked = isRootDevelopmentRevoked(run) ||
    isMaterialGroupRevokedLive(live, 'development-inputs', archive.records)
  const activeReference = rootRevoked ? undefined : run.reference
  const activeProtocol = rootRevoked ? undefined : run.protocol
  const activeDailyRequest = rootRevoked ? undefined : run.dailyRequest
  const activeTrial = rootRevoked ? undefined : run.trial
  const versions = { original: digest(archive.baseline.map(deployedComponentDigest)), candidate: digest(run.skills?.map(deployedComponentDigest) ?? []) }
  // A version number alone is not a change. Compare the actual installation
  // even when the actor independently produced two different valid receipts.
  const deploymentScope = run.skills ? contrastScope(componentChanges(archive.baseline, run.skills)) : undefined
  // Only the original contract and its submission define the review target.
  const objective = digest([project, run.id, run.acceptance?.id, run.selectedAttempt, versions,
    run.goal, activeReference, activeProtocol, activeDailyRequest, activeTrial, run.conversation?.revision,
    rootRevoked ? undefined : run.interpretation,
    run.modelRoute])
  const used = new Set<string>()
  const entries: Entry[] = []
  const selected: Side = run.skills ? 'candidate' : 'original'
  const rows = run.comparisons ?? []
  const exposed = exposedInputs(run)
  const materials = fileHistory(run)
  const seenInputs = new Set<string>()
  type PairExclusion = 'sameDeployment' | 'conflict' | 'environment' | 'grading' | 'scope' | 'reused' | 'unresolved'
  const pairing = new Map<Comparison, 'paired' | PairExclusion>()
  let bothVersions = 0
  const add = (row: Comparison, comparison: number,
    disputed: Record<Side, Map<Comparison, Set<string>>>, repeat?: number) => {
    const revoked = rowRevoked(run, row, archive.records, live) ||
      (!!repeat && rowRevoked(run, rows[comparison - 1], archive.records, live))
    const scenario = taskInput(row.check)
    const origin: Trial['source'] = repeat || row.source === 'history' || row.review?.status === 'overlap' ||
      (row.kind === 'validation' && exposed(row, scenario))
      ? 'regression'
      : row.kind === 'development' ? 'development'
      : 'exploration'
    const fileReuse = origin === 'exploration' ? materials.previous(row.check.fileTask) : undefined
    const reusedInputs = origin === 'exploration' ? materials.reusedInputs(row.check.fileTask) : undefined
    for (const file of row.check.trialMaterials?.files ?? [])
      if (file.use === 'input' && file.developmentFiles?.length) reusedInputs?.set(file.name, 'development')
    if (origin === 'exploration') materials.tested(row.check.fileTask)
    const pair: Trial[] = []
    const runs: ResolvedComparisonReceipt[] = []
    // The first answer follows the requested sides. Repeats can be added
    // for just one side even when both versions took the initial trial.
    const single = singleTrialSide(run, rows[comparison - 1])
    const sides: Side[] = row.historyOf && !repeat
      ? (['candidate', 'original'] as const).filter(side => row[side] || row.executionIds?.[side])
      : !run.skills ? ['original']
      : repeat && (row.executionIds?.original || row.executionIds?.candidate)
        ? (['candidate', 'original'] as const).filter(side => row.executionIds?.[side])
        : single ? [single] : ['candidate', 'original']
    for (const side of sides) {
      const id = [comparison, side, repeat ?? 0].join('/')
      const answer = row[side]
      const resolved = revoked ? undefined : resolveTicket(row, side)
      const ticket = resolved?.ticket
      if (answer && resolved && ticket) {
        const scopeAndRevisionOk = resolved.crossRun
          ? row.reusedExecutions?.[side]?.executionId === ticket.id &&
            row.reusedExecutions?.[side]?.sourceRunId === resolved.sourceRunId
          : ticket.scope === row.kind && ticket.revision === (run.conversation?.revision ?? 1)
        if (
          ticket.input !== scenario ||
          ticket.side !== side ||
          ticket.components !== versions[side] ||
          ticket.answerDigest !== digest(answer) ||
          !['completed', 'reused'].includes(ticket.status) ||
          !scopeAndRevisionOk ||
          used.has(ticket.id)
        ) {
          throw new EnvironmentIntegrityError()
        }
        verifySubmission(archive.root, project, ticket, answer)
        used.add(ticket.id)
        runs.push(resolved)
      }
      const verified = !revoked && !!(answer && ticket && ticket.receipt)
      const disputes = disputed[side].get(row)
      const status = outcomes(row, side, verified, disputes)
      const prior = rows[comparison - 1]
      const original = repeat ? prior.repetitions![repeat - 1] : prior
      const raw = grade(original, side)
      const reviewTarget = digest([objective, id, original.check, original.grading?.version, original.source,
        ticket?.id, ticket?.receipt, ticket?.answerDigest, ticket?.reusedFrom])
      const source: Source = { row, comparison, side, repeat, receipt: ticket?.receipt, status, verified, reviewTarget, raw: raw?.status }
      if (verified && reusedInputs?.size) source.reusedInputs = reusedInputs
      if (verified && ticket) {
        const assessments = observationAssessmentsFor(run, ticket.id, archive.records, run.acceptance)
        if (assessments.length) source.assessments = assessments
      }
      if (!revoked && (answer || ticket)) source.executionId = row.executionIds?.[side]
      const reusedReceipt = Boolean(
        ticket?.status === 'reused' ||
          ticket?.reusedFrom ||
          resolved?.crossRun ||
          resolved?.recovered ||
          (ticket && row.reusedExecutions?.[side]?.executionId === ticket.id),
      )
      if (verified) source.timeSource = reusedReceipt ? 'reused' : 'measured'
      sources.set(id, source)
      const tools = verified
        ? observedTools(
            reusedReceipt && ticket!.status !== 'reused' && !ticket!.reusedFrom
              ? { ...ticket!, status: 'reused' }
              : ticket!,
            answer!,
            side === 'original' ? archive.baseline : run.skills!,
            run.harness ?? 'codex',
          )
        : undefined
      if (tools?.calls.some(call => call.component && call.entry)) source.componentCall = true
      const visible = verified ? submission(source, project, archive, tools) : undefined
      const bytes = visible ? Buffer.from(JSON.stringify(visible)) : undefined
      if (bytes) records.set(id, bytes)
      if (visible && !repeat) {
        source.daily = !!activeDailyRequest && usesDailyRequest(row.check, activeDailyRequest)
        if (seenInputs.has(scenario)) source.seenInput = true
      }
      pair.push({
        id, scenario, subject: side, family: row.kind, source: verified ? origin : 'exploration',
        ...(fileReuse && verified && { fileReuse }),
        observations: [{
          check: 'recorded', kind: 'judgment', method: 'submission',
          outcome: status, detail: revoked ? JSON.stringify({ revoked: true, from: row.kind, missing: true }) : summary(row, answer, source),
          ref: id,
          ...(bytes && { sha256: fingerprintBytes(bytes) }),
        }],
      })
    }
    if (!repeat && row.kind === 'validation') seenInputs.add(scenario)
    if (!revoked && pair.length === 2 && runs.length === 2 && runs.every(r => r.ticket.receipt)) {
      if (!repeat) bothVersions++
      const [a, b] = runs
      const status = sameDeployment(deploymentScope) ? 'sameDeployment' : isUngradedTrial(row) ? 'scope'
        : pair.some(t => sources.get(t.id)?.timeSource === 'reused') ? 'reused'
        : a.ticket.environment !== b.ticket.environment || a.ticket.taskEnvironment !== b.ticket.taskEnvironment ? 'environment'
        : a.ticket.grading !== b.ticket.grading ? 'grading'
        : !freshPair(row, tickets) ? 'scope'
        : disputed.candidate.has(row) || disputed.original.has(row) ? 'conflict'
        : comparablePair(row) ? 'paired' : 'unresolved'
      pairing.set(row, status)
      if (!repeat && status === 'paired' && criterionTiming(row) === 'prior') {
        for (const t of pair) t.pair = String(comparison)
      }
    }
    for (const trial of pair) entries.push({ type: 'trial', trial })
  }
  for (const [i, row] of rows.entries()) {
    const repeats = (row.repetitions ?? []).map(r => {
      if (r.kind !== row.kind || isUngradedTrial(r) !== isUngradedTrial(row) || !sameCheck(row, r)) throw new EnvironmentIntegrityError()
      return {
        ...r,
        ...(row.review && !['accept', 'overlap'].includes(row.review.status) && { review: row.review }),
      }
    })
    const attempts = [row, ...repeats]
    const disputes = {
      candidate: conflicts(attempts, undefined, 'candidate'),
      original: conflicts(attempts, undefined, 'original'),
    }
    add(row, i + 1, disputes)
    repeats.forEach((r, j) => add(r, i + 1, disputes, j + 1))
  }
  const linkedPairs = new Map<Comparison, { candidate: number; original: number; row: Comparison }>()
  for (const [i, base] of rows.entries()) {
    if (!base.historyOf || !base.original) continue
    const candidate = rows.findIndex(c => publicCase(c) && comparisonCaseId(c) === base.historyOf) + 1
    const original = i + 1
    const after = sources.get(candidate + '/candidate/0')
    const before = sources.get(original + '/original/0')
    if (!after?.verified || !before?.verified || !['pass', 'fail'].includes(after.status) ||
        !['pass', 'fail'].includes(before.status) || sameDeployment(deploymentScope)) continue
    const row = supplementalPair(after.row, before.row, tickets)
    if (!row || criterionTiming(row) !== 'prior') continue
    pairing.set(row, 'paired')
    linkedPairs.set(base, { candidate, original, row })
    bothVersions++
  }
  const report = study(entries)({
    request: digest([run.id, run.goal, activeReference, activeDailyRequest, run.conversation?.revision,
      versions, run.modelRoute, activeProtocol,
      [...sources.values()].map(s => [s.seenInput, s.daily, s.reviewTarget,
        ...(s.reusedInputs ? [[...s.reusedInputs]] : [])])]),
    subject: selected, ...(run.skills && { against: 'original' }),
    questions: [{ check: 'recorded', methods: ['submission'] }],
  })
  const room = desk(report)
  const aliases = new Map<string, FieldLink>()
  const keys = new Map<string, string>()
  const list = room.view.trials.map((trial, i) => {
    const row = report.evidence[i]
    const src = sources.get(row.id)!
    const { comparison, side, repeat, row: compRow, executionId } = src
    const observation = trial.questions[0].observations[0]
    const cite = citation({ comparison, side, repeat })
    keys.set(cite, observation.cite!)
    const caseId = comparisonCaseId(compRow)
    const sourceRunId = compRow.reusedExecutions?.[side]?.sourceRunId ?? (executionId ? run.id : undefined)
    const criteriaVersion = compRow.grading?.version
    const verdict = grade(compRow, side)
    const evaluationVersion = verdict?.version
    const link: FieldLink = {
      comparison,
      ...(caseId && { caseId }),
      side,
      ...(repeat && { repeat }),
      ...(executionId && { executionId }),
      ...(sourceRunId && { sourceRunId }),
      ...(criteriaVersion && { criteriaVersion }),
      ...(evaluationVersion && { evaluationVersion }),
      observation: row.facts[0].id,
    }
    aliases.set(cite, link)
    return {
      ...(src.seenInput && { seenInput: true }),
      cite, comparison, ...(caseId && { caseId }), side, repeat, scenario: trial.scenario, source: trial.source, inspectable: !!observation.inspectable,
      ...(src.verified && { executionId, sourceRunId, criteriaVersion, evaluationVersion }),
      ...(row.fileReuse && { fileReuse: row.fileReuse }),
      ...(src.reusedInputs && { reusedInputs: Object.fromEntries(src.reusedInputs) }),
      ...(rows[comparison - 1].historyOf && { historyOf: rows[comparison - 1].historyOf }),
      timeSource: src.timeSource,
      status: row.state, ...JSON.parse(observation.detail),
    }
  })
  const tested = report.evidence.filter(t => t.subject === selected && !sources.get(t.id)?.repeat)
  const coverage: FieldReport['coverage'] = {
    cases: rows.length, inputs: new Set(tested.filter(t => records.has(t.id)).map(t => t.scenario)).size,
    repeats: report.summary.attempts - tested.length, pairs: report.pairs.length + linkedPairs.size,
    exceptions: report.evidence.flatMap(t => {
      if (t.state === 'pass') return []
      const { side, comparison, repeat } = sources.get(t.id)!
      return [{ side, comparison, ...(repeat && { repeat }), state: t.state }]
    }),
  }
  if (activeDailyRequest) coverage.daily = { candidate: [], original: [] }
  const reusedFiles = tested.flatMap(t => t.fileReuse ? [{ comparison: sources.get(t.id)!.comparison, from: t.fileReuse }] : [])
  if (reusedFiles.length) coverage.reusedFiles = reusedFiles
  const paired = report.pairs.map(p => sources.get(p.candidate)!.comparison)
  for (const { original } of linkedPairs.values()) paired.push(original)
  coverage.pairedCases = paired
  if (bothVersions > paired.length) coverage.bothVersions = bothVersions
  const changes = report.pairs.map(pair => {
    const { row, comparison } = sources.get(pair.candidate)!
    return { comparison, checks: pairedChecks(row) }
  })
  const controls = [...linkedPairs.values()].map(({ original, candidate, row }) => {
    changes.push({ comparison: original, checks: pairedChecks(row) })
    return { comparison: original, candidate: citation({ comparison: candidate, side: 'candidate' }),
      original: citation({ comparison: original, side: 'original' }) }
  })
  const index = { list, paired, coverage, changes, deploymentScope, ...(controls.length && { controls }) }
  const inspect = async (cite: string, fields: Section[]) => {
    const bytes = await room.inspect(keys.get(cite) ?? '', async (id, ref) => {
      if (ref !== id || !records.has(id)) throw new EnvironmentIntegrityError()
      return records.get(id)!
    })
    const all = JSON.parse(bytes.toString())
    const link = aliases.get(cite)!
    if (all.answer) all.answer.timeSource = sources.get([link.comparison, link.side, link.repeat ?? 0].join('/'))?.timeSource
    return Object.fromEntries(fields.map(f => [f, all[f]]))
  }
  return { index, aliases, report, inspect, sources, pairing, linkedPairs,
    context: () => ({ run, records: archive.records, baseline: archive.baseline }),
    rows, tickets, rawDisputes: currentDisputes(run), conditions: run.acceptance?.conditions,
  }
}

function fingerprintBytes(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}
