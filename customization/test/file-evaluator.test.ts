import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Answer, Check, FileEvaluator, FileTask } from '../contract.ts'
import { compareFile, inputDigest } from '../src/file-content.ts'
import {
  artifactReport,
  filePrompt,
  gradeFiles,
  privateArtifacts,
  publicFiles,
  validateFileTask,
} from '../src/file-task.ts'

const check = (fileTask: FileTask): Check => ({
  prompt: '生成指定文件。',
  expected: 'private-expectation',
  label: '样例',
  purpose: 'internal',
  match: 'exact',
  fileTask,
})
const answer = (artifacts: Record<string, string>): Answer => ({
  artifacts,
  output: '',
  durationMs: 0,
  skillRead: null,
})

test('output rules are per-path and never appear in the public inputs or prompt', () => {
  const files: FileTask = {
    inputs: { raw: 'public' },
    outputs: { table: 'sku,count\n001,12\n002,22', 'raw.json': 'not-json' },
    evaluators: { table: { kind: 'csv', key: 'sku', absoluteTolerance: 0.1 }, 'raw.json': { kind: 'text' } },
  }
  const task = check(files)
  const visible = publicFiles(task)!
  assert.deepEqual(visible, { inputs: { raw: 'public' }, outputs: ['table', 'raw.json'] })
  assert.doesNotMatch(filePrompt(task.prompt, visible), /not-json|sku|private|Tolerance|001|0\.1/)
  const result = { table: 'sku,count\n002,22.1\n001,11.90', 'raw.json': 'not-json' }
  assert.equal(gradeFiles(task, answer(result)).status, 'pass')
  for (const table of [
    'sku,count\n001,12.10001\n002,22',
    'sku,count\n1,12\n002,22',
    'sku,count\n001,12\n001,22',
    'count,sku\n12,001\n22,002',
    'sku,count\n,12\n002,22',
    'sku,count\n001,12',
  ])
    assert.equal(gradeFiles(task, answer({ ...result, table })).status, 'fail')
  assert.equal(gradeFiles(task, answer({ ...result, 'raw.json': 'not-json\n' })).status, 'fail')
})

test('keyed JSON reorders only the outer array and compares typed keys exactly', () => {
  const rule: FileEvaluator = { kind: 'json', key: 'id', relativeTolerance: 0.01 }
  const expected = '[{"id":100,"rows":[-10,2]},{"id":"100","rows":[]}]'
  const actual = '[{"id":"100","rows":[]},{"rows":[-10.1,2.02],"id":1e2}]'
  assert.equal(compareFile('data', expected, actual, rule), undefined)
  for (const bad of [
    actual.replace('1e2', '101'),
    actual.replace('1e2', '"100"'),
    actual.replace('1e2', 'false'),
    actual.replace('-10.1', '"-10.1"'),
    actual.replace('-10.1', '-10.100001'),
    actual.replace('-10.1,2.02', '2.02,-10.1'),
    actual.replace('[]', '[0]'),
  ])
    assert.ok(compareFile('data', expected, bad, rule))
})

test('decimal tolerances include exact boundaries without float or exponent rounding', () => {
  const absolute: FileEvaluator = { kind: 'json', absoluteTolerance: 0.1 }
  for (const [a, b] of [
    ['0.3', '0.2'],
    ['0.05', '-0.05'],
    ['-0.1', '0'],
    ['1e-300000000', '0'],
    ['9007199254740993', '9007199254740993.10'],
  ])
    assert.equal(compareFile('x', a, b, absolute), undefined)
  for (const [a, b] of [
    ['0.3', '0.1999999999999999999'],
    ['0.1', '-1e-300000000'],
    ['9007199254740992', '9007199254740993'],
    ['1e300000000', '2e300000000'],
    ['0', '0.11'],
  ])
    assert.ok(compareFile('x', a, b, absolute))
  const relative: FileEvaluator = { kind: 'json', relativeTolerance: 0.01, absoluteTolerance: 0.1 }
  assert.equal(compareFile('x', '1e300000000', '101e299999998', relative), undefined)
  assert.ok(compareFile('x', '100', '101.05', relative))
  assert.equal(compareFile('x', '0', '-0.1', relative), undefined)
  const csv: FileEvaluator = { kind: 'csv', absoluteTolerance: 0 }
  assert.equal(compareFile('x', 'n\n42', 'n\n42.0', csv), undefined)
  assert.ok(compareFile('x', 'n\n0042', 'n\n42', csv))
  assert.ok(compareFile('x', 'n\n42', 'n\n 42', csv))
  assert.ok(compareFile('x', 'n\n42', 'n\n42.0', { kind: 'csv' }))
})

test('a partial multi-file delivery reports each failure without quoting either side or extra files', () => {
  const task = check({
    inputs: { 'raw/rows.csv': 'private-input', 'raw/meta.json': '[]' },
    outputs: {
      'result/totals.csv': 'private-key,n\nfirst,100\nsecond,2',
      'result/detail.json': '[{"k":1,"private-field":[100]},{"k":2,"private-field":[2]}]',
      'result/summary.txt': 'private-summary',
      'result/log.txt': 'private-log',
      'result/image.bin': 'AP8=',
      'result/valid.txt': 'done',
    },
    evaluators: {
      'result/totals.csv': { kind: 'csv', key: 'private-key', relativeTolerance: 0.1 },
      'result/detail.json': { kind: 'json', key: 'k', relativeTolerance: 0.1 },
    },
    encodings: { 'result/image.bin': 'base64' },
  })
  const delivered = answer({
    'result/totals.csv': 'private-key,n\nsecond,2\nfirst,111',
    'result/detail.json': '[{"k":2,"private-field":[2]},\r\n{"private-field":[111],"k":1}]',
    'result/image.bin': 'AAE=',
    'result/valid.txt': 'done',
  })
  delivered.artifactEncodings = { 'result/image.bin': 'base64' }
  delivered.extraArtifactCount = 1
  const before = structuredClone({ task, delivered })
  const { status, reason } = gradeFiles(task, delivered)
  assert.equal(status, 'fail')
  assert.match(reason, /要求交付 6 个文件，1 个符合要求/)
  assert.match(reason, /缺少 2 个文件.*summary\.txt.*log\.txt/)
  assert.match(reason, /多交了 1 个/)
  assert.match(reason, /totals\.csv」CSV 第 3 行第 2 列/)
  assert.match(reason, /detail\.json」JSON 第 2 项的第 1 个字段的第 1 项（第 2 行第 19 列）数值不符/)
  assert.match(reason, /image\.bin」二进制文件的字节内容不同/)
  assert.doesNotMatch(reason, /private|first|second|0\.1|111|100|AP8=|AAE=|done/)
  assert.deepEqual({ task, delivered }, before)
})

test('extra files are counted without reading their contents or accepting contradictory counts', () => {
  const task = check({ inputs: {}, outputs: { a: 'ok' } })
  const received = answer({ a: 'ok' })
  Object.defineProperty(received.artifacts, 'private-path', {
    enumerable: true,
    get() { throw new Error('must not read extra artifacts') },
  })
  const verdict = gradeFiles(task, received)
  assert.equal(verdict.status, 'fail')
  assert.match(verdict.reason, /多交了 1 个/)
  assert.doesNotMatch(verdict.reason, /private/)
  for (const extraArtifactCount of [-1, NaN, Infinity, 1.5])
    assert.equal(gradeFiles(task, { ...received, extraArtifactCount }).status, 'uncertain')
})

test('invalid comparators, malformed primary keys and wrong paths fail before execution', () => {
  const task = { inputs: { in: 'public' }, outputs: { out: '1' } }
  for (const rule of [
    null,
    'json',
    [],
    { kind: 'code' },
    { kind: 'json', relativeTolerance: NaN },
    { kind: 'csv', absoluteTolerance: -1 },
    { kind: 'csv', absoluteTolerance: '0.1' },
    { kind: 'json', key: '' },
    { kind: 'json', absoluteTolerance: Infinity },
    { kind: 'text', key: 'x' },
    { kind: 'csv', misspelled: 1 },
    { kind: 'bytes' },
  ])
    assert.throws(() => validateFileTask({ ...task, evaluators: { out: rule as FileEvaluator } }))
  assert.throws(() => validateFileTask({ ...task, evaluators: { in: { kind: 'text' } } }))
  for (const [kind, out] of [
    ['json', '{}'],
    ['json', '[{"id":"secret"},{"id":"secret"}]'],
    ['json', '[{"id":1},{"id":1.0}]'],
    ['json', '[{"id":null}]'],
    ['csv', 'id,id\nsecret,x'],
    ['csv', 'id\nsecret\nsecret'],
  ] as const)
    assert.throws(
      () =>
        validateFileTask({
          inputs: {},
          outputs: { out },
          evaluators: { out: { kind, key: 'id' } },
        }),
      (error: Error) => /主键/.test(error.message) && !error.message.includes('secret'),
    )
})

test('input digests preserve the original bytes independently of output comparison rules', () => {
  for (const [path, before, after] of [
    ['data.csv', 'x\n1\n', 'x\r\n"1"\r\n'],
    ['data.json', '{"x":1.0,"y":2}', '{"y":2,"x":1}'],
  ]) {
    assert.equal(compareFile(path, before, after), undefined)
    assert.notEqual(inputDigest(before), inputDigest(after))
    assert.equal(inputDigest(before), inputDigest(Buffer.from(before).toString('base64'), 'base64'))
  }
})

test('canonical binary transport, byte equality and decoded sensitive-content checks', () => {
  const task: FileTask = {
    inputs: { a: 'AP8=' },
    outputs: { b: 'AQ==' },
    encodings: { a: 'base64', b: 'base64' },
  }
  const visible = publicFiles(check(task))!
  assert.deepEqual(visible, { inputs: { a: 'AP8=' }, outputs: ['b'], encodings: task.encodings })
  assert.notEqual(inputDigest('AP8='), inputDigest('AP8=', 'base64'))
  assert.equal(inputDigest('abc'), inputDigest('YWJj', 'base64'))
  assert.equal(gradeFiles(check(task), answer({ b: 'AQ==' })).status, 'pass')
  assert.equal(gradeFiles(check(task), answer({ b: 'AA==' })).status, 'fail')
  for (const invalid of ['AB==', 'A+=', ' AA==', 'AB-_', 'abc', 'A===', 'A\n==']) {
    assert.throws(() => validateFileTask({ ...task, inputs: { a: invalid } }), /Base64/)
    assert.throws(() => validateFileTask({ ...task, outputs: { b: invalid } }), /Base64/)
    assert.equal(artifactReport(visible, { artifacts: { b: invalid }, extraArtifactCount: 0 }), undefined)
  }
  assert.throws(() => validateFileTask({ ...task, encodings: { bad: 'base64' } }))
  assert.throws(() => validateFileTask({ ...task, evaluators: { b: { kind: 'json' } } }))
  for (const secret of ['\0sk-live-secret1234567890', '\0fixture-api-key\0']) {
    const report = artifactReport(visible, {
      artifacts: { b: Buffer.from(secret).toString('base64') },
      extraArtifactCount: 0,
    })
    assert.deepEqual(report?.artifactEncodings, { b: 'base64' })
    assert.equal(privateArtifacts(report, 'fixture-api-key'), true)
  }
})
