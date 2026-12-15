import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactToolResults } from '../src/planner-history.ts'

const result = JSON.stringify({ evidenceId: 'receipt', text: 'Complete evidence. '.repeat(100) })

for (const chat of [true, false]) {
  const field = chat ? 'content' : 'output'
  function pair(id: string, output = result, name = 'read_source', args = '{"id":"first"}') {
    const fn = { name, arguments: args }
    return chat
      ? [
          {
            role: 'assistant',
            reasoning_content: 'reasoning',
            tool_calls: [{ id, type: 'function', function: fn }],
          },
          { role: 'tool', tool_call_id: id, content: output },
        ]
      : [
          { type: 'function_call', call_id: id, ...fn },
          { type: 'function_call_output', call_id: id, output },
        ]
  }
  const protocol = chat ? 'Chat Completions' : 'Responses'
  test(protocol + ' keeps a full copy in each request and preserves every invocation and call ID', () => {
    const history = [{ role: 'user', content: result }, ...pair('one'), ...pair('two'), ...pair('three')]
    const prior = structuredClone(history)
    const compact = compactToolResults(history)
    assert.deepEqual(history, prior)
    assert.deepEqual(compact.slice(0, 4), history.slice(0, 4))
    for (const index of [4, 6]) {
      const reference = compact[index][field] as string
      assert.equal(JSON.parse(reference).sameOutputAs, 'one')
      assert.deepEqual(compact[index], { ...history[index], [field]: reference })
      assert.ok(Buffer.byteLength(reference) < Buffer.byteLength(result))
    }
    const shortened = compactToolResults(history.slice(3))
    assert.equal(shortened[1][field], result)
    assert.equal(JSON.parse(shortened[3][field] as string).sameOutputAs, 'two')
  })

  test(protocol + ' preserves distinct tools, arguments, updated results and short values verbatim', () => {
    const history = [
      ...pair('one'),
      ...pair('two', result, 'other'),
      ...pair('three', result, 'read_source', '{"id":"second"}'),
      ...pair('four', result + ' '),
      ...pair('five', '{}'),
      ...pair('six', '{}'),
    ]
    assert.deepEqual(compactToolResults(history), history)
  })
}
