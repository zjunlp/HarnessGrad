import { isDeepStrictEqual } from 'node:util'
import { currentPublicCase } from './public-cases.ts'
import {
  describeChoices,
  portableChoices,
  selectionFor,
  withdrawCandidate,
  type FieldChoices,
} from './field/choice-contract.ts'
import type { FieldReport } from './field/types.ts'
import { comparisonCaseId } from './opinions.ts'
import { candidateResults, reviewedPairsLimit } from './delivery-field.ts'
import { planEnvironment } from './environments/catalog.ts'
import { runtimeManifest } from './environments/runtime-component.ts'
import { recoverSubmission, verifySubmission } from './sealed-submission.ts'
import type { Comparison, Run, Skill, Verdict } from '../contract.ts'
import type { Runtime } from './config.ts'
import type { Delivery, DeliveryAttempt, DeliveryReport, DeliverySummary } from './delivery-contract.ts'
import { EnvironmentPending } from './environments/protocol.ts'
import { readWorkspace } from './environments/workspace.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { failedTrials } from './delivery-history.ts'
import { effectiveStatus } from './assessment-score.ts'
import { componentDigest } from './components.ts'
import { deliverBundle, type DeliveryEnvironment, type Reinstall } from './delivery.ts'
import { digest, environmentDigest, execution, installationBinding, matchingAnswer } from './execution.ts'
import { deliveryReport, check, deliveryVerified, requireBindings } from './delivery-report.ts'
import { deliveryInstallProbes } from './delivery-bindings.ts'
import { launcherFor } from './answer-runtimes.ts'

type Context = {
  signal: AbortSignal
  harnessBin?: string
  verify: Reinstall
  ask: (row: Comparison, side: 'candidate', skills: Skill[]) => Promise<unknown>
  evaluate: (row: Comparison, sides: 'candidate'[]) => Promise<void>
  log: (message: string) => void
}

// The run shows the current checks. History keeps only actual observations,
// with references for tests already passed in an earlier attempt.
function priorAttempts(previous?: Delivery): DeliveryAttempt[] {
  if (!previous) return []
  const { history = [], trial, trials, assessment, counterevidence, ...attempt } = previous
  const reused = new Set(attempt.reused?.map(({ sample }) => sample))
  return [...history, { ...attempt, trials: trials?.filter((_, i) => !reused.has(i + 1)) }]
}

// An interrupted dispatch can outlive its trial row. Reconcile all such
// attempts before replay, even when a changed package invalidates the cache.
function reconcileInstallations(run: Run, root: string) {
  for (const ticket of run.executionHistory ?? []) {
    if (ticket.scope !== 'installation') continue
    if (ticket.status === 'running') throw new EnvironmentPending()
    if (ticket.status === 'interrupted' || ticket.status === 'failed')
      recoverSubmission(root, run.projectId ?? run.id, ticket)
  }
}

function priorTrial(run: Run, runtime: Runtime, sample: Comparison, number: number, skills: Skill[], used: Set<string>, root: string):
  { row: Pick<Comparison, 'candidate' | 'candidateVerdict' | 'executionIds' | 'reusedExecutions'>; from: number } | undefined {
  const delivery = run.delivery!
  const version = sample.grading?.version
  if (!version || sample.grading?.status !== 'validated' || !delivery.packageSha256) return
  // Direct ablations replay an archived task outside the author's case list.
  if (sample.kind !== 'ablation' && !currentPublicCase(run, sample)) return
  const check = digest([sample.check, sample.review?.controls])
  const history = delivery.history ?? []
  for (let i = history.length - 1; i >= 0; i--) {
    const previous = history[i]!
    if (previous.packageSha256 !== delivery.packageSha256 ||
        previous.environmentSha256 !== delivery.environmentSha256 || previous.install !== 'pass') continue
    const matches = previous.trials?.filter((trial) =>
      trial.kind === sample.kind && trial.source === sample.source && trial.grading?.version === version &&
      trial.grading.status === 'validated' && !used.has(trial.executionIds?.candidate ?? '') &&
      isDeepStrictEqual(trial.publicCase, sample.publicCase) &&
      digest([trial.check, trial.review?.controls]) === check)
    if (matches && matches.length > 1) return
    let row = matches?.[0]
    // A crash can lose the trial row without losing its receipt. Only a
    // unique ticket bound before dispatch can identify this exact replay.
    if (!row && previous.smoke !== 'fail') {
      const binding = installationBinding(run, i + 1, number, sample)
      const matches = binding && run.executionHistory?.filter(ticket =>
        ticket.installation?.binding === binding && !used.has(ticket.id) &&
        !previous.trials?.some(trial => trial.executionIds?.candidate === ticket.id))
      if (matches && matches.length === 1) {
        const [ticket] = matches
        const sampleCaseId = comparisonCaseId(sample)
        row = {
          ...(sampleCaseId && { caseId: sampleCaseId }),
          kind: sample.kind, source: sample.source, check: sample.check, executionIds: { candidate: ticket.id },
        }
        const durationMs = ticket.installation?.durationMs
        if (ticket.receipt?.complete && durationMs !== undefined &&
            (ticket.status === 'completed' || ticket.status === 'reused'))
          row.candidate = { ...readWorkspace(root, run.projectId ?? run.id, ticket.receipt), durationMs }
      }
    }
    if (!row) continue
    // Never reach past a failed or unverifiable observation to an older pass.
    const receipt = run.executionHistory?.find((e) => e.id === row.executionIds?.candidate)
    const directBinding = receipt?.installation?.binding === installationBinding(run, i + 1, number, sample)
    let reusedBinding = false
    if (!directBinding && receipt?.installation &&
        row.reusedExecutions?.candidate?.sourceRunId === run.id &&
        row.reusedExecutions.candidate.executionId === receipt.id) {
      for (let j = i - 1; j >= 0; j--) {
        const earlier = history[j]!
        if (earlier.packageSha256 === delivery.packageSha256 &&
            earlier.environmentSha256 === delivery.environmentSha256 &&
            earlier.install === 'pass' &&
            receipt.installation.binding === installationBinding(run, j + 1, number, sample)) {
          reusedBinding = true
          break
        }
      }
    }
    if (!receipt?.installation || (!directBinding && !reusedBinding) ||
        receipt.grading !== version || receipt.scope !== 'installation' || receipt.side !== 'candidate') return
    const expected = execution(run, runtime, sample, 'candidate', skills)
    // Pass the original operation through ask() so it can collect a seal
    // missed by the run snapshot, or link a safe replacement to its source.
    if (!row.candidate && receipt.version === expected.version &&
        (receipt.status === 'interrupted' || receipt.status === 'failed')) {
      used.add(receipt.id)
      return { row: { executionIds: row.executionIds }, from: i + 1 }
    }
    if (row.error || !row.candidate || row.candidate.executions?.some(call => call.status === 'failed')) return
    if (!matchingAnswer(receipt, expected, row.candidate)) return
    if (row.candidateVerdict &&
        (row.candidateVerdict.version !== version || effectiveStatus(row, 'candidate') !== 'pass')) return
    verifySubmission(root, run.projectId ?? run.id, receipt, row.candidate)
    used.add(receipt.id)
    return { row, from: i + 1 }
  }
}

export function failedSamples(delivery: Delivery) {
  return failedTrials(delivery).map(({ attempt, sample, row }) => {
    const caseId = comparisonCaseId(row)
    return { attempt, sample, ...(caseId && { caseId }) }
  })
}

export function retryDeliverySummary(run: Run): DeliverySummary | undefined {
  const delivery = run.delivery
  const saved = delivery?.assessment
  if (run.phase !== 'packaging' || !run.skills?.length || !Array.isArray(run.comparisons) ||
      !delivery?.status || !['running', 'interrupted', 'failed'].includes(delivery.status) ||
      !saved || !('checked' in saved) || !Number.isSafeInteger(saved.checked) ||
      !Number.isSafeInteger(saved.passed) || !Array.isArray(saved.limitations)) return
  const { decision, conclusion, limitations, checked, passed } = saved
  if (!['adopt', 'keep', 'no_selection', 'alternatives'].includes(decision) ||
      typeof conclusion !== 'string' || !limitations.every(item => typeof item === 'string') ||
      passed < 0 || checked < passed) return
  let fieldResults = saved.fieldResults ? structuredClone(saved.fieldResults) : undefined
  if (fieldResults?.choices) {
    try {
      fieldResults = {
        ...fieldResults,
        choices: portableChoices(fieldResults.choices, decision),
      }
    } catch {
      return
    }
  }
  return { decision, conclusion, limitations: [...limitations], checked, passed,
    ...(fieldResults && { fieldResults }) }
}

function technicalInstallationVerified(report: DeliveryReport): boolean {
  return (
    [report.build, report.install, report.terminal, report.permissions, report.remove].every(
      (item) => item?.status === 'pass',
    ) &&
    !report.unresolvedBindings &&
    report.tools?.status !== 'fail' &&
    report.entries.every(
      (row) =>
        (!row.required || (row.tool.status === 'pass' && row.permissions.status === 'pass')) &&
        row.tool.status !== 'fail' &&
        row.permissions.status !== 'fail',
    )
  )
}

export function deliveryEvidenceStatus(
  delivery?: Delivery,
): { kind: 'counterevidence' | 'failed' | 'unverified'; reason: string } | undefined {
  if (!delivery) return undefined
  if (failedSamples(delivery).length > 0) {
    return {
      kind: 'counterevidence',
      reason: '重装后公开任务复测曾未通过，不能确认可安全采用，请核对历次复测结果。',
    }
  }
  if (delivery.supplementRestriction) {
    return {
      kind: 'failed',
      reason: delivery.supplementRestriction.reason,
    }
  }
  const report = delivery.report
  if (report?.entries.some((e) => e.required && (e.tool.status === 'fail' || e.permissions.status === 'fail'))) {
    return {
      kind: 'failed',
      reason: '重装后必需入口检查未通过，已立即限制采用建议，请核对交付检查报告。',
    }
  }
  const reportFailed = Boolean(
    report &&
      [
        report.build,
        report.install,
        report.terminal,
        report.permissions,
        report.tools,
        report.task,
        report.remove,
      ].some((item) => item?.status === 'fail'),
  )
  if (
    delivery.install === 'fail' ||
    delivery.remove === 'fail' ||
    delivery.status === 'failed' ||
    reportFailed
  ) {
    return {
      kind: 'failed',
      reason: '重装交付检查未通过（构建、安装、终端、权限、工具或卸载存在失败项），已立即限制采用建议，请核对交付检查报告。',
    }
  }
  // When there are zero eligible public trials to replay (e.g. independent validation only),
  // leave report.task as 'uncertain' without constraining valid independent opinions solely for
  // having zero replayable public trials when all required technical installation checks passed.
  const noReplayablePublicSamplesOnly =
    delivery.status === 'unverified' &&
    delivery.eligibleTrials === 0 &&
    Boolean(report) &&
    report!.task?.status === 'uncertain' &&
    technicalInstallationVerified(report!)
  if (
    !noReplayablePublicSamplesOnly &&
    (delivery.status === 'unverified' ||
      (delivery.status === 'ready' &&
        report &&
        ((report.unresolvedBindings ?? 0) > 0 ||
          report.entries.some((e) => e.required && (e.tool.status !== 'pass' || e.permissions.status !== 'pass')))))
  ) {
    return {
      kind: 'unverified',
      reason: '交付包的重装、安全、卸载或必查入口尚未全部核实，已限制采用建议，请核对交付检查报告。',
    }
  }
  return undefined
}

const isValidChoice = (item: { validity?: string }) => !item.validity || item.validity === 'valid'

function hasActiveCandidateAdvice(choices?: FieldChoices): boolean {
  if (!choices) return false
  return (
    choices.reuse.some((item) => item.side === 'candidate' && item.action !== 'avoid' && isValidChoice(item)) ||
    choices.replacement.some((item) => item.action !== 'retain' && isValidChoice(item))
  )
}

function findingDependsOnCandidateUse(finding: FieldReport['findings'][number]): boolean {
  if (finding.area === 'reuse') {
    const isCandidate =
      finding.target?.kind === 'candidate' ||
      finding.target?.kind === 'comparison' ||
      finding.links.some((link) => link.side === 'candidate')
    return isCandidate && (finding.action === 'trial' || finding.action === 'use')
  }
  if (finding.area === 'replacement') {
    return finding.action === 'replace' || finding.action === 'split'
  }
  return false
}

export function applyDeliveryEvidence(run: Run, summary: DeliverySummary): DeliverySummary {
  const status = deliveryEvidenceStatus(run.delivery)
  if (!status) return summary
  const scoped = summary.fieldResults?.choices
  const withdraw =
    summary.decision === 'adopt' ||
    summary.decision === 'alternatives' ||
    hasActiveCandidateAdvice(scoped)
  const report = run.acceptance?.field?.report
  const reportHasCandidateAdvice = Boolean(
    report &&
      (report.selection === 'adopt' ||
        report.selection === 'alternatives' ||
        hasActiveCandidateAdvice(report.choices) ||
        report.findings.some((finding) => findingDependsOnCandidateUse(finding) && isValidChoice(finding))),
  )
  // Record the delivery constraint notice and mark the assessment stale without
  // mutating report.findings or report.choices (opinions.ts is the sole validity authority).
  if (
    withdraw ||
    reportHasCandidateAdvice ||
    (summary.decision !== 'keep' && run.assessment?.recommendation === 'proposed')
  ) {
    if (report) report.withdrawn = status.reason
    if (run.assessment) run.assessment.recommendation = 'stale'
  }
  if (status.kind === 'counterevidence' || status.kind === 'failed') {
    if (withdraw && scoped && summary.fieldResults) {
      const choices = withdrawCandidate(scoped, status.reason)
      const keepReviewedLimit =
        choices.replacement.some(isValidChoice) && (!scoped.reviewedPairs || Boolean(choices.reviewedPairs))
      const limitations = keepReviewedLimit
        ? summary.limitations
        : summary.limitations.filter(item => item !== reviewedPairsLimit)
      return {
        ...summary,
        decision: selectionFor(choices),
        fieldResults: { ...summary.fieldResults, choices },
        conclusion: status.reason + describeChoices(choices, true) + candidateResults(summary.fieldResults),
        limitations: [...new Set([...limitations, status.reason])],
      }
    }
    return {
      ...summary,
      decision: withdraw ? 'no_selection' : summary.decision,
      conclusion: withdraw
        ? status.reason + (summary.fieldResults ? candidateResults(summary.fieldResults) : '')
        : summary.conclusion.includes(status.reason)
          ? summary.conclusion
          : summary.conclusion + status.reason,
      limitations: [...new Set([...summary.limitations, status.reason])],
    }
  }
  // Unverified technical checks (zero failures): constrain only the returned top-level
  // operational summary without rewriting valid business choices or report opinions.
  const conclusion = withdraw
    ? summary.conclusion.includes(status.reason)
      ? summary.conclusion
      : status.reason + summary.conclusion
    : summary.conclusion.includes(status.reason)
      ? summary.conclusion
      : summary.conclusion + status.reason
  return {
    ...summary,
    decision: withdraw ? 'no_selection' : summary.decision,
    conclusion,
    limitations: [...new Set([...summary.limitations, status.reason])],
  }
}

// Deployment follows the declared public task even if a public check was
// withdrawn or the candidate never passed. Private profile names stay local.
// Ungraded observations and single-side original-only trials are excluded
// from mandatory delivery smoke checks and deployment bindings (Plan §5.1 & §6.2).
const publicTrial = (row: Comparison) =>
  !row.observeOnly &&
  !row.originalOnly &&
  (row.kind === 'development' || row.kind === 'ablation')
export function deliverySamples(run: Run) {
  return (run.comparisons ?? []).filter(row => publicTrial(row) && effectiveStatus(row, 'candidate') === 'pass')
}

export function deploymentProfiles(run: Run) {
  const profiles = new Set<string>()
  if (run.fileTask?.environment) profiles.add(run.fileTask.environment)
  for (const row of run.comparisons ?? [])
    if (publicTrial(row) && row.check.fileTask?.environment) profiles.add(row.check.fileTask.environment)
  return profiles
}

function deliveryEnvironments(run: Run): DeliveryEnvironment[] {
  const environments = new Map<string, DeliveryEnvironment>()
  for (const row of run.comparisons ?? []) {
    const id = row.check.fileTask?.environment
    if (!id || !publicTrial(row)) continue
    const evidence = row.candidate?.environment
    if (!evidence && effectiveStatus(row, 'candidate') !== 'pass') continue
    if (!evidence || evidence.id !== id || evidence.digest !== run.taskEnvironments?.[id])
      throw new Error('交付所需的任务环境与试用记录不符。')
    environments.set(id, {
      id, digest: evidence.digest, components: evidence.components.map(({ id, type }) => ({ id, type })),
      runtimes: runtimeManifest(evidence),
    })
  }
  // An unmeasured public input may have no answer. Only the operator's
  // original locked plan may supply its deployment requirements.
  for (const id of deploymentProfiles(run)) {
    if (environments.has(id)) continue
    const plan = planEnvironment(id)
    if (plan.digest !== run.taskEnvironments?.[id]) throw new Error('交付所需的任务环境与原配置不符。')
    environments.set(id, {
      id, digest: plan.digest, components: plan.components.map(({ id, type }) => ({ id, type })),
      runtimes: plan.components.flatMap(component => component.runtimeLock?.() ?? []),
    })
  }
  return [...environments.values()]
}

export function beginDelivery(run: Run, summary: DeliverySummary, runtime: Runtime, root: string) {
  if (summary.fieldResults && summary.fieldResults.candidate.number !== run.selectedAttempt)
    throw new Error('交付记录与当前候选版本不符，无法将原成绩用于另一版。')
  const history = priorAttempts(run.delivery)
  const { decision, conclusion, checked, passed, limitations } = summary
  const delivery: Delivery = {
    status: 'running', startedAt: Date.now(),
    candidate: run.selectedAttempt, configuration: digest(run.skills!.map(componentDigest)),
    assessment: { decision, conclusion, checked, passed, limitations: [...limitations],
      ...(summary.fieldResults && { fieldResults: structuredClone(summary.fieldResults) }) },
    ...(history.length && { history }),
  }
  run.delivery = delivery
  const evidence = failedSamples(delivery)
  if (evidence.length) delivery.counterevidence = evidence
  return async ({ signal, harnessBin, verify, ask, evaluate, log }: Context) => {
    const samples = deliverySamples(run)
    delivery.eligibleTrials = samples.length
    async function smoke(skills: Skill[]): Promise<Verdict> {
      const trials: Comparison[] = []
      const used = new Set<string>()
      delivery.trials = trials
      for (const [i, sample] of samples.entries()) {
        signal.throwIfAborted()
        const previous = priorTrial(run, runtime, sample, i + 1, skills, used, root)
        const caseId = comparisonCaseId(sample)
        const trial: Comparison = {
          ...(caseId && { caseId }),
          kind: sample.kind, source: sample.source, check: sample.check,
          publicCase: sample.publicCase,
          ...(sample.sample && { sample: sample.sample }),
          ...(sample.materialGroupId && { materialGroupId: sample.materialGroupId }),
          grading: sample.grading, review: sample.review,
          // If grading was interrupted, resume from the verified answer.
          candidate: previous?.row.candidate,
          executionIds: previous?.row.executionIds,
          ...(previous?.row.reusedExecutions && { reusedExecutions: previous.row.reusedExecutions }),
          candidateVerdict: previous?.row.candidateVerdict,
        }
        trials.push(trial)
        delivery.trial ??= trial
        if (previous && trial.candidateVerdict) {
          delivery.reused ??= []
          delivery.reused.push({ sample: i + 1, from: previous.from })
          delivery.trialLinks ??= []
          const reusedLink = {
            sample: i + 1,
            ...(caseId && { caseId }),
            originalExecutionId: sample.executionIds?.candidate,
            reinstallExecutionId: trial.executionIds?.candidate,
            reusedFromAttempt: previous.from,
          }
          delivery.trialLinks.push(reusedLink)
          log('复用第 ' + previous.from + ' 次重装时已通过的试用案例 ' + (i + 1))
          continue
        }
        log('重装后复测试用案例 ' + (i + 1) + '/' + samples.length + '「' + sample.check.label + '」')
        await ask(trial, 'candidate', skills)
        await evaluate(trial, ['candidate'])
        delivery.trialLinks ??= []
        const freshLink = {
          sample: i + 1,
          ...(caseId && { caseId }),
          originalExecutionId: sample.executionIds?.candidate,
          reinstallExecutionId: trial.executionIds?.candidate,
        }
        delivery.trialLinks.push(freshLink)
        const result = trial.candidateVerdict
        if (!result || (result.status === 'pass' && effectiveStatus(trial, 'candidate') !== 'pass'))
          return { status: 'uncertain', reason: '复测成绩还无法确认。' }
        if (result.status !== 'pass') return result
      }
      return trials.at(-1)!.candidateVerdict!
    }
    try {
      signal.throwIfAborted()
      reconcileInstallations(run, root)
      delivery.environmentSha256 = digest([environmentDigest(run, runtime), run.modelRoute, run.planner, run.plannerThinkingLevel])
      const registered = run.deliveryProbes?.filter(b => b.candidate === run.selectedAttempt) ?? []
      const report = deliveryReport(run.harness ?? 'codex', run.harnessVersion, run.skills!, registered)
      delivery.report = report
      const nativeProbes = Boolean(runtime.binaries && harnessBin)
      const probes = nativeProbes
        ? deliveryInstallProbes(run, report, { model: runtime.planner, actorKey: runtime.actor.apiKey, signal }) : []
      requireBindings(report, registered, probes)
      const components = digest(run.skills!.map(componentDigest))
      const expectedDependencies = (run.executionHistory ?? []).flatMap(entry =>
        entry.components === components && entry.side === 'candidate' && entry.dependencies &&
        (entry.status === 'completed' || entry.status === 'reused') ? [entry.dependencies.sha256] : [])
      const archive = await deliverBundle(run.skills!, run.harnessVersion, signal, verify, {
        taskEnvironments: deliveryEnvironments(run),
        report, expectedDependencies, nativeProbes, probes,
        executions: () => delivery.trials?.flatMap(row => row.candidate?.executions ?? []),
        harness: run.harness, harnessBin,
        checkedLauncher: () => launcherFor(runtime, run.harness ?? 'codex', run.harnessVersion),
        onBundle(archiveSha256, packageSha256) {
          delivery.archiveSha256 = archiveSha256
          delivery.packageSha256 = packageSha256
        },
        smoke: samples.length ? smoke : undefined,
        onCheck(step, status) {
          delivery[step] = status
          if (step === 'smoke' && status === 'uncertain') {
            const detail = samples.length
              ? '重装后已复测，尚无法判定业务结果。'
              : '没有程序判定通过的公开案例，重装后未执行业务复测。'
            report.task.detail = detail
            log(detail)
            return
          }
          const name = { install: '安装识别', smoke: '重装试用', remove: '卸载核对' }[step]
          log(name + { pass: '通过', fail: '失败', uncertain: '未确认' }[status])
        },
      })
      delivery.status = deliveryVerified(report) ? 'ready' : 'unverified'
      return archive
    } catch (error) {
      const interrupted = signal.aborted || error instanceof EnvironmentPending || error instanceof ActorUnavailable
      delivery.status = interrupted ? 'interrupted' : 'failed'
      if (!interrupted && delivery.report && !delivery.report.archiveSha256)
        delivery.report.build = check('fail', '构建失败，请核对组件和依赖。')
      throw error
    } finally {
      const failures = failedSamples(delivery)
      if (failures.length) delivery.counterevidence = failures
      delivery.endedAt = Date.now()
      if (delivery.trials && !delivery.smoke) delivery.smoke = 'uncertain'
    }
  }
}
