import { skillFileView } from './skill-files.ts'
import { probeExample } from './dependency-probe.ts'
import { digest } from './execution.ts'
import { publicDailyRequest } from './decision-material.ts'
import type { Records } from './records.ts'
import type { Comparison, Run, Skill } from '../contract.ts'
import { mandatoryDevelopment } from './material-groups.ts'
import { recipientMessages } from './conversation.ts'
import { deployedComponentDigest } from './components.ts'
import { withholdComponentText } from './component-license.ts'
import { selectedSource } from './plugins.ts'
import type { AuthorEvidence } from './planner-evidence.ts'
import { publicFiles, visibleFiles } from './file-task.ts'
import { modelJSON, privateContent } from './planner-data.ts'
import { comparisonCaseId } from './opinions.ts'
import { researchSecret } from './research-privacy.ts'
import { publicTrialAnswer } from './task-environment-context.ts'
import { matchesPublicTrial, publicResult, publicTrialExecutions, publicTrialSubmission, verifiedTrialCheck } from './trial-files.ts'
import {
  isMaterialGroupRevoked,
  isPublicRowAuthorized,
  matchesObservationAttempt,
  publicEvaluationTarget,
  publicExecutionEvidence,
  publicSubmissionIntact,
} from './public-execution-evidence.ts'
import type { Execution } from './project-contract.ts'
import { trialOutcomes } from './trial-outcomes.ts'
import { publicCase, publicSlots } from './public-cases.ts'
import { publicReference } from './public-requirements.ts'
import { checkObservations } from './check-observations.ts'
import { criterionReferences, fileChecks } from './evaluation/plan.ts'
import { trialScope } from './sample-operations.ts'
import { linkedFindings } from './citation-links.ts'
import { caseResearch, observationAssessmentsFor, publicResearch } from './public-research.ts'

export { publicCase }

export function boundExample(rows: Comparison[], origin: string, issued: number | undefined, run: Run, records?: Pick<Records, 'get'>) {
  if (origin === 'explicit') return issued === undefined ? {} : undefined
  if (!issued) return
  const slots = publicSlots(run, rows)
  const matches = slots.flatMap(({ row, example }) =>
    example === issued && publicCase(row) && isPublicRowAuthorized(run, row, records) && row.check.fileTask && probeExample(row, issued) === origin ? [example] : [])
  if (matches.length === 1) return { example: matches[0] }
}

export function publicProbes(run: Run, candidate: number, records?: Pick<Records, 'get'>) {
  const rows = (run.comparisons ?? []).filter(c => c.kind === 'development')
  return (run.steps ?? []).flatMap(({ scriptProbe: p, tool }) => {
    if (
      !p ||
      tool !== 'probe_script' || !p.component || !p.path || !p.dependencySha256 ||
      typeof p.truncated !== 'boolean' ||
      (p.candidate !== 0 && p.candidate !== candidate) ||
      p.revision !== (run.conversation?.revision ?? 1)
    )
      return []
    const bound = boundExample(rows, p.origin, p.example, run, records)
    if (!bound) return []
    const { inputDigest, componentSha256, component, path, dependencySha256, timing, exitCode, ok, truncated, outputFiles } = p
    return [
      { ...bound, candidate: p.candidate, probeRef: p.probeRef, inputDigest, componentSha256, component, path, dependencySha256, timing, exitCode, ok, truncated, outputFiles },
    ]
  })
}

export function publicProbeFiles(run: Run, candidate: number, ref: string, evidence?: AuthorEvidence, records?: Pick<Records, 'get'>, baseline?: Skill[]) {
  const probe = publicProbes(run, candidate, records).find((p) => p.probeRef === ref)
  if (!probe) return
  const skills = probe.candidate ? run.attempts?.[probe.candidate - 1]?.skills : baseline
  if (skills?.some(skill => skill.name === probe.component && withholdComponentText(skill, run))) return
  const record = evidence?.journal.probe(ref)
  if (
    !record?.probeFiles ||
    record.tool !== 'probe_script' ||
    !record.probeOrigin ||
    evidence?.check()(record) !== true
  )
    return
  const result = JSON.parse(record.body)
  if (result.componentSha256 !== probe.componentSha256 || digest(result.timing) !== digest(probe.timing)) return
  const call = result.invocation
  const source = run.steps?.find(step => step.scriptProbe?.probeRef === ref)?.scriptProbe
  if (!source || !call || probe.truncated !== (result.truncated === true) || source.origin !== record.probeOrigin || source.example !== call.example ||
      probe.component !== call.component || probe.path !== call.path ||
      probe.dependencySha256 !== call.dependencySha256 ||
      call.candidate !== probe.candidate || call.inputDigest !== probe.inputDigest ||
      call.dependencySha256 !== result.dependencies?.sha256) return
  const { inputs, outputs } = JSON.parse(record.probeFiles)
  return modelJSON({
    probe,
    inputs,
    requestedFiles: outputs,
    command: result.command,
    launcherExitCode: result.launcherExitCode,
    signal: result.signal,
    unavailable: result.unavailable,
    detailsWithheld: result.detailsWithheld,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
    artifacts: result.artifacts ?? {},
    binaryArtifacts: result.binaryArtifacts,
    complete: result.ok === true,
  })
}

function caseCriteria(row: Comparison, fallback?: Comparison) {
  const expected = row.check.expected ?? fallback?.check.expected
  const match = row.check.match ?? fallback?.check.match
  const scoring = row.check.scoring ?? fallback?.check.scoring
  const scope = trialScope(row)
  const implicit = scope.mode === 'observe' ? [] : fileChecks(row.check, scoring)
  return {
    scope,
    ...(implicit.length && { fileChecks: criterionReferences({ criteria: implicit }) }),
    provenance: row.check.provenance,
    conditions: row.check.conditions,
    doubts: row.check.doubts,
    ...(typeof expected === 'string' && expected.length > 0 && { expected }),
    ...(match !== undefined && { match, exact: match === 'exact' }),
    ...(scoring && { scoring, expectedRole: 'summary' }),
  }
}

export function verifiedVerdict(row: Comparison, ticket: Execution) {
  const v = ticket.side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  const b = v?.binding
  if (
    !v ||
    v.ungraded ||
    !ticket.grading ||
    ticket.grading !== row.grading?.version ||
    ticket.grading !== v.version ||
    b?.integrity !== 'verified' ||
    b.side !== ticket.side ||
    b.executionId !== ticket.id ||
    !ticket.answerDigest ||
    b.answerSha256 !== ticket.answerDigest
  )
    return
  return {
    status: v.status,
    reason: v.reason,
    version: v.version,
    ...(v.invalidCriterion && { invalidCriterion: v.invalidCriterion }),
  }
}

function reviewMaterials(run: Run, records?: Records) {
  const live = records?.get(run.id) ?? run
  return (run.developmentCases ?? []).filter(entry => !isMaterialGroupRevoked(run, entry.groupId, records, live))
}

// Consultations and independent review need the same user-defined scope.
// Never derive an obligation from which examples the planner chose to run.
export function reviewCommission(run: Run, records?: Records) {
  const root = !isMaterialGroupRevoked(run, 'development-inputs', records)
  const developmentMaterials = reviewMaterials(run, records).map(entry => ({
    id: entry.id, groupId: entry.groupId, mandatory: mandatoryDevelopment(run, entry),
    mode: entry.case.mode, side: entry.case.side, repeats: entry.case.repeats,
    prompt: entry.case.prompt, expected: entry.case.expected, exact: entry.case.exact,
  }))
  return {
    recommendationRequest: run.recommendationRequest,
    ...(run.repairTargetCaseId && (root && run.trialId === run.repairTargetCaseId ||
        developmentMaterials.some(item => item.id === run.repairTargetCaseId)) &&
      { repairTargetCaseId: run.repairTargetCaseId }),
    ...(root && (run.trial || run.fileTask) && {
      trial: run.trial, trialId: run.trialId, trialMandatory: mandatoryDevelopment(run),
      trialMode: run.trialMode, trialSide: run.trialSide, trialRepeats: run.trialRepeats,
      expected: run.expected, exact: run.exact,
    }),
    ...(developmentMaterials.length && { developmentMaterials }),
    ...(root && run.interpretation && { interpretation: run.interpretation }),
  }
}

export function publicReviewData(run: Run, candidate: number, execution?: string, baseline?: Skill[], apiKey?: string, records?: Records) {
  const root = records?.environmentRoot
  const attempt = candidate ? run.attempts?.[candidate - 1] : undefined
  const context = publicResearch(run, records)
  const { visible, findings } = context
  const citations = attempt?.citations?.filter(c => visible.has(c.evidenceId) &&
    !attempt.skills.some(skill => skill.name === c.component && withholdComponentText(skill, run)))
  function research(row: Pick<Comparison, 'check' | 'review'>) {
    const linked = caseResearch(context, row)
    return {
      ...linked,
      ...(linked.sourceEvidenceIds && { inspect: '用 check_evidence 按 evidenceId 核对原件，review_findings 查看判断历史。' }),
    }
  }
  const assessments = execution && run.observationAssessments && observationAssessmentsFor(run, execution, records)
  const rootRevoked = isMaterialGroupRevoked(run, 'development-inputs', records)
  const rows = publicSlots(run)
  const allowed = new Set(rows.filter(({ row }) => publicCase(row) && isPublicRowAuthorized(run, row, records))
    .map(({ example }) => example))
  const tickets = new Map(publicTrialExecutions(run).map((t) => [t.id, t]))
  function answer(row: Comparison | undefined, side: 'candidate' | 'original') {
    if (!row || !publicCase(row) || !row[side]) return
    const id = row.executionIds?.[side]
    const ticket = id ? tickets.get(id) : undefined
    if (id && !ticket && records && row.reusedExecutions?.[side]) {
      const reused = publicEvaluationTarget(run, records, id)
      if (!reused || reused.candidate !== (side === 'candidate' ? candidate : 0) ||
          reused.sourceRunId !== row.reusedExecutions[side].sourceRunId ||
          reused.ticket.answerDigest !== digest(row[side]) || !isPublicRowAuthorized(run, row, records)) return { unavailable: true }
      const submission = publicTrialAnswer(row, side)
      return submission && { ...submission, sourceRunId: reused.sourceRunId,
        ...publicExecutionEvidence(run, reused.ticket, row[side], root) }
    }
    if (
      !ticket ||
      !matchesPublicTrial(run, ticket, row, side === 'original' ? 0 : candidate) ||
      ticket.answerDigest !== digest(row[side]) ||
      !verifiedTrialCheck(run, ticket, row[side]!.output) ||
      !publicSubmissionIntact(run, ticket, row[side]!, root) || !isPublicRowAuthorized(run, row, records)
    )
      return { unavailable: true }
    const submission = publicTrialAnswer(row, side)
    const checks = checkObservations(row, ticket)
    const verdict = verifiedVerdict(row, ticket)
    return submission && {
      ...submission,
      ...(verdict && { verdict }),
      ...(checks && { checks }),
      ...publicExecutionEvidence(run, ticket, row[side], root),
    }
  }
  const facts = publicMeasurements(run, candidate, records).filter(fact => allowed.has(fact.example))
  const observations = (run.publicObservations ?? []).flatMap(row => {
    if (row.candidateNo !== candidate) return []
    const side = candidate ? 'candidate' : 'original'
    const id = row.executionIds?.[side]
    const ticket = id ? tickets.get(id) : undefined
    const saved = ticket ? publicTrialSubmission(run, ticket) : undefined
    if (!ticket || !isPublicRowAuthorized(run, row, records)) return []
    if (saved ? saved.submitted !== row[side] || !publicSubmissionIntact(run, ticket, saved.submitted, root) :
      !matchesObservationAttempt(run, row, ticket)) return []
    return [{ row, ticket, saved }]
  })
  const developmentMaterials = reviewMaterials(run, records)
    .map((entry) => ({
      id: entry.id,
      groupId: entry.groupId,
      mandatory: mandatoryDevelopment(run, entry),
      prompt: entry.case.prompt,
      ...(entry.case.expected !== undefined && { expected: entry.case.expected }),
      ...(entry.case.exact !== undefined && { exact: entry.case.exact }),
      ...(entry.case.scoring && { scoring: entry.case.scoring }),
      ...(entry.case.fileTask && {
        files: visibleFiles(publicFiles({
          prompt: entry.case.prompt,
          label: entry.id,
          expected: entry.case.expected ?? '',
          purpose: '',
          match: 'rubric',
          fileTask: entry.case.fileTask,
        })),
      }),
    }))
  if (execution !== undefined) {
    const diagnostic = observations.find(({ ticket }) => ticket.id === execution)
    if (diagnostic) {
      const { row, ticket, saved } = diagnostic
      return modelJSON({
        revision: run.conversation?.revision ?? 1,
        candidate, execution, diagnosticOnly: true, observeOnly: true, graded: false, status: ticket.status, scope: trialScope(row),
        prompt: row.check.prompt, files: visibleFiles(publicFiles(row.check)),
        provenance: row.check.provenance, conditions: row.check.conditions, doubts: row.check.doubts,
        ...research({ check: row.check }),
        ...(saved ? { answer: publicTrialAnswer(row, ticket.side), repeatOf: row.repeatOf, assessments } : { submission: 'not_submitted' }),
        ...publicExecutionEvidence(run, ticket, saved?.submitted, root),
      })
    }
    const matches = facts.filter((f) => f.execution === execution && f.candidate === candidate)
    if (matches.length !== 1) throw new Error('无法确认这次公开试用。')
    const fact = matches[0]
    const slot = rows.find(s => s.example === fact.example)
    if (!slot) throw new Error('无法确认这次公开试用。')
    const { row } = slot
    const first = attempt ? publicResult(attempt, row) : row
    const submitted = fact.repeat
      ? [first, ...(candidate ? [] : (run.attempts ?? []).map(a => publicResult(a, row)))]
          .map(parent => parent?.repetitions?.[fact.repeat! - 1])
          .find(rep => rep?.executionIds?.[candidate ? 'candidate' : 'original'] === execution)
      : first
    const side = candidate ? 'candidate' : 'original'
    const submission = answer(submitted, side)
    if (!submission || 'unavailable' in submission || submitted?.executionIds?.[side] !== execution)
      throw new Error('公开答卷不可用。')
    return modelJSON({
      revision: run.conversation?.revision ?? 1,
      ...(run.goal !== undefined && { goal: run.goal }),
      measurement: fact, assessments,
      prompt: row.check.prompt,
      ...caseCriteria(row, submitted),
      ...research(submitted),
      files: visibleFiles(publicFiles(row.check)),
      answer: submission,
    })
  }
  const fingerprint = baseline && digest(baseline.map(deployedComponentDigest))
  function componentView(skill: Skill, starting = false) {
    if (withholdComponentText(skill, run)) return {
      name: skill.name, kind: skill.kind, provenance: selectedSource(skill), internalOnly: true,
      notice: '该组件仅限内部试验。只有用户选择内部试验时才能阅读原文。',
    }
    const view = skillFileView(skill)
    if (!starting) return view
    const { name, markdown, kind, entry, files, runtime, requires, dependencies } = view
    return {
      name, markdown, kind, entry, files, runtime, requires, dependencies,
      ...('binaryFiles' in view && { binaryFiles: view.binaryFiles }),
    }
  }
  const matches = [...tickets.values()].every(t =>
    t.side !== 'original' || (t.status !== 'completed' && t.status !== 'reused') || t.components === fingerprint)
  const starting = !run.baselineId ? [] : matches && baseline?.length
    ? baseline.map(skill => componentView(skill, true))
    : undefined
  return modelJSON({
    candidate,
    revision: run.conversation?.revision ?? 1,
    ...(run.goal !== undefined && { goal: run.goal }),
    userSupplements: recipientMessages(run, records, { apiKey }).delivered,
    ...(!rootRevoked && run.interpretation && { interpretation: run.interpretation }),
    ...(!rootRevoked && publicDailyRequest(run, apiKey)),
    ...(!rootRevoked && publicReference(run, apiKey)),
    components: candidate ? attempt?.skills.map(skill => componentView(skill)) : starting,
    ...(citations?.length && {
      citations,
      researchFindings: linkedFindings(findings, citations.map(c => c.evidenceId), citations.map(c => c.claim)),
    }),
    ...(candidate && run.baselineId && { baselineComponents: starting }),
    ...(starting === undefined && { baselineUnavailable: true }),
    cases: rows.map(({ row, example }) => {
      if (!allowed.has(example)) return { unavailable: true }
      const measured = attempt && publicResult(attempt, row)
      return {
        example, caseId: comparisonCaseId(row),
        source: row.source,
        ...(row.reviewExchangeId && { reviewExchangeId: row.reviewExchangeId }),
        prompt: row.check.prompt,
        ...caseCriteria(row, measured),
        ...research(measured ?? row),
        files: visibleFiles(publicFiles(row.check)),
        original: answer(row, 'original'),
        candidate: candidate ? (measured && answer(measured, 'candidate')) ?? { unavailable: true } : undefined,
      }
    }),
    ...(developmentMaterials.length && { developmentMaterials }),
    measurements: facts,
    ...(observations.length && { publicObservations: observations.map(({ ticket }) => ({
      execution: ticket.id, candidate, diagnosticOnly: true, graded: false, status: ticket.status,
    })) }),
    scriptProbes: publicProbes(run, candidate, records),
  })
}

export function publicMeasurements(
  run: Run,
  candidate: number,
  records?: Partial<Pick<Records, 'get'>>,
) {
  const examples = new Set(
    publicSlots(run).flatMap(({ row, example }) =>
      publicCase(row) && isPublicRowAuthorized(run, row, records) ? [example] : [],
    ),
  )
  return trialOutcomes(run, { includeRepeats: true, records }).filter(
    (r) => (r.candidate === 0 || r.candidate === candidate) && examples.has(r.example),
  )
}

export function linkPublicEvidence(run: Run, output: string, records?: Pick<Records, 'get'>) {
  const result = JSON.parse(output)
  if (!result?.detailsWithheld || !Array.isArray(result.outcomes)) return output
  const evidence = []
  for (const { candidate, execution } of result.outcomes) {
    if (!Number.isSafeInteger(candidate) || candidate < 0 || typeof execution !== 'string') continue
    if (!publicMeasurements(run, candidate, records).some((f) => f.candidate === candidate && f.execution === execution))
      continue
    evidence.push({ tool: 'read_public_evidence', args: { candidate, execution } })
  }
  return evidence.length ? modelJSON({ ...result, evidence }) : output
}

export function restrictedMaterial(body: string, apiKey: string) {
  const value = JSON.parse(body)
  return privateContent(value, apiKey) || researchSecret(value)
}
