import { runtimeManifest } from './environments/runtime-component.ts'
import { verifySubmission } from './sealed-submission.ts'
import type { Comparison, Run, Skill, Verdict } from '../contract.ts'
import type { Runtime } from './config.ts'
import type { Delivery, DeliveryAttempt, DeliverySummary } from './delivery-contract.ts'
import { EnvironmentPending } from './environments/protocol.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { effectiveStatus } from './assessment-score.ts'
import { componentDigest } from './components.ts'
import { deliverBundle, type DeliveryEnvironment, type Reinstall } from './delivery.ts'
import { digest, environmentDigest, execution, matchingAnswer } from './execution.ts'
import { deliveryReport, check } from './delivery-report.ts'
import { deliveryProbes } from './delivery-bindings.ts'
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
  const rows = trials ?? (trial ? [trial] : undefined)
  const reused = new Set(attempt.reused?.map(({ sample }) => sample))
  return [...history, { ...attempt, trials: rows?.filter((_, i) => !reused.has(i + 1)) }]
}

function priorTrial(run: Run, runtime: Runtime, sample: Comparison, skills: Skill[], used: Set<string>, root: string) {
  const delivery = run.delivery!
  const version = sample.grading?.version
  if (!version || sample.grading?.status !== 'validated' || !delivery.packageSha256) return
  const check = digest([sample.check, sample.review?.controls])
  const history = delivery.history ?? []
  for (let i = history.length - 1; i >= 0; i--) {
    const previous = history[i]!
    if (previous.packageSha256 !== delivery.packageSha256 ||
        previous.environmentSha256 !== delivery.environmentSha256 || previous.install !== 'pass') continue
    const row = previous.trials?.find((trial) =>
      trial.kind === 'development' && trial.source === sample.source && trial.grading?.version === version &&
      trial.grading.status === 'validated' && !used.has(trial.executionIds?.candidate ?? '') &&
      digest([trial.check, trial.review?.controls]) === check)
    if (!row) continue
    // Never reach past a failed or unverifiable observation to an older pass.
    if (row.error || !row.candidate || row.candidate.executions?.some(call => call.status === 'failed')) return
    const receipt = run.executionHistory?.find((e) => e.id === row.executionIds?.candidate)
    if (!receipt || receipt.grading !== version) return
    if (!matchingAnswer(receipt, execution(run, runtime, sample, 'candidate', skills), row.candidate)) return
    if (row.candidateVerdict &&
        (row.candidateVerdict.version !== version || effectiveStatus(row, 'candidate') !== 'pass')) return
    verifySubmission(root, run.projectId ?? run.id, receipt, row.candidate)
    used.add(receipt.id)
    return { row, from: i + 1 }
  }
}

// History excludes rows reused from earlier attempts. Recover their original
// one-based sample numbers so a later successful retry never hides a failure.
function failedSamples(delivery: Delivery) {
  const history = delivery.history ?? []
  const failures: NonNullable<Delivery['counterevidence']> = []
  for (const [i, attempt] of [...history, delivery].entries()) {
    const skipped = new Set(i < history.length ? attempt.reused?.map(item => item.sample) : [])
    let sample = 0
    const trials = attempt.trials ?? (i === history.length && delivery.trial ? [delivery.trial] : [])
    for (const row of trials) {
      sample++
      while (skipped.has(sample)) sample++
      if (row.candidate && !row.candidateVerdict?.ungraded && effectiveStatus(row, 'candidate') === 'fail')
        failures.push({ attempt: i + 1, sample })
    }
  }
  return failures
}

export function retryDeliverySummary(run: Run): DeliverySummary | undefined {
  const delivery = run.delivery
  const saved = delivery?.assessment
  if (run.phase !== 'packaging' || !run.skills?.length || !run.comparisons?.length ||
      !delivery?.status || !['running', 'interrupted', 'failed'].includes(delivery.status) ||
      !saved || !('checked' in saved) || !Number.isSafeInteger(saved.checked) ||
      !Number.isSafeInteger(saved.passed) || !Array.isArray(saved.limitations)) return
  const { decision, conclusion, limitations, checked, passed } = saved
  if (!['adopt', 'keep', 'no_selection', 'alternatives'].includes(decision) ||
      typeof conclusion !== 'string' || !limitations.every(item => typeof item === 'string') ||
      passed < 0 || checked < passed) return
  return { decision, conclusion, limitations: [...limitations], checked, passed }
}

export function applyDeliveryEvidence(run: Run, summary: DeliverySummary): DeliverySummary {
  if (!run.delivery || !failedSamples(run.delivery).length) return summary
  const warning = '重装后公开任务复测曾未通过，不能确认可安全采用，请核对历次复测结果。'
  const withdraw = summary.decision === 'adopt' || summary.decision === 'alternatives'
  return {
    ...summary,
    decision: withdraw ? 'no_selection' : summary.decision,
    conclusion: withdraw ? warning : summary.conclusion.includes(warning) ? summary.conclusion : summary.conclusion + warning,
    limitations: [...new Set([...summary.limitations, warning])],
  }
}

export function beginDelivery(run: Run, summary: DeliverySummary, runtime: Runtime, root: string) {
  const history = priorAttempts(run.delivery)
  const { decision, conclusion, checked, passed, limitations } = summary
  const delivery: Delivery = {
    status: 'running', startedAt: Date.now(),
    assessment: { decision, conclusion, checked, passed, limitations: [...limitations] },
    ...(history.length && { history }),
  }
  run.delivery = delivery
  const evidence = failedSamples(delivery)
  if (evidence.length) delivery.counterevidence = evidence
  return async ({ signal, harnessBin, verify, ask, evaluate, log }: Context) => {
    const samples = run.comparisons!.filter((row) =>
      (row.kind === 'development' || row.kind === 'ablation') && effectiveStatus(row, 'candidate') === 'pass')
    async function smoke(skills: Skill[]): Promise<Verdict> {
      const trials: Comparison[] = []
      const used = new Set<string>()
      delivery.trials = trials
      for (const [i, sample] of samples.entries()) {
        signal.throwIfAborted()
        const previous = priorTrial(run, runtime, sample, skills, used, root)
        const trial: Comparison = {
          kind: 'development', source: sample.source, check: sample.check,
          grading: sample.grading, review: sample.review,
          // If grading was interrupted, resume from the verified answer.
          candidate: previous?.row.candidate,
          executionIds: previous?.row.executionIds,
          candidateVerdict: previous?.row.candidateVerdict,
        }
        trials.push(trial)
        delivery.trial ??= trial
        if (previous && trial.candidateVerdict) {
          delivery.reused ??= []
          delivery.reused.push({ sample: i + 1, from: previous.from })
          log('复用第 ' + previous.from + ' 次重装时已通过的试用案例 ' + (i + 1))
          continue
        }
        log('重装后复测试用案例 ' + (i + 1) + '/' + samples.length + '「' + sample.check.label + '」')
        await ask(trial, 'candidate', skills)
        await evaluate(trial, ['candidate'])
        const result = trial.candidateVerdict
        if (!result || (result.status === 'pass' && effectiveStatus(trial, 'candidate') !== 'pass'))
          return { status: 'uncertain', reason: '复测成绩还无法确认。' }
        if (result.status !== 'pass') return result
      }
      return trials.at(-1)!.candidateVerdict!
    }
    try {
      signal.throwIfAborted()
      delivery.environmentSha256 = digest([environmentDigest(run, runtime), run.modelRoute, run.planner, run.plannerThinkingLevel])
      const report = deliveryReport(run.harness ?? 'codex', run.harnessVersion, run.skills!)
      delivery.report = report
      const nativeProbes = Boolean(runtime.binaries && harnessBin)
      const probes = nativeProbes
        ? deliveryProbes(run, report, { model: runtime.planner, actorKey: runtime.actor.apiKey, signal }) : []
      const components = digest(run.skills!.map(componentDigest))
      const expectedDependencies = (run.executionHistory ?? []).flatMap(entry =>
        entry.components === components && entry.side === 'candidate' && entry.dependencies &&
        (entry.status === 'completed' || entry.status === 'reused') ? [entry.dependencies.sha256] : [])
      const environments = new Map<string, DeliveryEnvironment>()
      for (const row of samples) {
        const profile = row.check.fileTask?.environment
        if (!profile) continue
        const evidence = row.candidate?.environment
        if (!evidence || evidence.id !== profile || evidence.digest !== run.taskEnvironments?.[profile])
          throw new Error('交付所需的任务环境与试用记录不符。')
        environments.set(profile, {
          id: profile, digest: evidence.digest, components: evidence.components.map(({ id, type }) => ({ id, type })),
          runtimes: runtimeManifest(evidence),
        })
      }
      const archive = await deliverBundle(run.skills!, run.harnessVersion, signal, verify, {
        taskEnvironments: [...environments.values()],
        report, expectedDependencies, nativeProbes, probes,
        executions: () => delivery.trials?.flatMap(row => row.candidate?.executions ?? []),
        harness: run.harness, harnessBin, policy: run.policy, ...applyDeliveryEvidence(run, summary),
        checkedLauncher: () => launcherFor(runtime, run.harness ?? 'codex', run.harnessVersion),
        onBundle(archiveSha256, packageSha256) {
          delivery.archiveSha256 = archiveSha256
          delivery.packageSha256 = packageSha256
        },
        smoke: samples.length ? smoke : undefined,
        onCheck(step, status) {
          delivery[step] = status
          const name = { install: '安装识别', smoke: '重装试用', remove: '卸载核对' }[step]
          log(name + { pass: '通过', fail: '失败', uncertain: '未确认' }[status])
        },
      })
      const checks = [report.task, report.tools, report.terminal, report.permissions, report.remove]
      delivery.status = checks.some(item => item.status === 'uncertain') ? 'unverified' : 'ready'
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
