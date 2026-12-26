import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../examples/catalog/utc-normalizer/scripts/server.py', import.meta.url))

function request(id: number | string, method: string, params: object = {}) {
  return { jsonrpc: '2.0', id, method, params }
}

function call(timestamp: unknown, id: number) {
  return request(id, 'tools/call', { name: 'normalize_time', arguments: { timestamp } })
}

function exchange(messages: (object | string)[]) {
  const lines = messages.map((message) => (typeof message === 'string' ? message : JSON.stringify(message)))
  const proc = spawnSync('/usr/bin/python3', ['-IBSu', script], {
    env: { LANG: 'C.UTF-8' },
    encoding: 'utf8',
    input: lines.join('\n') + '\n',
  })
  assert.equal(proc.status, 0, proc.stderr)
  assert.equal(proc.stderr, '')
  return proc.stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
}

test('the offline server advertises exactly one normalize_time tool and ignores notifications', () => {
  const replies = exchange([
    request('握手', 'initialize', { protocolVersion: '2025-06-18' }),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    request(1, 'ping'),
    request(2, 'tools/list'),
  ])
  assert.equal(replies.length, 3)
  assert.deepEqual(replies[0], {
    jsonrpc: '2.0',
    id: '握手',
    result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'hg_utc_normalizer', version: '1.0.0' },
    },
  })
  assert.deepEqual(replies[1], { jsonrpc: '2.0', id: 1, result: {} })
  const { tools } = replies[2].result
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'normalize_time')
  assert.deepEqual(tools[0].inputSchema, {
    type: 'object',
    required: ['timestamp'],
    properties: { timestamp: { type: 'string' } },
    additionalProperties: false,
  })
})

test('UTC conversion handles leap days, offsets in both directions and exact fractional digits', () => {
  const many = '0123456789'.repeat(500)
  const cases = [
    ['2024-03-01T00:15:00.1234567890+05:30', '2024-02-29T18:45:00.1234567890Z'],
    ['2023-12-31T23:30:59-03:30', '2024-01-01T03:00:59Z'],
    ['2025-01-01T00:00:00+08', '2024-12-31T16:00:00Z'],
    ['20240101T003000,0500+0545', '2023-12-31T18:45:00.0500Z'],
    ['2024-05-02T11:00:00-00:45', '2024-05-02T11:45:00Z'],
    ['0001-01-01T00:00:00+00:00', '0001-01-01T00:00:00Z'],
    ['9999-12-31T23:59:59.000Z', '9999-12-31T23:59:59.000Z'],
    ['2026-01-01T08:00:00.' + many + '+08:00', '2026-01-01T00:00:00.' + many + 'Z'],
  ]
  const replies = exchange(cases.map(([value], index) => call(value, index)))
  assert.equal(replies.length, cases.length)
  for (const [id, [, text]] of cases.entries()) {
    assert.deepEqual(replies[id], {
      jsonrpc: '2.0',
      id,
      result: { isError: false, content: [{ type: 'text', text }] },
    })
  }
})

test('ambiguous times, impossible calendar values and UTC overflow return tool errors without guessing', () => {
  const invalid = [
    '2024-03-10',
    '2024-11-03T01:30:00',
    '2024-11-03T01:30:00-00:00',
    '2024-11-03T01:30:00 America/New_York',
    '2026-01-01T12:34Z',
    '2026-01-01 12:34:00Z',
    '2023-02-29T12:00:00Z',
    '1900-02-29T00:00:00Z',
    '2024-13-01T00:00:00Z',
    '2024-01-01T24:00:00Z',
    '2016-12-31T23:59:60Z',
    '2024-04-01T00:00:00.Z',
    '2024-04-01T00:00:00+01:60',
    '2024-04-01T00:00:00+24:00',
    '2024-04-01T00:00:00+08:30:12',
    '0001-01-01T00:00:00+00:01',
    '9999-12-31T23:59:59-00:01',
    '2024-01-01T00:00:00Z\n',
  ]
  const replies = exchange(invalid.map(call))
  assert.equal(replies.length, invalid.length)
  for (const [id, response] of replies.entries()) {
    assert.equal(response.id, id)
    assert.equal(response.result.isError, true, invalid[id])
    assert.match(response.result.content[0].text, /无法转换/)
    assert.ok(!response.result.content[0].text.includes(invalid[id]))
  }
})

test('invalid JSON and malformed calls do not prevent later requests', () => {
  const replies = exchange([
    '{',
    {},
    request(2, 'unknown'),
    request(3, 'tools/call', { name: 'normalize_time', arguments: { timestamp: 'x', extra: true } }),
    request(4, 'tools/call', { name: 'other', arguments: { timestamp: 'x' } }),
    call(123, 5),
    call('2024-01-01T00:00:00Z', 6),
  ])
  assert.deepEqual(
    replies.slice(0, 6).map((r) => r.error.code),
    [-32700, -32600, -32601, -32602, -32602, -32602],
  )
  assert.equal(replies[6].result.content[0].text, '2024-01-01T00:00:00Z')
})
