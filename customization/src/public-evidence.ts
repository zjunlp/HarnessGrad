import { probeExample } from './dependency-probe.ts'
import { digest } from './execution.ts'
import { hash } from 'node:crypto'
import { publicDailyRequest } from './decision-material.ts'
import type { Records } from './records.ts'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import type { SharedUserArtifactInfo, SharedUserMaterialRecord } from './material-groups.ts'
import { isSharedMaterialRevoked } from './controls.ts'
import { componentDigest } from './components.ts'
import type { AuthorEvidence } from './planner-evidence.ts'
import { publicFiles, visibleFiles } from './file-task.ts'
import { modelJSON, privateContent, securitySecret } from './planner-data.ts'
import { researchSecret } from './research-privacy.ts'
import { publicTrialAnswer } from './task-environment-context.ts'
import { matchesPublicTrial, publicResult, publicTrialExecutions, publicTrialSubmission, verifiedTrialCheck } from './trial-files.ts'
import {
  isMaterialGroupRevoked,
  isPublicRowAuthorized,
  matchesObservationAttempt,
  publicExecutionEvidence,
  publicSubmissionIntact,
} from './public-execution-evidence.ts'
import type { Execution } from './project-contract.ts'
import { trialOutcomes } from './trial-outcomes.ts'
import { publicCase, publicSlots } from './public-cases.ts'
import { publicReference } from './public-requirements.ts'
import { checkObservations } from './check-observations.ts'

export { publicCase }

export function selectionRound(run: Run) {
  return run.rounds?.length ?? 0
}

export function boundExample(rows: Comparison[], origin: string, issued: number | undefined, run: Run) {
  if (origin === 'explicit') return issued === undefined ? {} : undefined
  if (!issued) return
  const slots = publicSlots(run, rows)
  const matches = slots.flatMap(({ row, example }) =>
    example === issued && publicCase(row) && isPublicRowAuthorized(run, row) && row.check.fileTask && probeExample(row, issued) === origin ? [example] : [])
  if (matches.length === 1) return { example: matches[0] }
}

export function publicProbes(run: Run, candidate: number, round = run.rounds?.length ?? 0) {
  const rows = (run.comparisons ?? []).filter(c => c.kind === 'development')
  return (run.steps ?? []).flatMap(({ scriptProbe: p, tool }) => {
    if (
      !p ||
      tool !== 'probe_candidate_script' || !p.component || !p.path || !p.dependencySha256 ||
      typeof p.truncated !== 'boolean' ||
      (p.candidate !== 0 && p.candidate !== candidate) ||
      p.revision !== (run.conversation?.revision ?? 1) ||
      p.round !== round
    )
      return []
    const bound = boundExample(rows, p.origin, p.example, run)
    if (!bound) return []
    const { inputDigest, componentSha256, component, path, dependencySha256, timing, exitCode, ok, truncated, outputFiles } = p
    return [
      { ...bound, candidate: p.candidate, probeRef: p.probeRef, inputDigest, componentSha256, component, path, dependencySha256, timing, exitCode, ok, truncated, outputFiles },
    ]
  })
}

export function publicProbeFiles(run: Run, candidate: number, ref: string, evidence?: AuthorEvidence) {
  const probe = publicProbes(run, candidate, evidence?.round).find((p) => p.probeRef === ref)
  if (!probe) return
  const record = evidence?.journal.probe(ref)
  if (
    !record?.probeFiles ||
    record.tool !== 'probe_candidate_script' ||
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
  const revisions = row.revisions?.length ? row.revisions : fallback?.revisions
  return {
    provenance: row.check.provenance,
    conditions: row.check.conditions,
    doubts: row.check.doubts,
    ...(typeof expected === 'string' && expected.length > 0 && { expected }),
    ...(match !== undefined && { match, exact: match === 'exact' }),
    ...(scoring && { scoring }),
    ...(revisions?.length && {
      revisions: revisions.map(({ at, reason, version, status }) => ({
        at,
        reason,
        ...(version !== undefined && { version }),
        ...(status !== undefined && { status }),
      })),
    }),
  }
}

function verifiedVerdict(row: Comparison, ticket: Execution) {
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

export function publicReviewData(run: Run, candidate: number, execution?: string, baseline?: Skill[], round?: number, apiKey?: string, records?: Records) {
  const root = records?.environmentRoot
  const attempt = candidate ? run.attempts?.[candidate - 1] : undefined
  const rootRevoked = isMaterialGroupRevoked(run, 'development-inputs', records)
  const rows = publicSlots(run)
  const allowed = new Set(rows.filter(({ row }) => publicCase(row) && isPublicRowAuthorized(run, row, records))
    .map(({ example }) => example))
  const tickets = new Map(publicTrialExecutions(run).map((t) => [t.id, t]))
  function answer(row: Comparison | undefined, side: 'candidate' | 'original') {
    if (!row || !publicCase(row) || !row[side]) return
    const id = row.executionIds?.[side]
    const ticket = id ? tickets.get(id) : undefined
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
  const liveRun = records?.get(run.id)
  const revokedGroups = new Set(
    [...(run.materialGroups ?? []), ...(liveRun?.materialGroups ?? [])]
      .filter((g) => g.revokedAt !== undefined)
      .map((g) => g.id),
  )
  const isEntryRevoked = (entry: { sourceRunId?: string; groupId?: string; sourceGroupId?: string }) =>
    isSharedMaterialRevoked(run, entry, records) ||
    (liveRun !== undefined && liveRun !== run && isSharedMaterialRevoked(liveRun, entry, records))
  const developmentMaterials = (run.developmentCases ?? [])
    .filter(
      (entry) =>
        !revokedGroups.has(entry.groupId) &&
        !isEntryRevoked(
          entry.sharedFromUserVerification
            ? { groupId: entry.groupId, ...entry.sharedFromUserVerification }
            : { groupId: entry.groupId },
        ),
    )
    .map((entry) => ({
      id: entry.id,
      groupId: entry.groupId,
      prompt: entry.case.prompt,
      ...(entry.case.expected !== undefined && { expected: entry.case.expected }),
      ...(entry.case.exact !== undefined && { exact: entry.case.exact }),
      ...(entry.case.scoring && { scoring: entry.case.scoring }),
      ...(entry.sharedFromUserVerification && { sharedFromUserVerification: entry.sharedFromUserVerification }),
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
  const sharedUserMaterials = compactSharedMaterials(run, records)
  if (execution !== undefined) {
    const diagnostic = observations.find(({ ticket }) => ticket.id === execution)
    if (diagnostic) {
      const { row, ticket, saved } = diagnostic
      return modelJSON({
        revision: run.conversation?.revision ?? 1,
        candidate, execution, diagnosticOnly: true, observeOnly: true, graded: false, status: ticket.status,
        prompt: row.check.prompt, files: visibleFiles(publicFiles(row.check)),
        provenance: row.check.provenance, conditions: row.check.conditions, doubts: row.check.doubts,
        ...(saved ? { answer: publicTrialAnswer(row, ticket.side) } : { submission: 'not_submitted' }),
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
      measurement: fact,
      prompt: row.check.prompt,
      ...caseCriteria(row, submitted),
      files: visibleFiles(publicFiles(row.check)),
      answer: submission,
    })
  }
  const fingerprint = baseline && digest(baseline.map(componentDigest))
  const matches = [...tickets.values()].every(t =>
    t.side !== 'original' || (t.status !== 'completed' && t.status !== 'reused') || t.components === fingerprint)
  const starting = !run.baselineId ? [] : matches && baseline?.length
    ? baseline.map(({ name, markdown, kind, entry, files, runtime, requires, dependencies }) =>
        ({ name, markdown, kind, entry, files, runtime, requires, dependencies }))
    : undefined
  return modelJSON({
    candidate,
    revision: run.conversation?.revision ?? 1,
    ...(run.goal !== undefined && { goal: run.goal }),
    ...(!rootRevoked && publicDailyRequest(run, apiKey)),
    ...(!rootRevoked && publicReference(run, apiKey)),
    components: candidate ? attempt?.skills : starting,
    ...(candidate && run.baselineId && { baselineComponents: starting }),
    ...(starting === undefined && { baselineUnavailable: true }),
    cases: rows.map(({ row, example }) => {
      if (!allowed.has(example)) return { unavailable: true }
      const measured = attempt && publicResult(attempt, row)
      return {
        example,
        source: row.source,
        ...(row.reviewExchangeId && { reviewExchangeId: row.reviewExchangeId }),
        prompt: row.check.prompt,
        ...caseCriteria(row, measured),
        files: visibleFiles(publicFiles(row.check)),
        original: answer(row, 'original'),
        candidate: measured && answer(measured, 'candidate'),
      }
    }),
    ...(developmentMaterials.length && { developmentMaterials }),
    ...(sharedUserMaterials.length && { sharedUserMaterials }),
    measurements: facts,
    ...(observations.length && { publicObservations: observations.map(({ ticket }) => ({
      execution: ticket.id, candidate, diagnosticOnly: true, graded: false, status: ticket.status,
    })) }),
    scriptProbes: publicProbes(run, candidate, round),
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
  return trialOutcomes(run, { includeRepeats: true }).filter(
    (r) => (r.candidate === 0 || r.candidate === candidate) && examples.has(r.example),
  )
}

export function linkPublicEvidence(run: Run, output: string) {
  const result = JSON.parse(output)
  if (!result?.detailsWithheld || !Array.isArray(result.outcomes)) return output
  const evidence = []
  for (const { candidate, execution } of result.outcomes) {
    if (!Number.isSafeInteger(candidate) || candidate < 0 || typeof execution !== 'string') continue
    if (!publicMeasurements(run, candidate).some((f) => f.candidate === candidate && f.execution === execution))
      continue
    evidence.push({ tool: 'read_public_evidence', args: { candidate, execution } })
  }
  return evidence.length ? modelJSON({ ...result, evidence }) : output
}

export interface SharedOriginalReadArgs {
  shareId: string
  part?: 'summary' | 'output' | 'baseline_output' | 'artifact' | 'baseline_artifact' | 'case' | 'verdict'
  path?: string
  offset?: number
  length?: number
  digest?: string
}

const sharedOriginalParts = new Set([
  'summary',
  'output',
  'baseline_output',
  'artifact',
  'baseline_artifact',
  'case',
  'verdict',
])

function safeSliceEnd(text: string, offset: number, length: number): number {
  let end = Math.min(offset + length, text.length)
  if (end < text.length && end > offset && /[\ud800-\udbff]/.test(text[end - 1])) {
    if (end - 1 > offset) end--
    else if (end + 1 <= text.length && /[\udc00-\udfff]/.test(text[end])) end++
  }
  return end
}

function boundedExcerpt(text: string, maxChars = 1000) {
  if (text.length <= maxChars) return { text, truncated: false, length: text.length }
  const end = safeSliceEnd(text, 0, maxChars)
  return { text: text.slice(0, end), truncated: true, length: text.length }
}

function sliceOriginalText(fullText: string, offset: number, length: number, sha256Override?: string) {
  const end = safeSliceEnd(fullText, offset, length)
  const total = fullText.length
  return {
    offset,
    end,
    total,
    next: end < total ? end : null,
    truncated: end < total,
    text: fullText.slice(offset, end),
    sha256: sha256Override ?? hash('sha256', fullText),
  }
}

function buildArtifactInventory(
  answer?: Answer,
  fallbackArtifacts?: Record<string, string>,
): SharedUserArtifactInfo[] {
  if (answer?.artifacts) {
    return Object.entries(answer.artifacts).map(([path, content]) => {
      const encoding = answer.artifactEncodings?.[path]
      const bytes =
        encoding === 'base64' ? Buffer.byteLength(content, 'base64') : Buffer.byteLength(content, 'utf8')
      const sha256 =
        encoding === 'base64'
          ? hash('sha256', Buffer.from(content, 'base64'))
          : hash('sha256', content)
      return { path, bytes, ...(encoding && { encoding }), sha256 }
    })
  }
  if (fallbackArtifacts) {
    return Object.entries(fallbackArtifacts).map(([path, content]) => ({
      path,
      bytes: Buffer.byteLength(content, 'utf8'),
      sha256: hash('sha256', content),
    }))
  }
  return []
}

export function compactSharedMaterials(run: Run, records?: Pick<Records, 'get'>) {
  const liveRun = records?.get(run.id)
  const isRevoked = (entry: SharedUserMaterialRecord) =>
    isSharedMaterialRevoked(run, entry, records) ||
    (liveRun !== undefined && liveRun !== run && isSharedMaterialRevoked(liveRun, entry, records))
  return (run.sharedUserMaterials ?? [])
    .filter((entry) => !isRevoked(entry))
    .map((entry) => {
      const promptExcerpt = boundedExcerpt(entry.case.prompt, 1000)
      const expectedExcerpt =
        entry.case.expected !== undefined ? boundedExcerpt(entry.case.expected, 1000) : undefined
      const res = entry.sharedResult
      const reasonExcerpt = res?.reason !== undefined ? boundedExcerpt(res.reason, 1000) : undefined
      const outputExcerpt =
        res?.answerOutput !== undefined ? boundedExcerpt(res.answerOutput, 1000) : undefined
      const answerOutputLength =
        res?.answerOutputLength !== undefined
          ? Math.max(res.answerOutputLength, res.answerOutput?.length ?? 0)
          : outputExcerpt?.length
      const answerOutputTruncated = Boolean(res?.answerOutputTruncated || outputExcerpt?.truncated)
      const artifactInventory =
        res?.artifactInventory ??
        (res?.answerArtifacts && Object.keys(res.answerArtifacts).length
          ? buildArtifactInventory(undefined, res.answerArtifacts)
          : undefined)
      return {
        shareId: entry.id,
        id: entry.id,
        sourceRunId: entry.sourceRunId,
        groupId: entry.groupId,
        caseId: entry.caseId,
        sharedAt: entry.sharedAt,
        includeResult: entry.includeResult,
        ...(entry.note && { note: entry.note }),
        prompt: promptExcerpt.text,
        ...(promptExcerpt.truncated && {
          promptLength: promptExcerpt.length,
          promptTruncated: true as const,
        }),
        ...(expectedExcerpt !== undefined && {
          expected: expectedExcerpt.text,
          ...(expectedExcerpt.truncated && {
            expectedLength: expectedExcerpt.length,
            expectedTruncated: true as const,
          }),
        }),
        ...(entry.case.exact !== undefined && { exact: entry.case.exact }),
        hasScoring: Boolean(entry.case.scoring),
        ...(entry.case.scoring && {
          scoring: {
            criteria: entry.case.scoring.criteria.map((c) => ({
              id: c.id,
              kind: c.kind,
              requirement: c.requirement,
              ...(c.expected !== undefined && { expected: c.expected }),
              ...(c.path !== undefined && { path: c.path }),
              ...(c.key !== undefined && { key: c.key }),
              ...(c.metric && { metric: c.metric }),
            })),
          },
        }),
        hasFileTask: Boolean(entry.case.fileTask),
        ...(res && {
          sharedResult: {
            status: res.status,
            reason: reasonExcerpt!.text,
            ...(reasonExcerpt!.truncated && {
              reasonLength: reasonExcerpt!.length,
              reasonTruncated: true as const,
            }),
            targetKind: res.targetKind,
            ...(res.targetCandidate !== undefined && { targetCandidate: res.targetCandidate }),
            ...(res.archiveSha256 && { archiveSha256: res.archiveSha256 }),
            ...(res.executionId && { executionId: res.executionId }),
            ...(res.baselineExecutionId && { baselineExecutionId: res.baselineExecutionId }),
            checkedAt: res.checkedAt,
            method: res.method,
            ...(outputExcerpt !== undefined && { answerOutput: outputExcerpt.text }),
            ...(answerOutputLength !== undefined && {
              answerOutputLength,
              answerOutputTruncated,
            }),
            ...(res.baselineOutputLength !== undefined && {
              baselineOutputLength: res.baselineOutputLength,
            }),
            ...(artifactInventory !== undefined && { artifactInventory }),
            ...(res.baselineArtifactInventory !== undefined && {
              baselineArtifactInventory: res.baselineArtifactInventory,
            }),
            ...(res.hasBaselineAnswer !== undefined && { hasBaselineAnswer: res.hasBaselineAnswer }),
            originalAvailable: true as const,
          },
        }),
        readOriginal:
          '调用 read_shared_material（或在 read_public_evidence / read_review_material 中传 shareId）按 shareId="' +
          entry.id +
          '" 与 part（summary/case/output/baseline_output/artifact/baseline_artifact/verdict）、path、offset、length、可选 digest（校验 sha256）分页读取未截断原件、长答案尾部与产物。',
      }
    })
}

export function readSharedOriginal(
  run: Run,
  records: Records | undefined,
  args: SharedOriginalReadArgs,
  apiKey?: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; statusCode: 400 | 404 | 409; error: string } {
  const shareId = typeof args?.shareId === 'string' ? args.shareId.trim() : ''
  if (!shareId) {
    return { ok: false, statusCode: 400, error: '请提供有效的共享条目编号（shareId）。' }
  }
  const part = args.part ?? 'summary'
  if (typeof part !== 'string' || !sharedOriginalParts.has(part)) {
    return {
      ok: false,
      statusCode: 400,
      error: '不支持的读取部分（part），可选 summary、case、output、baseline_output、artifact、baseline_artifact、verdict。',
    }
  }
  if (
    args.offset !== undefined &&
    (typeof args.offset !== 'number' || !Number.isSafeInteger(args.offset) || args.offset < 0)
  ) {
    return { ok: false, statusCode: 400, error: 'offset 必须为非负整数。' }
  }
  if (
    args.length !== undefined &&
    (typeof args.length !== 'number' || !Number.isSafeInteger(args.length) || args.length < 1)
  ) {
    return { ok: false, statusCode: 400, error: 'length 必须为正整数。' }
  }
  if (args.digest !== undefined && (typeof args.digest !== 'string' || !args.digest.trim())) {
    return { ok: false, statusCode: 400, error: 'digest 必须为非空字符串（请传上页返回的 sha256）。' }
  }
  const expectedDigest = args.digest?.trim()
  const offset = args.offset ?? 0
  const length = Math.min(12_000, Math.max(1, args.length ?? 6_000))

  const liveRun = records?.get(run.id)
  const entry =
    (liveRun?.sharedUserMaterials ?? []).find((s) => s.id === shareId) ??
    (run.sharedUserMaterials ?? []).find((s) => s.id === shareId)
  if (!entry) {
    return {
      ok: false,
      statusCode: 404,
      error: '未找到本运行中已获准共享的该条目。未分享的私检材料不可查阅。',
    }
  }
  if (
    isSharedMaterialRevoked(run, entry, records) ||
    (liveRun !== undefined && liveRun !== run && isSharedMaterialRevoked(liveRun, entry, records))
  ) {
    return {
      ok: false,
      statusCode: 409,
      error: '该共享条目的材料授权已被撤回或无法核实，已停止读取原件。',
    }
  }

  const stored = records?.sharedOriginal?.(entry.id)
  if (
    stored &&
    (stored.shareId !== entry.id ||
      stored.sourceRunId !== entry.sourceRunId ||
      stored.groupId !== entry.groupId ||
      stored.caseId !== entry.caseId)
  ) {
    return {
      ok: false,
      statusCode: 409,
      error: '共享原件来源绑定校验失败，已阻止读取。',
    }
  }

  const storedResult = entry.includeResult ? stored?.result : undefined
  const entryResult = entry.includeResult ? entry.sharedResult : undefined
  const targetKind = storedResult?.targetKind ?? entryResult?.targetKind
  const targetCandidate = storedResult?.targetCandidate ?? entryResult?.targetCandidate
  const archiveSha256 = storedResult?.archiveSha256 ?? entryResult?.archiveSha256
  const executionId = storedResult?.executionId ?? entryResult?.executionId
  const baselineExecutionId = storedResult?.baselineExecutionId ?? entryResult?.baselineExecutionId
  const checkedAt = storedResult?.checkedAt ?? entryResult?.checkedAt
  const method = storedResult?.method ?? entryResult?.method

  const provenance: Record<string, unknown> = {
    shareId: entry.id,
    sourceRunId: entry.sourceRunId,
    groupId: entry.groupId,
    caseId: entry.caseId,
    sharedAt: entry.sharedAt,
    sharedBy: entry.sharedBy,
    includeResult: entry.includeResult,
    ...(entry.note && { note: entry.note }),
    ...(targetKind !== undefined && { targetKind }),
    ...(targetCandidate !== undefined && { targetCandidate }),
    ...(archiveSha256 && { archiveSha256 }),
    ...(executionId && { executionId }),
    ...(baselineExecutionId && { baselineExecutionId }),
    ...(checkedAt !== undefined && { checkedAt }),
    ...(method !== undefined && { method }),
  }

  const sharedCase = stored?.case ?? entry.case
  const primaryAnswer = storedResult?.candidate ?? storedResult?.original
  const baselineAnswer = storedResult?.original

  let data: Record<string, unknown>
  if (part === 'summary') {
    const primaryOutputText = primaryAnswer?.output ?? entryResult?.answerOutput
    const outputTotal =
      primaryOutputText !== undefined ? primaryOutputText.length : entryResult?.answerOutputLength
    const baselineOutputText = baselineAnswer?.output
    const baselineOutputTotal =
      baselineOutputText !== undefined
        ? baselineOutputText.length
        : entryResult?.baselineOutputLength
    const artifactInventory = primaryAnswer
      ? buildArtifactInventory(primaryAnswer)
      : entryResult?.artifactInventory ?? buildArtifactInventory(undefined, entryResult?.answerArtifacts)
    const baselineArtifactInventory = baselineAnswer
      ? buildArtifactInventory(baselineAnswer)
      : entryResult?.baselineArtifactInventory ?? []
    const parts: string[] = ['summary', 'case']
    if (entry.includeResult && (storedResult || entryResult)) {
      parts.push('verdict')
      if (primaryOutputText !== undefined) parts.push('output')
      if (baselineOutputText !== undefined) parts.push('baseline_output')
      if (artifactInventory.length) parts.push('artifact')
      if (baselineArtifactInventory.length) parts.push('baseline_artifact')
    }
    const promptExcerpt = boundedExcerpt(sharedCase.prompt, 1000)
    const expectedExcerpt =
      sharedCase.expected !== undefined ? boundedExcerpt(sharedCase.expected, 1000) : undefined
    data = {
      part: 'summary',
      provenance,
      originalStored: Boolean(stored),
      case: {
        prompt: promptExcerpt.text,
        promptLength: promptExcerpt.length,
        ...(promptExcerpt.truncated && { promptTruncated: true }),
        ...(expectedExcerpt !== undefined && {
          expected: expectedExcerpt.text,
          expectedLength: expectedExcerpt.length,
          ...(expectedExcerpt.truncated && { expectedTruncated: true }),
        }),
        ...(sharedCase.exact !== undefined && { exact: sharedCase.exact }),
        hasScoring: Boolean(sharedCase.scoring),
        ...(sharedCase.scoring && { scoringCriteriaCount: sharedCase.scoring.criteria.length }),
        hasFileTask: Boolean(sharedCase.fileTask),
        ...(sharedCase.fileTask && {
          inputPaths: Object.keys(sharedCase.fileTask.inputs ?? {}),
          deliverables: sharedCase.fileTask.deliverables ?? Object.keys(sharedCase.fileTask.outputs ?? {}),
        }),
      },
      ...(entry.includeResult &&
        (storedResult || entryResult) && {
          verdict: {
            status: storedResult?.status ?? entryResult?.status,
            reason: storedResult?.reason ?? entryResult?.reason,
            method: storedResult?.method ?? entryResult?.method,
            candidateFindingsCount: storedResult?.candidateVerdict?.findings?.length ?? 0,
            originalFindingsCount: storedResult?.originalVerdict?.findings?.length ?? 0,
            hasCandidateVerdict: Boolean(storedResult?.candidateVerdict),
            hasOriginalVerdict: Boolean(storedResult?.originalVerdict),
          },
        }),
      ...(outputTotal !== undefined && { outputTotal }),
      ...(baselineOutputTotal !== undefined && { baselineOutputTotal }),
      artifactInventory,
      ...(baselineArtifactInventory.length > 0 && { baselineArtifactInventory }),
      parts,
    }
  } else if (part === 'case') {
    const casePayload = {
      prompt: sharedCase.prompt,
      ...(sharedCase.expected !== undefined && { expected: sharedCase.expected }),
      ...(sharedCase.exact !== undefined && { exact: sharedCase.exact }),
      ...(sharedCase.scoring && {
        scoring: {
          criteria: sharedCase.scoring.criteria.map((c) => ({
            id: c.id,
            kind: c.kind,
            requirement: c.requirement,
            ...(c.expected !== undefined && { expected: c.expected }),
            ...(c.path !== undefined && { path: c.path }),
            ...(c.requiredFiles && { requiredFiles: c.requiredFiles }),
            ...(c.contextFiles && { contextFiles: c.contextFiles }),
            ...(c.key !== undefined && { key: c.key }),
            ...(c.absoluteTolerance !== undefined && { absoluteTolerance: c.absoluteTolerance }),
            ...(c.relativeTolerance !== undefined && { relativeTolerance: c.relativeTolerance }),
            ...(c.metric && { metric: c.metric }),
          })),
        },
      }),
      ...(sharedCase.fileTask && {
        fileTask: {
          inputs: sharedCase.fileTask.inputs,
          outputs: sharedCase.fileTask.outputs,
          ...(sharedCase.fileTask.deliverables && { deliverables: sharedCase.fileTask.deliverables }),
          ...(sharedCase.fileTask.reply && { reply: sharedCase.fileTask.reply }),
          ...(sharedCase.fileTask.encodings && { encodings: sharedCase.fileTask.encodings }),
          ...(sharedCase.fileTask.evaluators && { evaluators: sharedCase.fileTask.evaluators }),
          ...(sharedCase.fileTask.environment && { environment: sharedCase.fileTask.environment }),
        },
      }),
    }
    const serialized = modelJSON(casePayload)
    if (offset > serialized.length) {
      return { ok: false, statusCode: 400, error: 'offset 超出内容总长度，请使用上页返回的 next 或从 0 开始读取。' }
    }
    data = {
      part: 'case',
      provenance,
      ...sliceOriginalText(serialized, offset, length),
    }
  } else if (part === 'output') {
    if (!entry.includeResult) {
      return {
        ok: false,
        statusCode: 404,
        error: '该共享条目仅分享了任务用例，未授权分享核验结果与作答输出。',
      }
    }
    const fullOutput = primaryAnswer?.output ?? entryResult?.answerOutput
    if (fullOutput === undefined) {
      return { ok: false, statusCode: 404, error: '该共享条目没有可查阅的作答输出原件。' }
    }
    if (offset > fullOutput.length) {
      return { ok: false, statusCode: 400, error: 'offset 超出内容总长度，请使用上页返回的 next 或从 0 开始读取。' }
    }
    data = {
      part: 'output',
      provenance,
      ...(primaryAnswer && { durationMs: primaryAnswer.durationMs }),
      ...sliceOriginalText(fullOutput, offset, length),
    }
  } else if (part === 'baseline_output') {
    if (!entry.includeResult) {
      return {
        ok: false,
        statusCode: 404,
        error: '该共享条目仅分享了任务用例，未授权分享核验结果与作答输出。',
      }
    }
    const fullBaseline = baselineAnswer?.output
    if (fullBaseline === undefined) {
      return { ok: false, statusCode: 404, error: '该共享条目没有可查阅的起始版对照输出原件。' }
    }
    if (offset > fullBaseline.length) {
      return { ok: false, statusCode: 400, error: 'offset 超出内容总长度，请使用上页返回的 next 或从 0 开始读取。' }
    }
    data = {
      part: 'baseline_output',
      provenance,
      ...(baselineAnswer && { durationMs: baselineAnswer.durationMs }),
      ...sliceOriginalText(fullBaseline, offset, length),
    }
  } else if (part === 'artifact' || part === 'baseline_artifact') {
    if (!entry.includeResult) {
      return {
        ok: false,
        statusCode: 404,
        error: '该共享条目仅分享了任务用例，未授权分享核验结果与产物文件。',
      }
    }
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { ok: false, statusCode: 400, error: '读取共享产物时请提供具体文件路径（path）。' }
    }
    const targetPath = args.path
    const sourceArtifacts =
      part === 'baseline_artifact'
        ? baselineAnswer?.artifacts
        : primaryAnswer
          ? primaryAnswer.artifacts
          : entryResult?.answerArtifacts
    if (!sourceArtifacts || !Object.hasOwn(sourceArtifacts, targetPath)) {
      return { ok: false, statusCode: 404, error: '该共享条目中未找到指定路径的产物文件。' }
    }
    const content = sourceArtifacts[targetPath]
    if (typeof content !== 'string') {
      return { ok: false, statusCode: 404, error: '该共享条目中指定路径的产物内容不可用。' }
    }
    if (offset > content.length) {
      return { ok: false, statusCode: 400, error: 'offset 超出内容总长度，请使用上页返回的 next 或从 0 开始读取。' }
    }
    const encoding =
      part === 'baseline_artifact'
        ? baselineAnswer?.artifactEncodings?.[targetPath]
        : primaryAnswer?.artifactEncodings?.[targetPath]
    const sha256 =
      encoding === 'base64' ? hash('sha256', Buffer.from(content, 'base64')) : hash('sha256', content)
    data = {
      part,
      path: targetPath,
      ...(encoding && { encoding }),
      provenance,
      ...sliceOriginalText(content, offset, length, sha256),
    }
  } else {
    // part === 'verdict'
    if (!entry.includeResult) {
      return {
        ok: false,
        statusCode: 404,
        error: '该共享条目仅分享了任务用例，未授权分享核验判定。',
      }
    }
    if (!storedResult && !entryResult) {
      return { ok: false, statusCode: 404, error: '该共享条目没有可查阅的核验判定记录。' }
    }
    data = {
      part: 'verdict',
      provenance,
      status: storedResult?.status ?? entryResult?.status,
      reason: storedResult?.reason ?? entryResult?.reason,
      method: storedResult?.method ?? entryResult?.method,
      ...(storedResult?.candidateVerdict && { candidateVerdict: storedResult.candidateVerdict }),
      ...(storedResult?.originalVerdict && { originalVerdict: storedResult.originalVerdict }),
    }
  }

  if (expectedDigest !== undefined) {
    const actualDigest =
      typeof data.sha256 === 'string' ? data.sha256 : hash('sha256', modelJSON(data))
    if (actualDigest !== expectedDigest) {
      return {
        ok: false,
        statusCode: 409,
        error: '共享原件内容摘要（sha256）已变化，拒绝基于过期偏移继续读取；请不带过期 digest 从头核对最新原件。',
      }
    }
  }
  if (apiKey ? privateContent(data, apiKey) || securitySecret(data, apiKey) : securitySecret(data)) {
    return { ok: false, statusCode: 409, error: '共享原件包含受保护凭据，无法输出。' }
  }
  return { ok: true, data }
}

export function sharedMaterialTool(
  host: { run: Run; records?: Records; log?: (role: 'planner' | 'reviewer' | 'service', text: string) => void },
  apiKey: string,
): import('./planner.ts').AgentTool {
  return {
    name: 'read_shared_material',
    description:
      '不传参数可列出当前已分享的条目。按 shareId 分页读取用户显式分享给研发的核验原件（未截断题面 case、完整作答输出及尾部 output、起始版对照输出 baseline_output、按 path 查阅产物 artifact/baseline_artifact、完整判分 verdict 与来源 provenance）。仅限本运行已获准共享的条目，未分享的私检材料不可查阅。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        shareId: { type: 'string', minLength: 1, description: 'sharedUserMaterials 中的 shareId。' },
        part: {
          type: 'string',
          enum: ['summary', 'case', 'output', 'baseline_output', 'artifact', 'baseline_artifact', 'verdict'],
          description: '要读取的部分，默认 summary。',
        },
        path: { type: 'string', minLength: 1, description: 'part 为 artifact 或 baseline_artifact 时的产物路径。' },
        offset: { type: 'integer', minimum: 0, description: '分页起始字符偏移，默认 0，续读请传上次返回的 next。' },
        length: { type: 'integer', minimum: 1, maximum: 12000, description: '单次最多读取字符数，默认 6000，上限 12000。' },
        digest: { type: 'string', minLength: 1, description: '可选：续读或校验一致性时传入上页返回的 sha256，内容变化时将拒绝切片读取。' },
      },
    },
    async execute(rawArgs) {
      if (!Object.keys(rawArgs).length) return { sharedUserMaterials: compactSharedMaterials(host.run, host.records) }
      const args = rawArgs as unknown as SharedOriginalReadArgs
      const res = readSharedOriginal(host.run, host.records, args, apiKey)
      if (!res.ok) return { error: res.error }
      host.log?.('planner', '已查阅获准共享原件 ' + args.shareId + '（' + String(res.data.part ?? 'summary') + '）。')
      return res.data
    },
  }
}

export function restrictedMaterial(body: string, apiKey: string) {
  const value = JSON.parse(body)
  return privateContent(value, apiKey) || researchSecret(value)
}

export function digestOf(text: string) {
  return hash('sha256', text)
}
