import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { describeScripts, hideSpill, scriptHint } from '../src/planner-codemode.ts'

test('describe just the script encoding offered over the wire', () => {
  const other = { type: 'function', name: 'read', description: 'unchanged' }
  const tool = { name: 'codemode', description: '/private/sdk/docs/codemode.md' }
  const visible = describeScripts([other, { type: 'function', ...tool }, { type: 'function', function: tool },
    { type: 'custom', ...tool, format: { type: 'grammar' } },
    { type: 'custom', custom: { ...tool, format: { type: 'grammar' } } }]) as any[]
  assert.equal(visible[0], other)
  assert.match(visible[1].description, /code: string/)
  assert.match(visible[1].description, /await api\(/)
  assert.equal(visible[2].function.description, visible[1].description)
  assert.match(visible[3].description, /raw JavaScript/)
  assert.equal(visible[3].format.type, 'grammar')
  assert.equal(visible[4].custom.description, visible[3].description)
  assert.equal(visible[4].custom.format.type, 'grammar')
  assert.match(visible[1].description, /async JavaScript function/)
  assert.match(visible[1].description, /complete JSON strings/)
  assert.doesNotMatch(JSON.stringify(visible), /private/)
})

test('only the SDK spill footer is replaced, leaving a business path intact', () => {
  const path = '/private/worker/raw'
  const item = { toolName: 'codemode', isError: false, details: { fullOutputPath: path },
    content: [{ type: 'text', text: '/work/output.txt\n\n[Full output: ' + path + ' (read with offset/limit)]' }] }
  hideSpill(item)
  assert.match(item.content[0].text, /work\/output.txt/)
  assert.match(item.content[0].text, /截断/)
  assert.doesNotMatch(item.content[0].text, /private/)
})

test('image spill labels do not disclose the temporary SDK paths or displace a prior notice', () => {
  const path = tmpdir() + '/private-spill'
  const item = { toolName: 'codemode', isError: false, details: { fullOutputPath: path }, content: [
    { type: 'text', text: '/work/photo.png\n\n[Full output: ' + path + ' (read with offset/limit)]\n' +
      '[Image saved to ' + tmpdir() + '/pi-codemode-1234.png (image/png, 68B)]' },
    { type: 'image', text: 'original image bytes' },
    { type: 'text', text: '[Image (image/png, 68B) could not be saved: /private-spill]' },
    { type: 'image', text: 'second image' },
  ] }
  hideSpill(item)
  assert.doesNotMatch(JSON.stringify(item.content), /private-spill|pi-codemode/)
  assert.match(item.content[0].text, /work\/photo.png/)
  assert.equal(item.content[1].text, 'original image bytes')
})

test('the error report only uses known categories and argument locations', () => {
  const hint = scriptHint({
    toolName: 'codemode', isError: true, content: [{ type: 'text',
      text: 'Script error:\nTypeError: secret call\n    at secret (codemode.js:5:71)' }],
    details: { calls: [{ name: 'secret', status: 'ok' }, { name: 'read', status: 'error',
      error: 'Validation failed\n  - items: missing\n  - secret: unknown field\n\nsecret data' }] },
  }, [{ name: 'read', parameters: { properties: { items: {} } }, description: 'read' }], new Set(['read']))
  assert.match(hint, /items 缺少必填字段/)
  assert.match(hint, /类型不匹配/)
  assert.doesNotMatch(hint, /secret/)
})

test('script errors preserve only the final reported category, script line and native parse frame', () => {
  const hint = (text: string) => scriptHint({
    toolName: 'codemode', isError: true, content: [{ type: 'text', text }],
  }, [], new Set())
  const hidden = 'SyntaxError: secret\n    at codemode.js:2:3\n'
  const failure = hint(hidden + 'TypeError: secret\n    at secret (codemode.js:4:81)')
  assert.match(failure, /TypeError.*第 4 行/)
  assert.doesNotMatch(failure, /SyntaxError|第 2 行|secret|codemode\.js|81/)
  const parsed = hint('SyntaxError: secret\n    at <input>:98:54\n    at parse (native)\n    at secret (codemode.js:6:10)')
  assert.match(parsed, /SyntaxError.*第 6 行.*内置 parse/)
  assert.doesNotMatch(parsed, /secret|98|54|10|语法/)
  assert.match(hint(hidden), /SyntaxError.*第 2 行.*末尾/)
  assert.doesNotMatch(hint('SyntaxError: secret\n    at secret (codemode.js:1:2)'), /语法|parse/)
  for (const stack of ['SyntaxError: secret', 'SyntaxError: secret\n    at /home/secret/codemode.js:2:1',
    'SyntaxError: secret\n    at codemode.js:123456789:1', hidden + 'OtherError: secret\n    at codemode.js:3:1'])
    assert.doesNotMatch(hint(stack), /Error|secret|第 .* 行/)
})
