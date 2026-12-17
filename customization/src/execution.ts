import { accessSync, constants, realpathSync } from 'node:fs'
import { launcherFor } from './answer-runtimes.ts'
import { fixedFileDigest, fixedNativeDigest } from './fixed-runtime.ts'
import { actorWire } from './harness.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import type { Execution } from './project-contract.ts'
import type { Runtime } from './config.ts'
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
export function execution(
  run: Run,
  runtime: Runtime,
  row: Comparison,
  side: Execution['side'],
  skills: Skill[],
): Execution {
  const files = publicFiles(row.check)
  const input = digest([filePrompt(row.check.prompt, files), files])
  const components = digest(skills.map(componentDigest))
  const environment = environmentDigest(run, runtime)
  return {
    id: randomUUID(),
    at: Date.now(),
    task: row.check.label,
    side,
    input,
    environment,
    components,
    version: digest([input, environment, components]),
    grading: row.grading?.version,
    revision: run.conversation?.revision ?? 1,
    status: 'running',
    scope: run.phase === 'packaging' ? 'installation' : row.kind,
  }
}

export function matchingAnswer(receipt: Execution | undefined, actual: Execution, answer?: Answer) {
  return (
    !!receipt &&
    !!answer &&
    (receipt.status === 'completed' || receipt.status === 'reused') &&
    receipt.scope === actual.scope &&
    receipt.side === actual.side &&
    receipt.environment === actual.environment &&
    receipt.input === actual.input &&
    receipt.components === actual.components &&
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

export function environmentDigest(run: Run, runtime: Runtime) {
  const harness = run.harness ?? 'codex'
  const { baseUrl, model, thinkingLevel } = runtime.actor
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
    wire: actorWire(harness),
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
