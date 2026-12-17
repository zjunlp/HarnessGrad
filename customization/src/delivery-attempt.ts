import { verifySubmission } from './sealed-submission.ts'
import type { Comparison, Run, Skill, Verdict } from '../contract.ts'
import type { Runtime } from './config.ts'
import type { Delivery, DeliveryAttempt } from './delivery-contract.ts'
import { effectiveStatus } from './assessment-score.ts'
import { componentDigest } from './components.ts'
import { deliverBundle, type Reinstall } from './delivery.ts'
import { digest, environmentDigest, execution, matchingAnswer } from './execution.ts'
import { deliveryReport, check } from './delivery-report.ts'
import { launcherFor } from './answer-runtimes.ts'

type Summary = {
  decision: 'review' | 'recommend'
  conclusion: string
  limitations: string[]
  checked: number
  passed: number
}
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
  const { history = [], trial, trials, assessment, ...attempt } = previous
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

export function beginDelivery(run: Run, summary: Summary, runtime: Runtime, root: string) {
  const history = priorAttempts(run.delivery)
  const delivery: Delivery = {
    startedAt: Date.now(),
    environmentSha256: digest([environmentDigest(run, runtime), run.modelRoute, run.planner, run.plannerThinkingLevel]),
    assessment: { decision: summary.decision, conclusion: summary.conclusion },
    ...(history.length && { history }),
  }
  run.delivery = delivery
  // A real failed observation remains relevant even when a later attempt
  // passes. Installation errors and absent model replies are not verdicts.
  if (history.some((attempt) => attempt.trials?.some((row) => effectiveStatus(row, 'candidate') === 'fail'))) {
    const warning = '重装复测曾有未通过的案例，请核对历次答卷后再决定是否采用。'
    summary.limitations.push(warning)
    summary.conclusion = summary.decision === 'review' ? summary.conclusion + warning : warning
    summary.decision = 'review'
  }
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
    const report = deliveryReport(run.harness ?? 'codex', run.harnessVersion, run.skills!)
    delivery.report = report
    // The automated path has no operator-approved examples for individual
    // tools. Public task passes and successful exits alone cannot certify them.
    if (report.entries.length) {
      const warning = '工具输出尚未独立验证，请用公开输入和预期结果复验后再决定是否采用。'
      summary.limitations.push(warning)
      summary.conclusion = summary.decision === 'review' ? summary.conclusion + warning : warning
      summary.decision = 'review'
    }
    const components = digest(run.skills!.map(componentDigest))
    const expectedDependencies = (run.executionHistory ?? []).flatMap(entry =>
      entry.components === components && entry.side === 'candidate' && entry.dependencies &&
      (entry.status === 'completed' || entry.status === 'reused') ? [entry.dependencies.sha256] : [])
    try {
      return await deliverBundle(run.skills!, run.harnessVersion, signal, verify, {
        report, expectedDependencies, nativeProbes: Boolean(runtime.binaries && harnessBin),
        executions: () => delivery.trials?.flatMap(row => row.candidate?.executions ?? []),
        harness: run.harness, harnessBin, policy: run.policy, ...summary,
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
    } catch (error) {
      if (!signal.aborted && !report.archiveSha256) report.build = check('fail', '构建失败，请核对组件和依赖。')
      throw error
    } finally {
      delivery.endedAt = Date.now()
      if (delivery.trials && !delivery.smoke) delivery.smoke = 'uncertain'
    }
  }
}
