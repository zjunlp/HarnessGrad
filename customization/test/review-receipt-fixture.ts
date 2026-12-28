import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { Run, Skill } from '../contract.ts'
import { componentDigest } from '../src/components.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { digest, executionVersion, taskInput } from '../src/execution.ts'
import { publicFiles } from '../src/file-task.ts'
import type { Execution } from '../src/project-contract.ts'
import { bindTrial, publicRef } from './public-trial-fixture.ts'

// Simulate only the answer. Inspection still uses a real sealed workspace
// and the execution belonging to the selected version and issued case.
export async function sealReviewAnswers(t: TestContext, run: Run, baseline: Skill[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'review-receipt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const number = run.selectedAttempt ?? 0
  const side = number ? 'candidate' : 'original'
  if (number) run.skills ??= run.attempts?.[number - 1]?.skills ?? []
  const skills = number ? run.skills! : baseline
  for (const [index, row] of (run.comparisons ?? []).entries()) {
    if (!row[side]) continue
    if (row.kind === 'development') row.publicCase ??= publicRef(index + 1)
    const id = randomUUID()
    const { durationMs, ...body } = row[side]
    const ticket: Execution = {
      id, task: row.check.label, scope: row.kind, revision: 1, side, at: 1, status: 'completed',
      components: digest(skills.map(componentDigest)), environment: digest('fixture'),
      input: taskInput(row.check), version: '',
    }
    ticket.version = executionVersion(row.check, ticket)
    if (row.kind === 'development' && number && run.attempts?.[number - 1]) {
      ;(run.attempts[number - 1].comparisons ??= []).push(row)
      bindTrial(run, row, ticket, number)
    }
    const sealed = await runWorkspace({
      root, projectId: run.projectId ?? run.id, version: ticket.version, attemptId: id, operationId: id,
      prompt: row.check.prompt, files: publicFiles(row.check),
    }, async () => body)
    row[side] = { ...sealed.answer, durationMs }
    row.executionIds = { ...row.executionIds, [side]: id }
    ticket.receipt = sealed.receipt
    ticket.answerDigest = digest(row[side])
    ;(run.executionHistory ??= []).push(ticket)
  }
  return root
}
