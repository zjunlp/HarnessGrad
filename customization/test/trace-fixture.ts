import assert from 'node:assert/strict'
import type { AnswerUsage } from '../contract.ts'
import type { ActorInput } from '../src/actor.ts'
import type { ExecutionTrace } from '../src/diagnosis-contract.ts'

export const failingCommand = 'python3 /work/.agents/skills/zone-check/scripts/zone.py private-argument'

export async function checkTrace(input: ActorInput, source: ExecutionTrace['source'], run: (
  input: ActorInput
) => Promise<{ output: string; usage?: AnswerUsage }>) {
  let receipt: ExecutionTrace | undefined
  const result = await run({
    ...input,
    skills: [{
      name: 'zone-check', summary: '时区',
      markdown: '---\nname: zone-check\ndescription: 核对时区。\n---\n\n运行时区检查。\n',
      files: { 'scripts/zone.py': 'from zoneinfo import ZoneInfo\nZoneInfo("private-invalid-zone")\n' },
    }],
    onTrace(trace) { receipt = trace },
  })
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
  assert.doesNotMatch(JSON.stringify([receipt, result]), /private-|local-model-fixture-key|Traceback/)
}
