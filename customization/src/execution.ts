import { accessSync, constants, realpathSync } from 'node:fs'
import { launcherFor } from './answer-runtimes.ts'
import { fixedFileDigest, fixedNativeDigest } from './fixed-runtime.ts'
import { actorWire } from './harness.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import type { Runtime } from './config.ts'
import { DependencyError, matchesVersion, resolveDependencies, skillPackages } from './dependency-runtime.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { componentDigest } from './components.ts'
import { publicFiles, filePrompt } from './file-task.ts'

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

// Keep execution, evaluation and provenance identities separate. The visible
// task has no reference output. Component order can affect project instructions.
export function prepareExecution(
  run: Run,
  runtime: Runtime,
  row: Comparison,
  side: Execution['side'],
  skills: Skill[],
): { ticket: Execution; error?: DependencyError | ActorUnavailable } {
  const at = Date.now()
  const files = publicFiles(row.check)
  const input = digest([filePrompt(row.check.prompt, files), files])
  const components = digest(skills.map(componentDigest))
  const environment = environmentDigest(run, runtime)
  let dependencies: Execution['dependencies']
  let error: DependencyError | ActorUnavailable | undefined
  try {
    // No configured store is the ordinary standard-library-only platform.
    // A configured store that disappeared instead needs operator attention.
    if (!process.env.HG_CUSTOMIZATION_SKILL_PACKAGES?.trim()) {
      const external = skills.find(skill => skillPackages(skill).length)
      if (external) throw new DependencyError(external.name + ' 需要 ' + skillPackages(external).join('、') +
        '，当前答题环境仅提供 Python 标准库。')
    }
    const lock = resolveDependencies(skills)
    for (const skill of skills) {
      const specs = new Set(skill.dependencies?.python)
      if (skill.runtime?.python) specs.add(skill.runtime.python)
      for (const spec of specs)
        if (!matchesVersion(lock.python.version, spec))
          throw new DependencyError(skill.name + ' 需要 Python ' + spec + '，答题环境为 ' + lock.python.version + '。')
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
    version: dependencies
      ? digest(['workspace@1', input, environment, components, dependencies.sha256])
      : digest(['dependency-check@1', input, environment, components]),
    grading: row.grading?.version,
    revision: run.conversation?.revision ?? 1,
    status: error ? 'failed' : 'running',
    scope: run.phase === 'packaging' ? 'installation' : row.kind,
  }
  if (error) {
    ticket.endedAt = Date.now()
    ticket.failureOrigin = error instanceof DependencyError ? 'candidate' : 'platform'
  }
  return { ticket, error }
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
  return (
    !!receipt &&
    !!answer &&
    actual.status !== 'failed' &&
    (receipt.status === 'completed' || receipt.status === 'reused') &&
    receipt.scope === actual.scope &&
    receipt.side === actual.side &&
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
export function priorSubmission(run: Run, previous: Run | undefined, row: Comparison, current: Execution) {
  if (
    !previous ||
    !run.projectId ||
    previous.projectId !== run.projectId ||
    previous.id !== run.parentId ||
    (previous.executionEnvironment !== undefined && previous.executionEnvironment !== current.environment) ||
    run.omitSkill ||
    run.variant ||
    current.scope !== 'development' ||
    row.check.scoring?.criteria.some((c) => c.trace)
  )
    return
  const revised =
    previous.conversation && run.conversation
      ? previous.conversation.revision !== run.conversation.revision
      : previous.goal !== run.goal ||
        previous.reference !== run.reference ||
        previous.expected !== run.expected ||
        previous.policy !== run.policy ||
        previous.exact !== run.exact ||
        digest([previous.scoring, previous.fileTask]) !== digest([run.scoring, run.fileTask])
  if (!revised) return
  const rows = [
    ...(previous.comparisons ?? []),
    ...(previous.attempts ?? []).flatMap((a) => a.comparisons ?? []),
  ]
  const submissions = new Map<string, { id: string; answer: Answer }>()
  for (const item of rows) {
    if (item.kind !== 'development' || item.error) continue
    const receipt = previous.executionHistory?.find((e) => e.id === item.executionIds?.[current.side])
    const answer = item[current.side]
    if (!answer || !receipt || !matchingAnswer(receipt, current, answer)) continue
    submissions.set(receipt.id, { id: receipt.id, answer })
  }
  if (submissions.size === 1) return [...submissions.values()][0]
}

export function recoverInterrupted(run: Run) {
  for (const receipt of run.executionHistory ?? [])
    if (receipt.status === 'running') {
      receipt.status = 'interrupted'
      receipt.reason = '服务中断，未收到终态。继续时未确认的外部请求可能再次计费。'
      receipt.endedAt = Date.now()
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
  const wireApi = actorWire(run.harness ?? 'codex', run.actorWireApi)
  if (runtime.actor.wireApi !== undefined && runtime.actor.wireApi !== wireApi)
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
