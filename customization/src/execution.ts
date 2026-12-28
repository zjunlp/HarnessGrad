import { checkPins } from './dependency-pins.ts'
import { accessSync, constants, realpathSync } from 'node:fs'
import { launcherFor } from './answer-runtimes.ts'
import { fixedFileDigest, fixedNativeDigest } from './fixed-runtime.ts'
import { actorWire } from './harness.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import type { ExecutionReuseConditions } from './material-groups.ts'
import type { Execution } from './project-contract.ts'
import type { Runtime } from './config.ts'
import { DependencyError, matchesVersion, resolveDependencies } from './dependency-runtime.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { deployedComponentDigest } from './components.ts'
import { openCollection, replyMode } from './file-contract.ts'
import { publicFiles, filePrompt, visibleFiles } from './file-task.ts'
import { serviceInput } from './service-contract.ts'
import { planEnvironment, type EnvironmentPlan } from './environments/catalog.ts'
import { taskBrowserStatus } from './environments/task-browser.ts'
import { comparisonGroupId, isSnapshotArchived, resolveComparisonSource, type AuthorityRecords } from './controls.ts'

export function digest(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, item) =>
        !item || typeof item !== 'object' || Array.isArray(item)
          ? item
          : Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((k) => [k, item[k]]),
            ),
      ),
    )
    .digest('hex')
}

export function taskInput(check: Comparison['check']) {
  const files = publicFiles(check)
  const service = check.fileTask?.service
  return digest([filePrompt(check.prompt, files), visibleFiles(files), ...(service ? [serviceInput(service)] : []),
    ...(check.fileTask?.environment ? [check.fileTask.environment] : [])])
}

// A row is attached before dispatch. During development only its owning
// attempt identifies the candidate. The fixed run owns later review rows.
export function executionTarget(run: Run, row: Comparison, side?: Execution['side']) {
  const observation = run.publicObservations?.find(item => item === row)
  if (observation) return { candidate: observation.candidateNo, repeat: observation.repeatOf?.ordinal }
  const owns = (item: Comparison) => item === row || item.repetitions?.includes(row)
  const owner = run.attempts?.findIndex(attempt => attempt.comparisons?.some(owns)) ?? -1
  const parent = (owner < 0 ? run.comparisons : run.attempts![owner].comparisons)?.find(owns)
  const ordinal = (parent?.repetitions?.indexOf(row) ?? -1) + 1
  const candidate = side === 'original' ? 0 : owner >= 0 ? owner + 1 : run.selectedAttempt ?? 0
  const index = run.comparisons?.findIndex(item => item === parent || item === row ||
    (item.publicCase && item.publicCase.id === row.publicCase?.id)) ?? -1
  return { candidate, ...(index >= 0 && { caseNo: index + 1 }), ...(ordinal && { repeat: ordinal }) }
}

export function publicTrialBinding(run: Run, row: Comparison, side: Execution['side'], candidate: number) {
  const version = candidate ? run.attempts?.[candidate - 1]?.id : run.variant ? run.parentId : run.baselineId
  return digest([run.id, row.publicCase, row.source, row.caseId, side, candidate, version])
}

export function browserDigest() {
  const status = taskBrowserStatus()
  if (!status.available || !status.executable || !status.driver)
    throw new ActorUnavailable(new Error(status.reason ?? '浏览器不可用。'))
  return digest([status.driver, installation(status.executable)])
}

export function installationBinding(run: Run, attempt: number, sample: number, row: Comparison) {
  const delivery = run.delivery
  if (!delivery?.archiveSha256 || !delivery.environmentSha256) return
  return digest([attempt, sample, delivery.archiveSha256, delivery.environmentSha256, row.source,
    row.check, row.review?.controls, row.grading?.version, row.publicCase,
    row.caseId ?? row.publicCase?.id ?? row.sample?.id, row.materialGroupId, row.sourceRunId])
}

export function executionReuseConditions(spec: {
  inputDigest?: string
  environmentDigest?: string
  componentsDigest?: string
  harness?: string
  harnessVersion?: string
  model?: string
  note?: string
}): ExecutionReuseConditions {
  return {
    ...(spec.inputDigest && { inputDigest: spec.inputDigest }),
    ...(spec.environmentDigest && { environmentDigest: spec.environmentDigest }),
    ...(spec.componentsDigest && { componentsDigest: spec.componentsDigest }),
    ...(spec.harness && { harness: spec.harness }),
    ...(spec.harnessVersion && { harnessVersion: spec.harnessVersion }),
    ...(spec.model && { model: spec.model }),
    ...(spec.note && { note: spec.note }),
  }
}

// Compute from the recorded inputs, without resolving today's installations.
// The daily collection contract affects execution identity but stays hidden from the actor.
export function executionVersion(
  check: Comparison['check'], state: Pick<Execution, 'input' | 'environment' | 'components' | 'dependencies' | 'taskEnvironment'>,
  browserEnvironment?: string,
) {
  const { input, environment, components, dependencies, taskEnvironment } = state
  if (!dependencies) return digest(['dependency-check@1', input, environment, components])
  // An open collector reads the same workspace regardless of which saved
  // paths a later judge inspects. Fixed daily paths stay private but binding.
  const files = check.fileTask
  const collection = files && openCollection(files) ? ['open'] :
    files?.actorView === 'daily' ? [digest(['collection', publicFiles(check)?.outputs, replyMode(files), files.encodings])] : []
  const service = check.fileTask?.service
  const workspace = check.fileTask?.environment ? 'task-composition@1' : service?.browser ? 'workspace-browser@1' : service ? 'workspace-service@1' : 'workspace@1'
  return digest([workspace, input, environment, components, dependencies.sha256, ...collection,
    ...(service?.browser ? [browserEnvironment] : []), ...(taskEnvironment ? [taskEnvironment] : [])])
}

// User-specified development cases can each have their own locked environment.
// Generated probes remain confined to the main task's environment.
export function taskEnvironmentLock(run: Run, row: Comparison) {
  const profile = row.check.fileTask?.environment
  if (!profile || (row.kind === 'development' && row.source === 'agent' && profile !== run.fileTask?.environment))
    return
  return run.taskEnvironments?.[profile]
}

// Keep execution, evaluation and provenance identities separate. The visible
// task has no reference output. Component order can affect project instructions.
export function prepareExecution(
  run: Run,
  runtime: Runtime,
  row: Comparison,
  side: Execution['side'],
  skills: Skill[],
): { ticket: Execution; plan?: EnvironmentPlan; error?: DependencyError | ActorUnavailable } {
  const at = Date.now()
  const input = taskInput(row.check)
  const components = digest(skills.map(deployedComponentDigest))
  const environment = environmentDigest(run, runtime)
  const service = row.check.fileTask?.service
  const profile = row.check.fileTask?.environment
  let plan: EnvironmentPlan | undefined
  let dependencies: Execution['dependencies']
  let error: DependencyError | ActorUnavailable | undefined
  try {
    if (profile) {
      const expected = taskEnvironmentLock(run, row)
      if (!expected) throw new ActorUnavailable(new Error('本次任务未授权所选环境。'))
      plan = planEnvironment(profile)
      if (plan.digest !== expected)
        throw new ActorUnavailable(new Error('任务环境与本次运行开始时不一致，请恢复原配置或新建运行。'))
    }
    if (service?.browser) {
      const browser = browserDigest()
      if (run.browserEnvironment && browser !== run.browserEnvironment)
        throw new ActorUnavailable(new Error('浏览器或驱动已变化，请恢复原安装，或另开一次运行。'))
      run.browserEnvironment = browser
    }
    const lock = resolveDependencies(skills)
    checkPins(skills, lock)
    if (run.reuseDependencies?.[side] && run.reuseDependencies[side] !== lock.sha256)
      throw new ActorUnavailable(new Error('复用组件的运行依赖已变化，请恢复原安装与包版本。'))
    for (const skill of skills) {
      const specs = new Set(skill.dependencies?.python)
      if (skill.runtime?.python) specs.add(skill.runtime.python)
      for (const spec of specs)
        if (!lock.python || !matchesVersion(lock.python.version, spec))
          throw new DependencyError(skill.name + ' 需要 Python ' + spec + '，答题环境为 ' + (lock.python?.version ?? '未知') + '。')
    }
    dependencies = lock
  } catch (cause) {
    // A rejected requirement belongs to the tested version. A missing or
    // unreadable operator store must stop the run without charging a model.
    error = cause instanceof DependencyError || cause instanceof ActorUnavailable
      ? cause : new ActorUnavailable(cause instanceof Error ? cause : new Error('无法核对运行依赖。'))
  }
  const ticket: Execution = {
    id: randomUUID(),
    at,
    task: row.check.label,
    side,
    input,
    environment,
    components,
    ...(dependencies && { dependencies }),
    ...(plan && { taskEnvironment: plan.digest }),
    version: executionVersion(row.check, { input, environment, components, dependencies, taskEnvironment: plan?.digest }, run.browserEnvironment),
    grading: row.grading?.version,
    revision: run.conversation?.revision ?? 1,
    status: error ? 'failed' : 'running',
    scope: run.phase === 'packaging' ? 'installation' : row.kind,
  }
  if (ticket.scope === 'development' && row.publicCase) {
    const { candidate, repeat } = executionTarget(run, row, side)
    ticket.publicTrial = { candidate, ...(repeat && { repeat }), binding: publicTrialBinding(run, row, side, candidate) }
  }
  if (ticket.scope === 'installation' && run.delivery?.trials) {
    const sample = run.delivery.trials.indexOf(row) + 1
    const binding = sample && installationBinding(run, (run.delivery.history?.length ?? 0) + 1, sample, row)
    if (binding) ticket.installation = { binding }
  }
  if (error) {
    ticket.endedAt = Date.now()
    ticket.failureOrigin = error instanceof DependencyError ? 'candidate' : 'platform'
  }
  return { ticket, error, ...(plan && { plan }) }
}

// Existing verification and cache callers require a complete executable
// identity. Only the dispatcher may journal a failed preflight ticket.
export function execution(...args: Parameters<typeof prepareExecution>): Execution {
  const { ticket, error } = prepareExecution(...args)
  if (error) throw error
  return ticket
}

// A successful retry gets a real dependency lock for the first time. Match
// its failed preflight by the same visible task, components and platform.
export function retriesExecution(saved: Execution | undefined, ticket: Execution) {
  return !!saved && saved.side === ticket.side && saved.scope === ticket.scope && saved.status === 'failed' &&
    (saved.version === ticket.version ||
      saved.version === digest(['dependency-check@1', ticket.input, ticket.environment, ticket.components]))
}

export function matchingAnswer(receipt: Execution | undefined, actual: Execution, answer?: Answer) {
  return receipt?.publicTrial?.binding === actual.publicTrial?.binding &&
    receipt?.publicTrial?.repeat === actual.publicTrial?.repeat &&
    receipt?.publicTrial?.candidate === actual.publicTrial?.candidate &&
    matchingSubmission(receipt, actual, answer)
}

export function matchingSubmission(receipt: Execution | undefined, actual: Execution, answer?: Answer) {
  return (
    !!receipt &&
    !!answer &&
    actual.status !== 'failed' &&
    (receipt.status === 'completed' || receipt.status === 'reused') &&
    receipt.scope === actual.scope &&
    receipt.side === actual.side &&
    receipt.taskEnvironment === actual.taskEnvironment &&
    receipt.environment === actual.environment &&
    receipt.input === actual.input &&
    receipt.components === actual.components &&
    (!receipt.receipt || (receipt.receipt.complete && receipt.receipt.version === actual.version)) &&
    receipt.dependencies?.sha256 === actual.dependencies?.sha256 &&
    receipt.version === actual.version &&
    receipt.answerDigest === digest(answer)
  )
}

// Explicit replays and deployment checks must execute, even with identical
// inputs. Never lift a holdout, incomplete submission or ambiguous repeat
// into development, or reuse old answers as evidence of new tool execution.
export function priorSubmission(
  run: Run,
  previous: Run | undefined,
  row: Comparison,
  current: Execution,
  records?: AuthorityRecords,
): { id: string; runId: string; answer: Answer; conditions: ExecutionReuseConditions } | undefined {
  if (
    !previous ||
    isSnapshotArchived(previous) ||
    !run.projectId ||
    previous.projectId !== run.projectId ||
    previous.id !== run.parentId ||
    (previous.executionEnvironment !== undefined && previous.executionEnvironment !== current.environment) ||
    run.variant ||
    current.scope !== 'development' ||
    // External sites and simulators must be exercised in the new run.
    current.taskEnvironment ||
    row.kind !== 'development' ||
    row.check.scoring?.criteria.some((c) => c.trace)
  )
    return
  const revised =
    previous.conversation && run.conversation
      ? previous.conversation.revision !== run.conversation.revision
      : previous.goal !== run.goal ||
        previous.reference !== run.reference ||
        previous.expected !== run.expected ||
        previous.trialMode !== run.trialMode ||
        previous.exact !== run.exact ||
        digest([previous.scoring, previous.fileTask]) !== digest([run.scoring, run.fileTask])
  if (!revised) return
  const rows = [
    ...(previous.comparisons ?? []),
    ...(previous.attempts ?? []).flatMap((a) => a.comparisons ?? []),
  ]
  const target = resolveComparisonSource(run, row, records)
  if (!target.usable || target.snapshotArchived) return
  // A sample keeps its original ID if the public example number moves.
  const identity = (item: Comparison) =>
    item.sample?.groupId === item.materialGroupId ? item.sample?.id ?? item.caseId : item.caseId
  const caseId = identity(row)
  const submissions = new Map<string, { id: string; runId: string; answer: Answer }>()
  for (const item of rows) {
    if (item.kind !== 'development' || item.error || row.source !== item.source ||
        comparisonGroupId(item) !== comparisonGroupId(row) ||
        identity(item) !== caseId) continue
    const access = resolveComparisonSource(previous, item, records)
    if (!access.usable || access.snapshotArchived) continue
    const execId = item.executionIds?.[current.side]
    if (!execId) continue
    const reuse = item.reusedExecutions?.[current.side]
    const sourceRun: Run | undefined =
      reuse && reuse.executionId === execId && reuse.sourceRunId !== previous.id
        ? records?.get?.(reuse.sourceRunId, run.projectId)
        : previous
    if (!sourceRun || sourceRun.projectId !== run.projectId || isSnapshotArchived(sourceRun)) continue
    const receipt = sourceRun.executionHistory?.find((e) => e.id === execId)
    const answer = item[current.side]
    if (!answer || !receipt?.receipt?.complete || !matchingSubmission(receipt, current, answer)) continue
    submissions.set(receipt.id, { id: receipt.id, runId: sourceRun.id, answer })
  }
  if (submissions.size === 1) {
    const match = [...submissions.values()][0]!
    return {
      ...match,
      conditions: executionReuseConditions({
        inputDigest: current.input,
        environmentDigest: current.environment,
        componentsDigest: current.components,
        harness: run.harness ?? 'codex',
        harnessVersion: run.harnessVersion,
        model: run.actor,
      }),
    }
  }
}

export function recoverInterrupted(run: Run) {
  // The installer can finish before publishing the ZIP and terminal state
  // in the same transaction. Keep its successful trials and earlier failures.
  if (run.phase === 'packaging' && run.stage !== 'ready' && run.delivery &&
      (run.delivery.status === 'running' || run.delivery.status === 'ready' || run.delivery.status === 'unverified')) {
    run.delivery.status = 'interrupted'
    run.delivery.error = '服务重启中断了交付，已保留验收和重装记录。'
    run.nextAction = !run.resumable
      ? { action: 'finish', owner: 'service', reason: '交付已中止。' }
      : { action: 'repair_execution', owner: 'service', reason: '保留验收结论，恢复时只重试交付。' }
  }
  interruptOpenExecutions(run, Date.now(), '服务中断，未收到终态。继续时未确认的外部请求可能再次计费。')
}

export function interruptOpenExecutions(run: Run, at: number, reason: string) {
  for (const receipt of run.executionHistory ?? [])
    if (receipt.status === 'running') {
      receipt.status = 'interrupted'
      receipt.reason = reason
      receipt.endedAt = at
    }
}

// Byte-identical installations at different physical locations need separate
// measurements. Only the aggregate hash goes into the receipt.
function installation(file: string, content = fixedFileDigest(file)) {
  accessSync(file, constants.X_OK)
  return [realpathSync.native(file), content]
}

// Dispatch and receipt generation must agree even for direct engine callers.
export function answerModel(run: Run, runtime: Runtime) {
  const harness = run.harness ?? 'codex'
  const wireApi = actorWire(harness, run.actorWireApi)
  const available = runtime.status?.harnesses?.find(item => item.id === harness)?.wireApis
  if ((runtime.actor.wireApi !== undefined && runtime.actor.wireApi !== wireApi) ||
      (available && !available.includes(wireApi)))
    throw new Error('答题协议与锁定的执行环境不一致。')
  return { ...runtime.actor, wireApi }
}

export function environmentDigest(run: Run, runtime: Runtime) {
  const harness = run.harness ?? 'codex'
  const { baseUrl, model, thinkingLevel, wireApi: wire } = answerModel(run, runtime)
  const executable = runtime.binaries?.[harness].get(run.harnessVersion)
  if (!executable && (runtime.binaries || run.mode === 'live')) throw new Error('答题底座不可用。')
  const launcher = launcherFor(runtime, harness, run.harnessVersion)
  const environment = digest({
    format: 2,
    harness,
    version: run.harnessVersion,
    mode: run.mode,
    model,
    baseUrl,
    thinkingLevel: thinkingLevel ?? run.actorThinkingLevel ?? 'default',
    wire,
    platform: process.platform,
    arch: process.arch,
    node: [process.versions.node, installation(process.execPath)],
    executable: executable && installation(executable, fixedNativeDigest(harness, executable)),
    isolation: launcher && installation(launcher),
    python: installation('/usr/bin/python3'),
  })
  if (run.executionEnvironment !== undefined && run.executionEnvironment !== environment)
    throw new Error('答题环境已变化，请恢复原安装位置、底座和隔离工具，或另开一次运行。')
  return environment
}

// Never upgrade a metadata-only receipt by inferring its identity from the
// machine doing the recovery. Leave past answers and grades intact.
export function lockEnvironment(run: Run, runtime: Runtime) {
  const environment = environmentDigest(run, runtime)
  if (
    run.executionHistory?.some(
      (e) => (e.status === 'completed' || e.status === 'reused') && e.environment !== environment,
    )
  )
    throw new Error('已有答卷与本次答题环境不一致，无法复用成绩。请另开一次运行。')
  run.executionEnvironment = environment
}
