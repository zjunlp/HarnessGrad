import type { Comparison, Run } from '../contract.ts'
import type { Delivery } from './delivery-contract.ts'
import { deliveryOrigins, recordedRows } from './delivery-observations.ts'
import { effectiveStatus } from './assessment-score.ts'
import { currentPublicCase, publicCase } from './public-cases.ts'
import { comparisonCaseId } from './opinions.ts'
import { digest } from './execution.ts'
import { componentDigest } from './components.ts'
import { deliveryInventory, deliveryPaths, replyMode } from './file-contract.ts'
import { publicFiles, visibleFiles } from './file-task.ts'
import { publicExecutionEvidence } from './public-execution-evidence.ts'
import { verifySubmission } from './sealed-submission.ts'
import { checkObservations } from './check-observations.ts'
import { publicTrialAnswer } from './task-environment-context.ts'
import type { Execution } from './project-contract.ts'

// History omits reused grades. Keep the sample position from the original
// dispatch, including when a successful earlier sample was omitted.
export function failedTrials(delivery: Delivery) {
  const history = delivery.history ?? []
  return [...history, delivery].flatMap((entry, i) => {
    if (entry.configuration && delivery.configuration && entry.configuration !== delivery.configuration) return []
    return recordedRows(entry, i < history.length).flatMap(({ row, sample }) =>
      row.candidate && !row.candidateVerdict?.ungraded && effectiveStatus(row, 'candidate') === 'fail'
        ? [{ attempt: i + 1, sample, row, entry }] : [])
  })
}

// Reinstallation replays an already-public passing development trial. Provide
// concise failure summaries in context and full answer/artifact/verdict/trace
// diagnostics on demand via read_delivery_evidence so the main agent can diagnose
// why the reinstalled bundle diverged from the passing development run.
function inspection(run: Run, row: Comparison, ticket: Execution, root: string, detail: boolean) {
  const answer = row.candidate!
  const files = row.check.fileTask
  const inventory = files && deliveryInventory(files, answer)
  const calls = answer.executions
  const checks = checkObservations(row, ticket)
  const verdict = row.candidateVerdict
  const failedFindings = checks?.filter((f) => f.status === 'fail')
  return {
    ...(inventory && files && {
      files: {
        present: inventory.present.length,
        missing: inventory.missing.length,
        extra: inventory.extra,
        presentPaths: inventory.present,
        missingPaths: inventory.missing,
      },
      reply: {
        required: replyMode({ outputs: deliveryPaths(files), reply: files.reply }) === 'required',
        present: inventory.replyPresent,
      },
    }),
    ...(calls && {
      calls: {
        succeeded: calls.filter((c) => c.status === 'succeeded').length,
        failed: calls.filter((c) => c.status === 'failed').length,
        unknown: calls.filter((c) => c.status === 'unknown').length,
      },
    }),
    ...(verdict?.reason && { verdictReason: verdict.reason }),
    ...(checks && { failedChecks: [...new Set(checks.filter((f) => f.status === 'fail').map((f) => f.kind))] }),
    ...(failedFindings?.length && { failedFindings }),
    hasAnswer: true,
    hasTrace: !!ticket.trace,
    ...(detail && {
      scope: 'installation',
      prompt: row.check.prompt,
      publicFiles: visibleFiles(publicFiles(row.check)),
      durationMs: Number.isFinite(answer.durationMs) ? answer.durationMs : undefined,
      answer: publicTrialAnswer(row, 'candidate'),
      verdict: verdict && {
        status: verdict.status,
        reason: verdict.reason,
        ...(verdict.difference && { difference: verdict.difference }),
        ...(verdict.invalidCriterion && { invalidCriterion: verdict.invalidCriterion }),
        ...(verdict.findings && { findings: verdict.findings }),
      },
      checks,
      ...(ticket.trace && { trace: ticket.trace }),
      ...(answer.commands?.length && { commands: answer.commands }),
      ...(answer.skillReads?.length && { skillReads: answer.skillReads }),
      executionEvidence: publicExecutionEvidence(run, ticket, answer, root),
    }),
  }
}

// Historical attempts can belong to an earlier selection of the same
// bundle. Revalidate each one's own revision, component and sample binding.
// An unbound record remains counterevidence, but supplies no new details.
export function deliveryFailures(run: Run, delivery: Delivery, root: string, execution?: string) {
  const origin = deliveryOrigins(run, delivery)
  const versions = new Map<number, string>()
  return failedTrials(delivery).filter(({ row }) => execution === undefined ||
    row.executionIds?.candidate === execution).map(({ attempt, sample, row, entry }) => {
    const candidate = entry.candidate
    const skills = candidate && run.attempts?.[candidate - 1]?.skills
    const unavailable = { attempt, sample, unavailable: true as const }
    if (!candidate || !skills || !publicCase(row) || !currentPublicCase(run, row) ||
        row.grading?.status !== 'validated' || !row.grading.version || !row.executionIds?.candidate) return unavailable
    if (!versions.has(candidate)) versions.set(candidate, digest(skills.map(componentDigest)))
    const measured = origin(attempt, sample)
    if (versions.get(candidate) !== entry.configuration ||
        (measured.kind !== 'fresh' && measured.kind !== 'regraded')) return unavailable
    const ticket = run.executionHistory?.find(t => t.id === row.executionIds?.candidate)
    if (!ticket || !row.candidate) return unavailable
    try {
      verifySubmission(root, run.projectId ?? run.id, ticket, row.candidate)
    } catch {
      return unavailable
    }
    const ref = row.publicCase
    const rowCaseId = comparisonCaseId(row) ?? ref.id
    const devRow =
      run.comparisons?.find((c) => publicCase(c) && comparisonCaseId(c) === rowCaseId) ??
      run.comparisons?.find((c) => publicCase(c) && c.publicCase?.id === ref.id) ??
      run.comparisons?.find((c) => publicCase(c) && c.publicCase?.example === ref.example)
    const devExecution = devRow?.executionIds?.candidate
    return {
      attempt, sample, candidate, execution: row.executionIds.candidate, executionStatus: ticket.status, origin: measured,
      example: ref.example, round: ref.round, caseId: rowCaseId,
      ...(devExecution && { developmentExecution: devExecution }),
      samePackage: entry.packageSha256 === delivery.packageSha256,
      sameEnvironment: entry.environmentSha256 === delivery.environmentSha256,
      observation: inspection(run, row, ticket, root, execution !== undefined),
      ...(execution !== undefined && entry.report && {
        deliveryReport: {
          install: entry.install,
          smoke: entry.smoke,
          remove: entry.remove,
          ...(entry.error && { error: entry.error }),
          terminal: entry.report.terminal?.status,
          permissions: entry.report.permissions?.status,
          tools: entry.report.tools?.status,
          task: entry.report.task?.status,
        },
      }),
    }
  })
}
