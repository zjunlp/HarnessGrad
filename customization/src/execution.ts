import { statSync } from 'node:fs'
import { answerLauncher } from './answer-runtimes.ts'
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

// Local installation changes invalidate reuse even when the version label
// stays the same. File metadata is a change detector, not a trust signature.
function installation(file?: string) {
  if (!file) return
  try {
    const { dev, ino, mtimeNs, size } = statSync(file, { bigint: true })
    return [file, ...[dev, ino, mtimeNs, size].map(String)]
  } catch {
    return [file, 'missing']
  }
}

export function environmentDigest(run: Run, runtime: Runtime) {
  const harness = run.harness ?? 'codex'
  const { baseUrl, model, thinkingLevel } = runtime.actor
  const executable = runtime.binaries?.[harness].get(run.harnessVersion)
  return digest({
    format: 1,
    harness,
    version: run.harnessVersion,
    mode: run.mode,
    model,
    baseUrl,
    thinkingLevel,
    wire: actorWire(harness),
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    executable: installation(executable),
    isolation: installation(executable ? answerLauncher(harness, executable) : process.env.HG_BWRAP_BIN),
    python: installation('/usr/bin/python3'),
  })
}
