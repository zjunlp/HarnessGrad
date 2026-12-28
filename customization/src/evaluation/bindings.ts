import { hasServiceChecks, serviceInput } from '../service-contract.ts'
import type { Answer, Check, Comparison, Verdict } from '../../contract.ts'
import { digest, taskInput } from '../execution.ts'
import { artifactEncoding, deliveryInventory, deliveryPaths, effectiveFileTask, openCollection, fileCoverage, replyMode } from '../file-contract.ts'
import { SubmissionIssue } from '../planner.ts'
import type { GradingContext } from './engine.ts'
import { fileJudgeTask, fileJudgeVersion, judgeSubmission } from './model-files.ts'
import { controlMethods, judgmentContext, needsJudge, reads } from './plan.ts'
import { serviceFacts } from './service-evidence.ts'
import { sameScriptGroup } from './script.ts'
import { serviceEvidenceMatches, serviceMethod, serviceTrace } from './service.ts'
import { componentIds, environmentMethod, hostMethod, submissionTargets } from './environment.ts'
import type { GradeEvidenceBinding, GradingRecord } from './types.ts'

type Side = GradeEvidenceBinding['side']

export function judgeDigest(ctx: GradingContext, check: Check) {
  if (!needsJudge(check)) return
  const { model, baseUrl, wireApi, thinkingLevel } = ctx.model
  return digest({ model, baseUrl, wireApi, thinkingLevel, ...(check.fileTask && { projection: fileJudgeVersion }) })
}

// The complete version locks the case. Method dependencies exclude controls
// and other independent checks so a revision can retain their observations.
export function version(row: Comparison, ctx: GradingContext, judge = judgeDigest(ctx, row.check)) {
  return planVersion(row, judge)
}

function planVersion(row: Comparison, judge?: string) {
  const check = row.check
  const components = componentIds(row.review)
  return digest({
    format: 3,
    check: { ...check, fileTask: effectiveFileTask(check.fileTask) },
    controls: row.review?.controls ?? [],
    ...(components.length && { components }),
    judge,
  })
}

export function methods(
  check: Check, ctx: GradingContext, review?: Comparison['review'], judge = judgeDigest(ctx, check),
): GradingRecord['methods'] {
  return boundMethods(check, review, judge)
}

export function boundMethods(check: Check, review?: Comparison['review'], judge?: string): GradingRecord['methods'] {
  const files = check.fileTask
  const active = controlMethods(check)
  const inventory = files && {
    ...fileCoverage(files, active),
    open: openCollection(files),
    reply: replyMode(files),
  }
  const result: GradingRecord['methods'] = active.map((method) => {
    const { id, requirement, kind } = method
    const path = kind !== 'files' && method.path
    const trace = kind !== 'files' && method.trace
    const sources = reads(method, files)
    // A script sees the IDs of its group. An edit to shared logic, the
    // parameters, modules or grouping therefore invalidates every sibling.
    const python = kind === 'python' && {
      code: check.scoring?.scripts?.[method.script!],
      group: check.scoring?.criteria.filter((c) => sameScriptGroup(method, c)).map(c => c.id),
      prompt: check.prompt,
      inputs: files?.inputs,
      encodings: files?.encodings,
      ...(method.serviceTrace && files?.service && { service: serviceInput(files.service) }),
    }
    const model = kind === 'model' && {
      judge,
      ...judgmentContext(check),
      prompt: check.prompt,
      protocol: check.protocol,
      wording: check.scoring || files ? check.originalRequirements?.[id] ?? requirement : check.purpose,
      rubric: !check.scoring && check.requirements,
      ...(files && { view: fileJudgeTask(files, sources) }),
    }
    const dependency = digest({
      format: 1,
      method,
      sources,
      python,
      model,
      delivery: kind === 'files' && (id === 'Q1' ? effectiveFileTask(files) : inventory),
      optional: !path && kind !== 'python' && inventory?.reply === 'optional',
      encoding: path && files?.encodings?.[path],
    })
    return {
      id,
      requirement,
      kind,
      ...(path && { path }),
      ...(trace && { trace }),
      reads: sources,
      dependency,
    }
  })
  if (files?.environment) {
    for (const key of [environmentMethod.id, ...componentIds(review)]) {
      const method = hostMethod(key)
      const { id, kind, requirement, reads } = method
      const dependency = digest([method, files.environment, ...(files.environmentRequirement ? [files.environmentRequirement] : [])])
      result.push({ id, kind, requirement, reads: [...reads], dependency })
    }
  }
  if (files?.service && hasServiceChecks(files.service))
    result.push({ ...serviceMethod, reads: [...serviceMethod.reads], dependency: digest([serviceMethod, files.service]) })
  return result
}

// The version covers the plan, but the archived method index also drives
// observation bindings. Do not grade or reuse with a different read scope.
export function matchesPlan(row: Comparison, ctx: GradingContext) {
  return matchesArchivedPlan(row) && row.grading?.judgeDigest === judgeDigest(ctx, row.check)
}

// An authorized historical reader can verify the stored plan without a live
// model route. Dispatch and reuse additionally check the current route above.
export function matchesArchivedPlan(row: Comparison) {
  const record = row.grading
  if (!record || Boolean(record.judgeDigest) !== needsJudge(row.check)) return false
  return record.version === planVersion(row, record.judgeDigest) &&
    digest(record.methods) === digest(boundMethods(row.check, row.review, record.judgeDigest))
}

// Apply the same visibility rules to simulated submissions and real answers.
export function observations(check: Check, answer: Answer, methods: GradingRecord['methods']) {
  const files = check.fileTask
  const paths = files ? deliveryPaths(files) : []
  const sources: Record<string, unknown> = {
    prompt: check.prompt,
    inputs: files?.inputs,
    output: answer.output,
    service: answer.service && serviceFacts(answer.service),
    ...(methods.some(m => m.reads?.includes('serviceTrace')) && { serviceTrace: serviceTrace(files?.service, answer) }),
    environment: answer.environment,
    reply: !!answer.output.trim(),
    inventory: files && deliveryInventory(files, answer),
    artifacts: files && openCollection(files) && [answer.artifacts, answer.artifactEncodings],
    executions: (answer.executions ?? []).map(({ kind, status }) => ({ kind, status })),
  }
  const report = answer.environment
  if (report) {
    function hostEvidence(observation: unknown, { reply, artifacts }: ReturnType<typeof submissionTargets>) {
      if (!reply && !artifacts) return observation
      return { observation, ...(reply && { output: answer.output }),
        ...(artifacts && { artifacts: answer.artifacts, encodings: answer.artifactEncodings, extra: answer.extraArtifactCount }) }
    }
    sources.environment = hostEvidence(report, submissionTargets(report.components))
    for (const component of report.components)
      sources['environment:' + component.id] = hostEvidence([report.digest, component], submissionTargets([component]))
  }
  for (const path of paths)
    sources['artifact:' + path] = Object.hasOwn(answer.artifacts ?? {}, path)
      ? [answer.artifacts![path], artifactEncoding(files, answer, path)]
      : !answer.artifacts ? 'unavailable' : null
  return methods.map(({ id, kind, path, reads }) => {
    if (files && kind === 'model' && reads?.includes('inventory')) {
      const task = fileJudgeTask(files, reads)
      const submission = judgeSubmission(files, answer, reads, path)
      if ('issue' in submission)
        return { id, sha256: digest({ submission, inventory: sources.inventory }), modelReads: [] }
      return { id, sha256: digest({ prompt: check.prompt, task, submission }), modelReads: [...reads] }
    }
    return { id, sha256: digest(reads?.map((key) => [key, sources[key]]) ?? []) }
  })
}

export function binding(row: Comparison, side: Side, ctx: GradingContext): GradeEvidenceBinding {
  const answer = row[side]
  if (!answer) throw new SubmissionIssue('缺少原始答卷，无法评分。')
  const executionId = row.executionIds?.[side]
  const receipt = executionId ? ctx.receipts?.find((r) => r.id === executionId) : undefined
  const answerSha256 = digest(answer)
  if (
    executionId &&
    (!receipt ||
      receipt.side !== side ||
      receipt.input !== taskInput(row.check) ||
      !['completed', 'reused'].includes(receipt.status) ||
      receipt.answerDigest !== answerSha256 ||
      (receipt.receipt && (!receipt.receipt.complete || receipt.receipt.version !== receipt.version)))
  )
    throw new SubmissionIssue('执行回执缺失、不完整或与原始答卷不一致，无法评分。')
  if (row.check.scoring?.criteria.some(c => c.serviceTrace) &&
      (!receipt?.receipt?.complete || !serviceEvidenceMatches(row.check.fileTask?.service, answer) ||
        !serviceTrace(row.check.fileTask?.service, answer)))
    throw new SubmissionIssue('留存答卷缺少已封存且可重放的任务服务记录。')
  const usesTrace = row.check.scoring?.criteria.some((c) => c.trace)
  if (usesTrace && !answer.executions && !receipt?.receipt?.complete)
    throw new SubmissionIssue('留存答卷缺少可核对的执行记录，不能据此核对工具调用。')
  return {
    side,
    answerSha256,
    observations: observations(row.check, answer, row.grading?.methods ?? []),
    integrity: receipt ? 'verified' : 'unverified',
    ...(usesTrace && { traceCoverage: answer.executions?.length ? 'observed' : 'none_observed' }),
    ...(executionId && { executionId }),
    ...(receipt && {
      startedAt: receipt.at,
      endedAt: receipt.endedAt,
      receiptSha256: digest({
        environment: receipt.environment,
        ...(receipt.taskEnvironment && { taskEnvironment: receipt.taskEnvironment }),
        input: receipt.input,
        components: receipt.components,
        version: receipt.version,
        status: receipt.status,
        scope: receipt.scope,
        seal: receipt.receipt && {
          sessionId: receipt.receipt.sessionId,
          operationId: receipt.receipt.operationId,
          attemptId: receipt.receipt.attemptId,
          requestDigest: receipt.receipt.requestDigest,
          evidenceDigest: receipt.receipt.evidenceDigest,
        },
        reusedFrom: receipt.reusedFrom,
      }),
      ...(receipt.reusedFrom && { reusedFrom: receipt.reusedFrom.id }),
    }),
  }
}

export function verifyBindings(row: Comparison, ctx: GradingContext) {
  for (const side of ['original', 'candidate'] as const) {
    const grade = side === 'original' ? row.originalVerdict : row.candidateVerdict
    if (grade?.version && !grade.binding && row.executionIds?.[side])
      throw new SubmissionIssue('原有成绩缺少与执行证据的关联。')
    if (!grade?.binding) continue
    if (grade.version !== row.grading?.version || digest(grade.binding) !== digest(binding(row, side, ctx)))
      throw new SubmissionIssue('原始答卷、证据或执行回执与评分记录不一致。')
  }
}

export function rebindVerdict(
  row: Comparison,
  side: Side,
  verdict: Verdict,
  ctx: GradingContext,
  reusedFrom?: Verdict['reusedFrom'],
): Verdict {
  const next = binding(row, side, ctx)
  if (
    !verdict.binding ||
    !matchesPlan(row, ctx) ||
    verdict.version !== row.grading?.version ||
    digest(verdict.binding.observations) !== digest(next.observations)
  )
    throw new SubmissionIssue('答卷实际读取的证据或评分方法不一致，不能复用评分。')
  return {
    ...verdict,
    binding: next,
    ...(reusedFrom && { reusedFrom }),
  }
}
