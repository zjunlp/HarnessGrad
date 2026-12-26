import assert from 'node:assert/strict'
import type { Answer } from '../contract.ts'
import { observedTools } from '../src/field/observed-tools.ts'
import type { ActorInput } from '../src/actor.ts'
import type { ExecutionTrace } from '../src/diagnosis-contract.ts'

export const failingCommand = 'python3 /work/.agents/skills/zone-check/scripts/zone.py private-argument'

export async function checkTrace(input: ActorInput, source: ExecutionTrace['source'], run: (
  input: ActorInput
) => Promise<Omit<Answer, 'durationMs'>>) {
  let receipt: ExecutionTrace | undefined
  const skills = [{
    name: 'zone-check', summary: '时区',
    markdown: '---\nname: zone-check\ndescription: 核对时区。\n---\n\n运行时区检查。\n',
    files: { 'scripts/zone.py': 'from zoneinfo import ZoneInfo\nZoneInfo("private-invalid-zone")\n' },
  }]
  const at = Date.now()
  const result = await run({
    ...input, skills,
    onTrace(trace) { receipt = trace },
  })
  const endedAt = Date.now()
  assert.equal(result.output, '已完成。')
  assert.ok(receipt)
  assert.deepEqual(result.usage, { input: 14, output: 4, reportedRequests: 2, requests: 2 })
  assert.deepEqual(receipt.usage, result.usage)
  assert.equal(receipt.source, source)
  assert.equal(receipt.capture, 'complete')
  assert.deepEqual(receipt.reads, [{ component: 'zone-check', status: 'notObserved' }])
  assert.equal(receipt.calls.length, 1)
  const [call] = receipt.calls
  assert.equal(call.kind, 'python')
  assert.equal(call.status, 'failed')
  assert.equal(call.issue, 'ZoneInfoNotFoundError')
  assert.equal(call.line, 2)
  assert.equal(call.exitCode, 1)
  const actions = observedTools({ at, endedAt, trace: receipt, status: 'completed' },
    { ...result, durationMs: endedAt - at }, skills, source)
  const measured = actions.calls[0]
  assert.equal(measured.kind, 'python')
  assert.equal(measured.status, 'failed')
  assert.equal(measured.entry, 'scripts/zone.py')
  assert.equal(measured.observedMs, call.startedAt === undefined ? undefined : call.endedAt! - call.startedAt)
  assert.doesNotMatch(JSON.stringify(actions), /private-|local-model-fixture-key|Traceback|ZoneInfo|command|startedAt/)
  assert.doesNotMatch(JSON.stringify([receipt, result]), /private-|local-model-fixture-key|Traceback/)
}
