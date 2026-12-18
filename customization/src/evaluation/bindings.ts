import type { Answer, Check, Comparison, Verdict } from '../../contract.ts'
import { digest } from '../execution.ts'
import { deliveryPaths } from '../file-contract.ts'
import { SubmissionIssue } from '../planner.ts'
import type { GradingContext } from './engine.ts'
import { controlMethods, reads } from './plan.ts'
import { serviceMethod } from './service.ts'
import { environmentMethod } from './environment.ts'
import type { GradeEvidenceBinding, GradingRecord } from './types.ts'

type Side = GradeEvidenceBinding['side']

function judge(ctx: GradingContext) {
  const { model, baseUrl, wireApi, thinkingLevel } = ctx.model
  return { model, baseUrl, wireApi, thinkingLevel }
}

// The complete version locks the case. Method dependencies exclude controls
// and other independent checks so a revision can retain their observations.
export function version(row: Comparison, ctx: GradingContext) {
  const check = row.check
  const needsJudge =
    check.scoring?.criteria.some((c) => c.kind === 'model') ??
    (check.fileTask
      ? !deliveryPaths(check.fileTask).length && !!check.expected?.trim()
      : check.match === 'rubric')
  return digest({
    format: 2,
    check,
    controls: row.review?.controls ?? [],
    judge: needsJudge ? judge(ctx) : undefined,
  })
}

export function methods(check: Check, ctx: GradingContext): GradingRecord['methods'] {
  const files = check.fileTask
  const paths = files ? deliveryPaths(files) : []
  const inventory = files && {
    paths,
    reply: files.reply,
    checked: paths.filter(
      (p) => Object.hasOwn(files.outputs, p) || check.scoring?.criteria.some((c) => c.path === p),
    ),
  }
  const result: GradingRecord['methods'] = controlMethods(check).map((method) => {
    const { id, requirement, kind } = method
    const path = kind !== 'files' && method.path
    const trace = kind !== 'files' && method.trace
    const sources = reads(method, paths)
    // A script sees the IDs of its group. An edit to shared logic, the
    // parameters, modules or grouping therefore invalidates every sibling.
    const python = kind === 'python' && {
      code: check.scoring?.scripts?.[method.script!],
      group: check.scoring?.criteria.filter((c) => c.script === method.script),
      prompt: check.prompt,
      inputs: files?.inputs,
      encodings: files?.encodings,
    }
    const model = kind === 'model' && {
      judge: judge(ctx),
      prompt: check.prompt,
      protocol: check.protocol,
      wording: check.originalRequirements?.[id],
      label: check.label,
      rubric: !check.scoring && check.requirements,
    }
    const dependency = digest({
      format: 1,
      method,
      sources,
      python,
      model,
      delivery: kind === 'files' && (id === 'Q1' ? files : inventory),
      optional: !path && kind !== 'python' && files?.reply === 'optional',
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
  if (files?.environment)
    result.push({ ...environmentMethod, reads: [...environmentMethod.reads], dependency: digest([environmentMethod, files.environment]) })
  if (files?.service?.routes.some(r => r.expect))
    result.push({ ...serviceMethod, reads: [...serviceMethod.reads], dependency: digest([serviceMethod, files.service]) })
  return result
}

// Apply the same visibility rules to simulated submissions and real answers.
export function observations(check: Check, answer: Answer, methods: GradingRecord['methods']) {
  const files = check.fileTask
  const paths = files ? deliveryPaths(files) : []
  const sources: Record<string, unknown> = {
    prompt: check.prompt,
    inputs: files?.inputs,
    output: answer.output,
    service: answer.service,
    environment: answer.environment,
    reply: !!answer.output.trim(),
    inventory: {
      present: paths.filter((p) => Object.hasOwn(answer.artifacts ?? {}, p)),
      extra:
        (answer.extraArtifactCount ?? 0) +
        Object.keys(answer.artifacts ?? {}).filter((p) => !paths.includes(p)).length,
    },
    executions: (answer.executions ?? []).map(({ kind, status }) => ({ kind, status })),
  }
  for (const path of paths)
    sources['artifact:' + path] = Object.hasOwn(answer.artifacts ?? {}, path)
      ? [answer.artifacts![path], answer.artifactEncodings?.[path] ?? files?.encodings?.[path]]
      : null
  return methods.map(({ id, reads }) => ({
    id,
    sha256: digest(reads?.map((key) => [key, sources[key]]) ?? []),
  }))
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
      !['completed', 'reused'].includes(receipt.status) ||
      receipt.answerDigest !== answerSha256 ||
      (receipt.receipt && (!receipt.receipt.complete || receipt.receipt.version !== receipt.version)))
  )
    throw new SubmissionIssue('执行回执缺失、不完整或与原始答卷不一致，无法评分。')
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

export function rebindVerdict(row: Comparison, side: Side, verdict: Verdict, ctx: GradingContext): Verdict {
  const next = binding(row, side, ctx)
  if (
    !verdict.binding ||
    verdict.version !== row.grading?.version ||
    digest(verdict.binding.observations) !== digest(next.observations)
  )
    throw new SubmissionIssue('答卷实际读取的证据或评分方法不一致，不能复用评分。')
  return { ...verdict, binding: next }
}
