import { isDeepStrictEqual } from 'node:util'
import { currentPublicCase } from './public-cases.ts'
import { mandatoryDevelopment } from './material-groups.ts'
import { comparisonCaseId } from './opinions.ts'
import { planEnvironment } from './environments/catalog.ts'
import { runtimeManifest } from './environments/runtime-component.ts'
import { recoverSubmission, verifySubmission } from './sealed-submission.ts'
import type { Comparison, Run, Skill, Verdict } from '../contract.ts'
import type { Runtime } from './config.ts'
import { recordedRows, type Delivery, type DeliveryAttempt, type DeliverySummary } from './delivery-contract.ts'
import { EnvironmentPending } from './environments/protocol.ts'
import { readWorkspace } from './environments/workspace.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { failedTrials } from './delivery-history.ts'
import { effectiveStatus, isUngradedTrial } from './assessment-score.ts'
import { installationScope, installationCase } from './delivery-scope.ts'
import { deliveryOrigins, deliveryReplay, sameInstallation } from './delivery-observations.ts'
import { deployedComponentDigest } from './components.ts'
import type { InstalledProject } from './deploy-files.ts'
import { deliverBundle, type DeliveryEnvironment, type Reinstall } from './delivery.ts'
import { digest, environmentDigest, execution, installationBinding, matchingAnswer } from './execution.ts'
import { deliveryReport, check, deliveryVerified, requireBindings, selectedEntries } from './delivery-report.ts'
import { deliveryInstallProbes } from './delivery-bindings.ts'
import { collectDeliveryDetails } from './delivery-component.ts'
import { launcherFor } from './answer-runtimes.ts'

type Context = {
  signal: AbortSignal
  harnessBin?: string
  verify: Reinstall
  authorize?: () => void
  trialAccess?: (sample: Comparison) => boolean
  prepare?: (sample: Comparison) => Promise<void>
  ask: (row: Comparison, side: 'candidate', skills: Skill[], installed?: InstalledProject) => Promise<unknown>
  evaluate: (row: Comparison, sides: 'candidate'[]) => Promise<void>
  log: (message: string) => void
}

// The run shows the current checks. History keeps only actual observations,
// with references for results carried over from an earlier attempt.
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
  if ((!isUngradedTrial(sample) && (!version || sample.grading?.status !== 'validated')) ||
      !delivery.archiveSha256) return
  // Direct ablations replay an archived task outside the author's case list.
  if (sample.publicCase && !currentPublicCase(run, sample)) return
  const check = digest([sample.check, sample.review?.controls])
  const history = delivery.history ?? []
  for (let i = history.length - 1; i >= 0; i--) {
    const previous = history[i]!
    if (!sameInstallation(previous, delivery)) continue
    const matches = recordedRows(previous, true).filter(({ sample: position, row: trial }) =>
      position === number &&
      trial.kind === sample.kind && trial.source === sample.source && trial.grading?.version === version &&
      trial.grading?.status === sample.grading?.status && !used.has(trial.executionIds?.candidate ?? '') &&
      comparisonCaseId(trial) === comparisonCaseId(sample) && trial.materialGroupId === sample.materialGroupId &&
      trial.sourceRunId === sample.sourceRunId &&
      isDeepStrictEqual(trial.publicCase, sample.publicCase) &&
      digest([trial.check, trial.review?.controls]) === check)
    if (matches && matches.length > 1) return
    let row: Comparison | undefined = matches[0]?.row
    // A crash can lose the trial row without losing its receipt. Only a
    // unique ticket bound before dispatch can identify this exact replay.
    if (!row) {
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
        if (sameInstallation(earlier, delivery) &&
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
    if (row.error || !row.candidate) return
    if (!matchingAnswer(receipt, expected, row.candidate)) return
    if (row.candidateVerdict && (row.candidateVerdict.version !== version ||
        deliveryOrigins(run, delivery)(i + 1, number).kind === 'unknown')) return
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

export function matchesDeliveryTarget(run: Run, attempt: DeliveryAttempt) {
  return !!run.skills?.length && attempt.candidate === run.selectedAttempt &&
    attempt.configuration === digest(run.skills.map(deployedComponentDigest))
}

export function retryDeliverySummary(run: Run): DeliverySummary | undefined {
  const delivery = run.delivery
  const saved = delivery?.assessment
  if (run.phase !== 'packaging' || !run.skills?.length || !Array.isArray(run.comparisons) ||
      !delivery?.status || !['running', 'interrupted', 'failed'].includes(delivery.status) ||
      !saved || !Number.isSafeInteger(saved.checked) ||
      !Number.isSafeInteger(saved.passed) || !Array.isArray(saved.limitations)) return
  if (!matchesDeliveryTarget(run, delivery)) return
  if (typeof saved.conclusion !== 'string' || !saved.limitations.every(item => typeof item === 'string') ||
      saved.passed < 0 || saved.checked < saved.passed) return
  return structuredClone(saved)
}

// Lock public deployment dependencies independently of the business verdict.
// Private profiles and baseline-only observations stay out of the package.
const publicTrial = (row: Comparison) =>
  !row.observeOnly &&
  !row.originalOnly &&
  (row.kind === 'development' || row.kind === 'ablation')

export function deploymentProfiles(run: Run) {
  const profiles = new Set<string>()
  const requested = new Set((run.installationTrials ?? run.installationSelection?.trials)?.map(item => item.caseId ?? run.trialId))
  if (run.fileTask?.environment && (mandatoryDevelopment(run) || requested.has(run.trialId))) profiles.add(run.fileTask.environment)
  for (const entry of run.developmentCases ?? [])
    if (entry.case.fileTask?.environment && (mandatoryDevelopment(run, entry) || requested.has(entry.id))) profiles.add(entry.case.fileTask.environment)
  for (const row of run.comparisons ?? [])
    if ((publicTrial(row) || (row.kind === 'development' && requested.has(comparisonCaseId(row)))) &&
        row.check.fileTask?.environment) profiles.add(row.check.fileTask.environment)
  for (const row of run.unmeasuredProbes ?? [])
    if (row.kind === 'development' && requested.has(comparisonCaseId(row)) && row.check.fileTask?.environment)
      profiles.add(row.check.fileTask.environment)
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

// Link each response to the actual installed execution. Incomplete answers
// and observations without a grade can never be counted as a business pass.
function businessResult(run: Run, delivery: Delivery, interruption?: string): Verdict {
  const cases = delivery.business!.cases
  const links = delivery.trialLinks ?? []
  const replay = deliveryReplay(run, delivery)!
  let observed = 0, passed = 0, failed = 0
  const completed = new Map<string, number>()
  for (const link of links) {
    const trial = delivery.trials?.[link.sample - 1]
    link.reinstallExecutionId = trial?.executionIds?.candidate
    const source = replay.sources[link.sample - 1]
    link.origin = source?.kind ?? 'unknown'
    if (source?.fromAttempt) link.reusedFromAttempt = source.fromAttempt
    link.status = !trial?.candidate ? 'missing' : link.origin === 'unknown' ? 'uncertain'
      : isUngradedTrial(trial) ? 'observed' : effectiveStatus(trial, 'candidate') ?? 'uncertain'
    if (link.status === 'pass') passed++
    else if (link.status === 'fail') failed++
    else if (link.status === 'observed') observed++
    else continue
    completed.set(link.caseId, (completed.get(link.caseId) ?? 0) + 1)
  }
  for (const item of cases) {
    const missing = item.samples - (completed.get(item.caseId) ?? 0)
    if (missing) item.gap ??= missing + ' 次缺测或尚未核实。' + (delivery.install !== 'pass'
      ? '安装未完成。' : interruption ?? '请查看本次执行与判分记录。')
  }
  const missing = replay.requested - observed - passed - failed
  return {
    status: failed ? 'fail' : missing || observed ? 'uncertain' : 'pass',
    reason: '装后业务实测共安排 ' + replay.requested + ' 次，通过 ' + passed + ' 次，失败 ' + failed +
      ' 次，仅观察 ' + observed + ' 次，缺测或未核实 ' + missing + ' 次。已核实来源中，新作答 ' + replay.fresh +
      ' 次，沿用结果 ' + replay.reusedGrades + ' 次，沿用答卷判分 ' + replay.regraded + ' 次。',
  }
}

export function beginDelivery(run: Run, summary: DeliverySummary, runtime: Runtime, root: string) {
  const history = priorAttempts(run.delivery)
  const { conclusion, checked, passed, limitations } = summary
  const delivery: Delivery = {
    status: 'running', startedAt: Date.now(), business: installationScope(run),
    candidate: run.selectedAttempt, configuration: digest(run.skills!.map(deployedComponentDigest)),
    assessment: { conclusion, checked, passed, limitations: [...limitations] },
    ...(history.length && { history }),
  }
  run.delivery = delivery
  const evidence = failedSamples(delivery)
  if (evidence.length) delivery.counterevidence = evidence
  return async ({ signal, harnessBin, verify, authorize, trialAccess, prepare, ask, evaluate, log }: Context) => {
    let measured: Verdict | undefined
    let interruption: string | undefined
    async function smoke(skills: Skill[], installed?: InstalledProject): Promise<Verdict> {
      const trials: Comparison[] = []
      const used = new Set<string>()
      delivery.trials = trials
      delivery.trialLinks = []
      for (const item of delivery.business!.cases) {
        signal.throwIfAborted()
        const sample = installationCase(run, item.caseId)
        if (!sample) {
          item.gap = '无法核实本版案例、材料或当前判据，未派发。'
          continue
        }
        for (let repetition = 1; repetition <= item.samples; repetition++) {
          signal.throwIfAborted()
          authorize?.()
          if (trialAccess && !trialAccess(sample)) {
            item.gap = '案例材料权限不可用，未派发剩余作答。'
            break
          }
          const number = trials.length + 1
          const trial: Comparison = {
            caseId: item.caseId, kind: sample.kind, source: sample.source, check: sample.check,
            publicCase: sample.publicCase, sample: sample.sample, observeOnly: sample.observeOnly,
            materialGroupId: sample.materialGroupId, sourceRunId: sample.sourceRunId,
            grading: sample.grading, review: sample.review,
          }
          trials.push(trial)
          delivery.trial ??= trial
          const link: NonNullable<Delivery['trialLinks']>[number] = {
            sample: number, caseId: item.caseId, repetition,
            originalExecutionId: sample.executionIds?.candidate,
          }
          delivery.trialLinks.push(link)
          if (!trial.grading && !isUngradedTrial(trial)) await prepare?.(trial)
          signal.throwIfAborted()
          authorize?.()
          if (trialAccess && !trialAccess(trial)) {
            item.gap = '案例材料权限已失效，未派发剩余作答。'
            break
          }
          const previous = priorTrial(run, runtime, trial, number, skills, used, root)
          if (previous) {
            const { candidate, candidateVerdict, executionIds, reusedExecutions } = previous.row
            Object.assign(trial, { candidate, candidateVerdict, executionIds, reusedExecutions })
            if (candidateVerdict) {
              ;(delivery.reused ??= []).push({ sample: number, from: previous.from })
              log('沿用第 ' + previous.from + ' 次安装的业务结果，实测序号 ' + number)
              continue
            }
          }
          log('装后业务实测「' + sample.check.label + '」' + repetition + '/' + item.samples)
          await ask(trial, 'candidate', skills, installed)
          await evaluate(trial, ['candidate'])
        }
      }
      measured = businessResult(run, delivery)
      return measured
    }
    try {
      signal.throwIfAborted()
      reconcileInstallations(run, root)
      delivery.environmentSha256 = digest([
        environmentDigest(run, runtime), run.modelRoute, run.planner, run.plannerThinkingLevel,
        ...(run.grader ? [run.grader, run.graderThinkingLevel] : []),
      ])
      const registered = run.deliveryProbes?.filter(b => b.candidate === run.selectedAttempt) ?? []
      const requiredEntries = selectedEntries(run)
      const report = deliveryReport(run.harness ?? 'codex', run.harnessVersion, run.skills!, registered, requiredEntries)
      delivery.report = report
      if (delivery.business) report.task = check('uncertain', '装后业务实测待执行。')
      const nativeProbes = Boolean(runtime.binaries && harnessBin)
      const probes = nativeProbes
        ? deliveryInstallProbes(run, report, { model: runtime.planner, actorKey: runtime.actor.apiKey, signal, trialAccess }) : []
      requireBindings(report, registered, probes)
      // A previous trial can have the same component bytes and another runtime.
      // Only receipts of the selected answers constrain this delivery.
      const selected = new Set(run.comparisons?.map(row => row.executionIds?.candidate))
      const expectedDependencies = (run.executionHistory ?? []).flatMap(entry =>
        selected.has(entry.id) && entry.side === 'candidate' && entry.dependencies &&
        (entry.status === 'completed' || entry.status === 'reused') ? [entry.dependencies.sha256] : [])
      const archive = await deliverBundle(run.skills!, run.harnessVersion, signal, verify, {
        ...collectDeliveryDetails(delivery.diagnostics = {}, runtime.actor.apiKey, runtime.planner.apiKey),
        taskEnvironments: deliveryEnvironments(run),
        report, requiredEntries, expectedDependencies, nativeProbes, probes, authorize,
        executions: () => delivery.trials?.flatMap((row, trial) => {
          const link = delivery.trialLinks?.[trial]
          if (!link?.origin || link.origin === 'unknown' || !link.reinstallExecutionId ||
              link.reinstallExecutionId !== row.executionIds?.candidate) return []
          return row.candidate?.executions?.map(call => ({ ...call, trial })) ?? []
        }),
        harness: run.harness, harnessBin,
        checkedLauncher: () => launcherFor(runtime, run.harness ?? 'codex', run.harnessVersion),
        onBundle(archiveSha256) {
          delivery.archiveSha256 = archiveSha256
        },
        smoke: delivery.business ? smoke : undefined,
        onCheck(step, status) {
          delivery[step] = status
          if (step === 'smoke') {
            if (measured) {
              report.task.detail = measured.reason
              log(report.task.detail)
            }
            return
          }
          const name = { install: '安装识别', remove: '卸载核对' }[step]
          log(name + { pass: '通过', fail: '失败', uncertain: '未确认' }[status])
        },
      })
      delivery.status = deliveryVerified(report) ? 'ready' : 'unverified'
      return archive
    } catch (error) {
      const interrupted = signal.aborted || error instanceof EnvironmentPending || error instanceof ActorUnavailable
      interruption = signal.aborted ? '执行被中断。' : error instanceof EnvironmentPending ? '任务环境仍有未确认的操作。'
        : error instanceof ActorUnavailable ? '答题服务不可用。' : '执行或核验未完成，请核对交付记录。'
      delivery.status = interrupted ? 'interrupted' : 'failed'
      if (!interrupted && delivery.report && !delivery.report.archiveSha256)
        delivery.report.build = check('fail', '构建失败，请核对组件和依赖。')
      throw error
    } finally {
      delivery.endedAt = Date.now()
      if (delivery.business) {
        const result = measured ?? businessResult(run, delivery, interruption)
        delivery.smoke = result.status
        if (delivery.report) delivery.report.task = check(result.status, result.reason)
      }
      const failures = failedSamples(delivery)
      if (failures.length) delivery.counterevidence = failures
    }
  }
}
