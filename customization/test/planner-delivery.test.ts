import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { test } from 'node:test'
import { ToolDelivery } from '../src/planner-delivery.ts'

const base = { stream: true, model: 'fixture' }
const row = { cite: 'E2C', answer: { output: 'Text with a newline\n and 巡检' } }
const packet = JSON.stringify({ records: [row] })
test('only new tool results in a completed model turn can acknowledge a requested record', () => {
  const delivery = new ToolDelivery()
  const replay = { role: 'tool', tool_call_id: 'old', content: packet }
  delivery.stage({ ...base, messages: [replay] })
  let seen = 0
  delivery.expect(row, () => seen++)
  delivery.stage({ ...base, messages: [replay, { role: 'assistant', content: packet },
    { role: 'tool', tool_call_id: 'other', content: JSON.stringify({ cite: 'E2C' }) }] })
  delivery.finish(true)
  assert.equal(seen, 0)
  delivery.stage({ ...base, input: [{ type: 'function_call_output', call_id: 'new', output: packet }] })
  delivery.finish(false)
  assert.equal(seen, 0)
  delivery.stage({ ...base, messages: [{
    role: 'tool', tool_call_id: 'retry', content: [{ type: 'text', text: 'Output:\n' + packet }],
  }] })
  assert.equal(seen, 0)
  delivery.finish(true)
  assert.equal(seen, 1)
})

for (const sourceTool of ['inspect_records', 'submit_assessment', 'recompute_records', 'read_calculation'])
test('a summary, partial read or misattributed page does not present records from ' + sourceTool, () => {
  const delivery = new ToolDelivery()
  delivery.stage({ ...base, input: [] })
  let seen = 0
  const record = sourceTool === 'recompute_records' || sourceTool === 'read_calculation'
    ? { cites: ['E2C'], index: 1, stdout: '巡检' } : row
  const packet = JSON.stringify(record === row ? { records: [row] } : record)
  delivery.expect(record, () => seen++)
  const info = { resultRef: 'A', sourceTool, sha256: hash('sha256', packet), bytes: Buffer.byteLength(packet) }
  let next = 0
  function turn(value: object) {
    delivery.stage({ ...base, input: [{ type: 'function_call_output', call_id: String(++next), output: JSON.stringify(value) }] })
    delivery.finish(true)
  }
  turn(info)
  const split = packet.lastIndexOf('检')
  const content = packet.slice(0, split)
  const nextOffset = Buffer.byteLength(content)
  const tail = { ...info, offset: nextOffset, content: packet.slice(split) }
  turn({ ...info, offset: 0, content, nextOffset })
  turn({ ...tail, resultRef: 'B' })
  assert.equal(seen, 0)
  turn(tail)
  assert.equal(seen, 1)
})

test('a transport retry with the same tool call ID delivers the record once', () => {
  const delivery = new ToolDelivery()
  delivery.stage({ ...base, input: [] })
  let received = 0
  const request = { ...base, input: [{ type: 'function_call_output', call_id: 'original', output: packet }] }
  delivery.expect(row, () => received++)
  delivery.stage(request)
  delivery.finish(false)
  assert.equal(received, 0)
  delivery.stage(request)
  delivery.finish(true)
  assert.equal(received, 1)
  delivery.expect(row, () => received++)
  delivery.stage(request)
  delivery.finish(true)
  assert.equal(received, 1)
})
