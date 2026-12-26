import { scoringInputs } from '../evaluation/model-files.ts'
import { createHash } from 'node:crypto'
import type { Answer, Comparison, Run, Skill, Verdict } from '../../contract.ts'
import { needsDeliveryReview } from '../review-policy.ts'
import { isMaterialGroupRevokedLive, isRootDevelopmentRevoked, resolveComparisonSource } from '../controls.ts'
import type { Records } from '../records.ts'
import { publicCase } from '../public-cases.ts'
import { serviceRechecks } from '../public-execution-evidence.ts'
import { sameCheck } from '../evidence-overlap.ts'
import { caseRules } from '../case-rules.ts'
import { contentGap } from './content-gap.ts'
import { comparablePair, sameComparisonScope, scoringConflict, conflicts, effectiveStatus, invalidFor, pairedChecks } from '../assessment-score.ts'
import { componentDigest } from '../components.ts'
import { componentChanges } from '../contrast.ts'
import { contrastScope, sameDeployment } from '../contrast-contract.ts'
import { digest, taskInput } from '../execution.ts'
import { filePrompt, publicFiles, visibleFiles } from '../file-task.ts'
import { publicSubmissionFiles } from '../task-environment-context.ts'
import { recordedCapabilities } from '../trial-context.ts'
import { observedEnvironment, restoredChecks } from './observed-environment.ts'
import { calculationEvidence, observedService, recordedTools } from './recompute.ts'
import { reviewObservations } from './review-observations.ts'
import { observedTools } from './observed-tools.ts'
import { deliveryPaths } from '../file-contract.ts'
import type { Execution } from '../project-contract.ts'
import { resolveComparisonReceipt, type ResolvedComparisonReceipt, verifySubmission } from '../sealed-submission.ts'
import { EnvironmentIntegrityError } from '../environments/index.ts'
import type { InteractionEvidence } from '../environments/interaction-evidence.ts'
import { validQuote } from '../protocol.ts'
import { fileHistory } from './input-history.ts'
import { usesDailyRequest } from '../usage-scenarios.ts'
import { desk } from './desk.ts'
import { comparisonCaseId } from '../opinions.ts'
import { study, type Entry, type Outcome, type Trial } from './study.ts'
import type { FieldLink, FieldReport, RequirementEvidence } from './types.ts'

type Side = FieldLink['side']
type Source = {
  comparison: number
  side: Side
  repeat?: number
  row: Comparison
  receipt?: Execution['receipt']
  status: Outcome
  verified: boolean
  serviceRechecks?: ReturnType<typeof serviceRechecks>
  timeSource?: 'measured' | 'reused'
  componentCall?: true
  // Host-only. The reviewer may quote only content available in the sealed view.
  facts?: { source: RequirementEvidence['source']; attachment?: string; value: string }[]
  binaryInputs?: Set<string>
  eligible?: boolean
  daily?: boolean
  observationKey?: string
  hasActions?: true
  reviewTarget: string
  raw?: Verdict['status']
}
type InteractionReader = (root: string, project: string, receipt: NonNullable<Execution['receipt']>) => InteractionEvidence
export type Archive = { root: string; baseline: Skill[]; interaction?: InteractionReader; records?: Records }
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

function submission(source: Source, project: string, archive: Archive, saved?: FieldReport, tools?: ReturnType<typeof observedTools>) {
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
    observedEnvironment: answer.environment && observedEnvironment(answer.environment, !saved || !!saved.includesRepositoryChanges),
    ...(!receipt || !archive.interaction ? { coverage: '未核对拒绝事件，未见动作不能证明没有尝试。' }
      : { audit: archive.interaction(archive.root, project, receipt) }),
  }
  return {
    // Part of the sealed view hash. Never an inspectable section. Even
    // byte-identical submissions can come from different executions or rules.
    binding: digest([project, row.executionIds?.[side], receipt, row.grading?.version, check.scoring]),
    input: {
      prompt: filePrompt(check.prompt, files),
      ...((!saved || saved.includesEnvironmentTools) && answer?.environment && {
        components: answer.environment.components.map(recordedCapabilities),
      }),
      ...(visible && { files: { ...visible, inputs: attachments(visible.inputs, visible.encodings) } }),
    },
    answer: answer ? {
      output: answer.output,
      artifacts: attachments(delivered?.artifacts, delivered?.artifactEncodings),
      extraFiles: delivered?.extraArtifactCount, durationMs: answer.durationMs,
    } : null,
    actions: actions ?? null,
    check: {
      ...(row.observeOnly && { ungraded: true }),
      serviceRechecks: source.serviceRechecks,
      provenance: check.provenance, conditions: check.conditions, doubts: check.doubts,
      scoringInputs: scoringInputs(row, side),
      status: source.status, raw: source.raw, reason: v?.reason, findings: v?.findings,
      ...(row.review?.scopeLimits?.length && { scopeLimits: row.review.scopeLimits }),
      review: row.review?.status, error: !!row.error, reassessment: row.reassessment?.outcome,
      ...(!row.observeOnly && restoredChecks(answer?.environment)),
      requiredPaths: task ? deliveryPaths(task) : [],
    },
    // Distinguish the oracle from what the actor saw. Do not include private
    // scripts, task service source, unvisited pages, or evaluator controls.
    reference: row.observeOnly ? { source: row.source, observeOnly: true } : {
      source: row.source, expected: check.expected, match: check.match,
      ...(task && { outputs: attachments(task.outputs, task.encodings), evaluators: task.evaluators }),
    },
  }
}

function summary(row: Comparison, answer: Answer | undefined, source: Source) {
  const files = answer && publicSubmissionFiles(answer, row.check.fileTask)
  return JSON.stringify({
    ...(row.observeOnly && { observeOnly: true }),
    from: row.kind, origin: row.source, reserved: row.reservedIndex,
    prompt: row.check.prompt, entry: row.check.fileTask?.actorView,
    inputs: Object.keys(row.check.fileTask?.inputs ?? {}),
    required: row.check.fileTask && deliveryPaths(row.check.fileTask),
    delivered: answer && Object.keys(files?.artifacts ?? {}),
    extraFiles: files?.extraArtifactCount, reply: !!answer?.output,
    observedCalls: answer?.service?.calls.length, serviceRechecks: source.serviceRechecks?.length, grade: source.raw, review: row.review?.status,
    missing: !answer, error: !!row.error,
  })
}

function outcomes(row: Comparison, side: Side, verified: boolean, disputes?: Set<string>): Outcome {
  if (!verified || row.observeOnly || row.error || invalidFor(row) || (row.review && !['accept','overlap'].includes(row.review.status))) return 'unknown'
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
  const rootRevoked = isRootDevelopmentRevoked(run)
  const activeReference = rootRevoked ? undefined : run.reference
  const activeProtocol = rootRevoked ? undefined : run.protocol
  const activeDailyRequest = rootRevoked ? undefined : run.dailyRequest
  const activeTrial = rootRevoked ? undefined : run.trial
  const versions = { original: digest(archive.baseline.map(componentDigest)), candidate: digest(run.skills?.map(componentDigest) ?? []) }
  // A version number alone is not a change. Compare the actual installation
  // even when the actor independently produced two different valid receipts.
  const deploymentScope = run.skills ? contrastScope(componentChanges(archive.baseline, run.skills)) : undefined
  // Only the original contract and its submission define the review target.
  // Never mix user_only `run.validation` / `additionalValidations` into delivery review (Plan §5.3).
  const objective = digest([project, run.id, run.acceptance?.id, run.selectedAttempt, versions,
    run.goal, activeReference, activeProtocol, activeDailyRequest, activeTrial, run.conversation?.revision,
    run.modelRoute])
  const used = new Set<string>()
  // Completed reports are pinned to the exact sections the reviewer saw.
  // Do not add an observation retroactively when reopening an older report.
  const saved = run.acceptance?.field?.report
  const includeTools = !saved || saved.includesToolEvents
  const entries: Entry[] = []
  const selected: Side = run.skills ? 'candidate' : 'original'
  const rows = run.comparisons ?? []
  const publicInputs = new Set([...rows, ...(run.unmeasuredProbes ?? []), ...(run.publicObservations ?? [])]
    .filter(row => row.kind !== 'validation' || row.source === 'history' ||
      row.review?.status === 'overlap')
    .map(row => taskInput(row.check)))
  const materials = fileHistory(run)
  const seenInputs = new Set(publicInputs)
  const requirements = [run.goal]
  if (!rootRevoked && activeProtocol) {
    for (const rule of [...(activeProtocol.requirements ?? []), ...caseRules({ goal: run.goal, reference: activeReference, protocol: activeProtocol })]) {
      if (rule.source === 'reference' && validQuote(run.goal, rule.authorityQuote) && validQuote(activeReference, rule.quote))
        requirements.push(rule.quote)
    }
  }
  const reviewablePairs: number[] = []
  type PairExclusion = 'sameDeployment' | 'conflict' | 'environment' | 'grading' | 'scope' | 'unresolved'
  const pairing = new Map<Comparison, 'paired' | PairExclusion>()
  let bothVersions = 0
  const rowRevoked = (row: Comparison) => {
    const gid =
      row.materialGroupId ??
      (row.kind === 'development' && row.source === 'user'
        ? 'development-inputs'
        : row.kind === 'validation'
          ? 'validation-cases'
          : undefined)
    if (gid && isMaterialGroupRevokedLive(run, gid, archive.records)) return true
    if (row.sourceRunId && row.sourceRunId !== run.id && archive.records) {
      const src = archive.records.get(row.sourceRunId)
      if (!src || !resolveComparisonSource(src, row, archive.records).usable) return true
    }
    return false
  }
  const add = (row: Comparison, comparison: number, disputes?: Set<string>, repeat?: number) => {
    const revoked = rowRevoked(row)
    const scenario = taskInput(row.check)
    const origin: Trial['source'] = repeat || row.source === 'history' || row.review?.status === 'overlap' ||
      (row.kind === 'validation' && publicInputs.has(scenario))
      ? 'regression'
      : row.reservedIndex ? 'heldOut'
      : row.kind === 'development' ? 'development'
      : 'exploration'
    const fileReuse = origin === 'heldOut' || origin === 'exploration' ? materials.previous(row.check.fileTask) : undefined
    if (!repeat && origin === 'heldOut' && !fileReuse) materials.tested(row.check.fileTask)
    const eligible = !revoked && !repeat && row.kind === 'validation' && !row.observeOnly && !seenInputs.has(scenario) &&
      needsDeliveryReview(run) &&
      (origin === 'heldOut'
        ? (!row.review || row.review.status === 'accept')
        : origin === 'exploration' && (row.source === 'agent' || row.source === 'user') && (!row.review || row.review.status === 'accept'))
    const pair: Trial[] = []
    const runs: ResolvedComparisonReceipt[] = []
    const both = run.skills && (repeat ? row.executionIds?.original : !row.candidateOnly)
    for (const side of (both ? ['candidate','original'] : [selected]) as Side[]) {
      const answer = row[side]
      const resolved = resolveTicket(row, side)
      const ticket = resolved?.ticket
      const id = [comparison, side, repeat ?? 0].join('/')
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
      const status = outcomes(row, side, verified, disputes)
      const prior = rows[comparison - 1]
      const original = repeat ? prior.repetitions![repeat - 1] : prior
      const raw = grade(original, side)
      const reviewTarget = digest([objective, id, original.check, original.grading?.version, original.source,
        ticket?.id, ticket?.receipt, ticket?.answerDigest])
      const source: Source = { row, comparison, side, repeat, receipt: ticket?.receipt, status, verified, reviewTarget, raw: raw?.status }
      if (verified && publicCase(row)) {
        const checks = serviceRechecks(run, ticket!, answer)
        if (checks.length) source.serviceRechecks = checks
      }
      const reusedReceipt = Boolean(
        ticket?.status === 'reused' ||
          ticket?.reusedFrom ||
          resolved?.crossRun ||
          resolved?.recovered ||
          (ticket && row.reusedExecutions?.[side]?.executionId === ticket.id),
      )
      if (verified) source.timeSource = reusedReceipt ? 'reused' : 'measured'
      sources.set(id, source)
      const tools = verified && includeTools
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
      const visible = verified ? submission(source, project, archive, saved, tools) : undefined
      const bytes = visible ? Buffer.from(JSON.stringify(visible)) : undefined
      if (bytes) records.set(id, bytes)
      const actions = visible?.actions
      if (visible && !repeat) {
        source.daily = !!activeDailyRequest && usesDailyRequest(row.check, activeDailyRequest)
        const initial = ticket?.status === 'reused' && ticket.reusedFrom?.runId === run.id &&
          ticket.retryOf === ticket.reusedFrom.id && ticket.receipt?.operationId === ticket.retryOf
          ? tickets.get(ticket.retryOf) : undefined
        const localRecovered = Boolean(
          resolved?.recovered &&
            !resolved.crossRun &&
            ticket &&
            ticket.scope === 'validation' &&
            ticket.side === side &&
            ticket.input === scenario &&
            ticket.revision === (run.conversation?.revision ?? 1),
        )
        const recovered = localRecovered || Boolean(
          initial && (initial.status === 'interrupted' || initial.status === 'failed') &&
          initial.scope === 'validation' && initial.side === side && initial.input === scenario &&
          initial.version === ticket?.version && initial.revision === ticket.revision
        )
        source.eligible = eligible && (source.timeSource === 'measured' || recovered) &&
          (status === 'pass' || status === 'fail' || (!disputes?.size && contentGap(row, side))) &&
          !row.reassessment?.pendingGrade &&
          !row.reassessment?.pendingRuling && row.reassessment?.outcome !== 'unresolved'
        const values: NonNullable<Source['facts']> = []
        function addFact(kind: RequirementEvidence['source'], value: unknown, attachment?: string) {
          if (typeof value === 'string' && value.length)
            values.push({ source: kind, attachment, value })
        }
        addFact('prompt', row.check.prompt)
        for (const [path, body] of Object.entries(visible.input.files?.inputs ?? {})) {
          if (typeof body === 'string') addFact('attachment', body, path)
          else {
            source.binaryInputs ??= new Set()
            source.binaryInputs.add(path)
          }
        }
        const service = actions?.observedService
        for (const call of service?.calls ?? []) if ('body' in call) addFact('service', call.body)
        for (const event of service?.browser?.actions ?? []) if ('page' in event) addFact('service', event.page.text)
        source.facts = values
      }
      if (actions?.observedService?.calls.length || actions?.observedService?.browser?.actions.length ||
          actions?.observedEnvironment?.some(c => c.calls.length || c.repository) ||
          (actions && 'audit' in actions && actions.audit.events.some(e => e.phase !== 'opening' && e.phase !== 'checking')))
        source.hasActions = true
      if (visible?.answer && actions && !repeat && !row.candidateOnly && status === 'unknown') {
        const { durationMs, ...content } = visible.answer
        const observedEnvironment = actions.observedEnvironment?.map(component => ({
          ...component, calls: component.calls.map(({ durationMs, ...call }) => call),
        }))
        const { observedTools: _diagnostics, ...business } = actions
        source.observationKey = digest([content, { ...business, observedEnvironment }])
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
      const gradingMismatch =
        a.crossRun || b.crossRun
          ? row.originalVerdict?.version !== row.candidateVerdict?.version ||
            (row.grading?.version !== undefined &&
              (row.originalVerdict?.version !== row.grading.version ||
                row.candidateVerdict?.version !== row.grading.version))
          : a.ticket.grading !== b.ticket.grading
      const status = sameDeployment(deploymentScope) ? 'sameDeployment' : row.observeOnly ? 'scope'
        : disputes?.size ? 'conflict'
        : a.ticket.environment !== b.ticket.environment || a.ticket.taskEnvironment !== b.ticket.taskEnvironment ? 'environment'
        : gradingMismatch ? 'grading'
        : comparablePair(row) ? 'paired' : 'unresolved'
      pairing.set(row, status)
      if (!repeat && status === 'paired') {
        for (const t of pair) t.pair = String(comparison)
      } else if (!repeat && status === 'unresolved' && sameComparisonScope(row) && !scoringConflict(row) &&
        pair.some(t => t.observations[0].outcome === 'unknown') &&
        runs.every((r, i) => pair[i].observations[0].outcome !== 'unknown' || contentGap(row, r.ticket.side))) {
        reviewablePairs.push(comparison)
      }
    }
    for (const trial of pair) entries.push({ type: 'trial', trial })
  }
  for (const [i, row] of rows.entries()) {
    const repeats = (row.repetitions ?? []).map(r => {
      if (r.kind !== row.kind || r.observeOnly !== row.observeOnly || !sameCheck(row, r)) throw new EnvironmentIntegrityError()
      return {
        ...r,
        ...(row.reassessment?.outcome === 'invalid' && { reassessment: row.reassessment }),
        ...(row.review && !['accept', 'overlap'].includes(row.review.status) && { review: row.review }),
      }
    })
    const disputes = conflicts([row, ...repeats])
    add(row, i + 1, disputes.get(row))
    repeats.forEach((r, j) => add(r, i + 1, disputes.get(r), j + 1))
  }
  const report = study(entries)({
    request: digest([run.id, run.goal, activeReference, activeDailyRequest, run.conversation?.revision,
      versions, run.modelRoute, activeProtocol,
      [...sources.values()].map(s => [s.eligible, s.daily, s.facts, s.binaryInputs && [...s.binaryInputs]])]),
    subject: selected, ...(run.skills && { against: 'original' }),
    questions: [{ check: 'recorded', methods: ['submission'] }],
  })
  const room = desk(report)
  const aliases = new Map<string, FieldLink>()
  const readIds = new Map<string, string>()
  const keys = new Map<string, string>()
  const list = room.view.trials.map((trial, i) => {
    const row = report.evidence[i]
    const src = sources.get(row.id)!
    const { comparison, side, repeat, row: compRow } = src
    const observation = trial.questions[0].observations[0]
    const cite = citation({ comparison, side, repeat })
    keys.set(cite, observation.cite!)
    const caseId = comparisonCaseId(compRow)
    const answer = compRow[side]
    const ticketId = compRow.executionIds?.[side]
    const ticket = resolveTicket(compRow, side)?.ticket
    // Never fabricate or expose an executionId for unexecuted/planned rows without an answer or ticket.
    const executionId = (answer || ticket) ? ticketId : undefined
    const sourceRunId = compRow.reusedExecutions?.[side]?.sourceRunId ?? compRow.sourceRunId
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
    readIds.set(cite, digest([src.reviewTarget, link.observation]))
    return {
      canVerify: !!src.eligible,
      cite, comparison, ...(caseId && { caseId }), side, repeat, scenario: trial.scenario, source: trial.source, inspectable: !!observation.inspectable,
      ...(row.fileReuse && { fileReuse: row.fileReuse }),
      timeSource: src.timeSource,
      status: row.state, ...JSON.parse(observation.detail),
    }
  })
  const tested = report.evidence.filter(t => t.subject === selected && !sources.get(t.id)?.repeat)
  const missing = tested.flatMap((t) => {
    const info = sources.get(t.id)!
    return info.row.reservedIndex !== undefined && !records.has(t.id) ? [info.row.reservedIndex] : []
  })
  const reservedTotal = rows.filter(r => r.reservedIndex !== undefined).length
  const reserved = tested.filter(t => {
    const info = sources.get(t.id)!
    return info.row.reservedIndex !== undefined && records.has(t.id)
  }).length
  const coverage: FieldReport['coverage'] = {
    cases: rows.length, inputs: new Set(tested.filter(t => records.has(t.id)).map(t => t.scenario)).size,
    reserved, reservedTotal, unseen: report.summary.unseen,
    repeats: report.summary.attempts - tested.length, pairs: report.pairs.length, missing,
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
  coverage.pairedCases = paired
  if (reviewablePairs.length) coverage.reviewablePairs = reviewablePairs
  if (bothVersions > paired.length) coverage.bothVersions = bothVersions
  const changes = report.pairs.map(pair => {
    const { row, comparison } = sources.get(pair.candidate)!
    return { comparison, checks: pairedChecks(row) }
  })
  const index = { list, paired, coverage, changes, deploymentScope }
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
  return { index, aliases, readIds, keys, report, room, inspect, sources, pairing,
    requirements, interpretation: run.interpretationRevisions?.at(-1)?.version, access: run.acceptance?.field?.access,
    // A file read authenticates access, not the meaning of the calculation.
    // Bind one delivered result to one submission and its exact input path.
    binaryCalculation(cite: string, path: string, index: number): string | undefined {
      const space = run.acceptance
      const field = space?.field
      const item = field?.calculations?.[index - 1]
      if (!space || !item || !field?.deliveredCalculations?.includes(index) ||
          item.entries.length !== 1 || item.entries[0].cite !== cite ||
          !item.fileReads?.some(r => r.cite === cite && r.inputs.includes(path)) ||
          !calculationEvidence(space, () => this).summary(index).proofIds?.length) return
      return item.stdout
    },
    // Rebuild the reviewer's delivered sections and authenticated binary
    // reads on recovery. A saved count alone cannot settle an unknown grade.
    currentViews(findings: FieldReport['findings']): FieldReport['observations'] {
      const space = run.acceptance
      if (space?.field) return reviewObservations(space.field, this, recordedTools(space, this).byAnswer, findings).observations
    },
  }
}

function fingerprintBytes(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}
