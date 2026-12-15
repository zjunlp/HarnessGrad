import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareFile, validateExpectedFile } from '../src/file-content.ts'

test('CSV compares logical records with quoted commas, escaped quotes, newlines, BOM and empty cells', () => {
  const expected = 'id,note,other\r\n0042,"a, ""quote""\r\n第二行",\r\n'
  const received = '\uFEFF"id","note",other\n"0042","a, ""quote""\n第二行",""'
  validateExpectedFile('reports/report.CSV', expected)
  assert.equal(compareFile('report.CSV', expected, received), undefined)
  assert.match(compareFile('out.csv', expected, received.replace('0042', '42'))!, /第 2 行第 1 列/)
  assert.match(compareFile('out.csv', expected, received.replace('quote', 'Quote'))!, /第 2 行第 2 列/)
})

test('CSV row order, column order, spaces and number of records are significant', () => {
  const expected = 'a,b\n1,2\n3,4'
  for (const actual of ['b,a\n2,1\n4,3', 'a,b\n3,4\n1,2', 'a,b\n1, 2\n3,4', 'a,b\n1,2', expected + '\n5,6']) {
    assert.match(compareFile('out.csv', expected, actual)!, /CSV/)
  }
  assert.equal(compareFile('out.csv', 'a\n', 'a'), undefined)
  assert.match(compareFile('out.csv', 'a\n', 'a\n\n')!, /第 2 行/)
})

test('malformed references or outputs give diagnostics without disclosing the input', () => {
  for (const [path, bad] of [
    ['out.csv', 'x,y\n"secret,1'],
    ['out.csv', 'x,y\n"secret"x,1'],
    ['out.csv', 'x,y\nsec"ret,1'],
    ['out.csv', 'x,y\nsecret'],
    ['out.json', '{"secret":}'],
    ['out.json', '{"secret":1,"secret":2}'],
    ['out.json', '{"secret":1,"\\u0073ecret":2}'],
  ]) {
    assert.throws(() => validateExpectedFile(path, bad), (error: Error) => {
      assert.match(error.message, /期望文件/)
      assert.doesNotMatch(error.message, /secret/)
      return true
    })
    const reason = compareFile(path, path.endsWith('csv') ? 'x,y\n1,2' : '{}', bad)
    assert.ok(reason)
    assert.doesNotMatch(reason, /secret/)
  }
})

test('JSON compares unordered object fields but exact array order, primitive types and values', () => {
  const expected = '{"a:b":"prefix:\\"","data":[false,null,{"__proto__":12}]}'
  const actual = '\uFEFF { "data": [false, null, {"__proto__": 1.2e1}], "a:b": "prefix:\\"" }'
  validateExpectedFile('out.json', expected)
  assert.equal(compareFile('result.JSON', expected, actual), undefined)
  assert.match(compareFile('out.json', '[1,"private-field"]', '[1,2]')!, /第 2 项/)
  for (const other of [actual.replace('false', '"false"'), actual.replace('false, null', 'null, false'), '{}']) {
    const reason = compareFile('out.json', expected, other)
    assert.ok(reason)
    assert.doesNotMatch(reason, /a:b|__proto__|prefix/)
  }
})

test('JSON numeric equivalence has no IEEE-754 rounding, overflow or underflow collisions', () => {
  assert.equal(compareFile('out.json', '[0,1200,-0.120]', '[-0.0,1.2e+3,-12e-2]'), undefined)
  for (const [a, b] of [
    ['9007199254740992', '9007199254740993'],
    ['1.00000000000000001', '1'],
    ['1e400', '2e400'],
    ['1e-1000', '0'],
    ['1', '"1"'],
    ['1', '{"coefficient":"1","exponent":0}'],
  ]) assert.ok(compareFile('out.json', a, b))
})

test('plain text is exact and diagnostic positions count Unicode code points', () => {
  validateExpectedFile('out.txt', '')
  assert.equal(compareFile('out.txt', '', ''), undefined)
  assert.match(compareFile('out.txt', '🍂私密', '🍂公开')!, /第 2 个字符/)
  assert.match(compareFile('out.txt', 'x', 'x\n')!, /第 2 个字符/)
  assert.match(compareFile('out.txt', 'x\n', 'x\r\n')!, /第 2 个字符/)
})

test('keyed rows use actual logical CSV record numbers and never repeat the key value', () => {
  const expected = 'id,note,value\n001,detail,17\n002,"multi\nline",20'
  const delivered = 'id,note,value\n002,"multi\nline",20\n001,detail,99'
  const rule = { kind: 'csv', key: 'id' } as const
  assert.match(compareFile('a', expected, delivered, rule)!, /第 3 行第 3 列/)
  assert.match(compareFile('a', expected, delivered.replace('001', '002'), rule)!, /第 3 行主键重复/)
  const unexpected = compareFile('a', expected, delivered.replace('001', 'secret'), rule)!
  assert.match(unexpected, /第 3 行的主键不匹配/)
  assert.doesNotMatch(unexpected, /secret|001/)
})

test('nested JSON locations use source order, escaped field names, code points and logical line endings', () => {
  const expected = JSON.stringify({ '2': '🍂', '1': [{ 'a"b': 80 }] })
  const line = '  "2":"🍂", "1":[{"a\\"b":"private-value"}]}'
  const column = [...line.slice(0, line.indexOf('"private-value"'))].length + 1
  for (const end of ['\n', '\r\n', '\r']) {
    const actual = '{' + end + line
    const reason = compareFile('out.json', expected, actual)!
    assert.match(reason, /第 2 个字段的第 1 项的第 1 个字段/)
    assert.ok(reason.includes(`（第 2 行第 ${column} 列）类型不符`), reason)
    assert.doesNotMatch(reason, /private|a"|🍂|80/)
  }
  const actual = '[{"x":["](,}:",{},[]]},{"x":{"secret":[]}}]'
  const reference = actual.replace('"secret":[]', '"secret":[1]')
  const reason = compareFile('out.json', reference, actual)!
  assert.match(reason, /第 2 项的第 1 个字段的第 1 个字段.*数组长度不同/)
  assert.doesNotMatch(reason, /secret/)
  assert.match(compareFile('out.json', '{"a":1}', '{}')!, /缺少字段/)
  assert.match(compareFile('out.json', '{}', '{"b":1}')!, /第 1 个字段.*字段与要求不符/)
})
