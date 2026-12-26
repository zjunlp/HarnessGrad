import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import type { Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { digest, taskInput } from '../src/execution.ts'
import { fieldSession } from '../src/field/session.ts'
import { publicFiles } from '../src/file-task.ts'

const native = { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Set HG_BWRAP_BIN for Bubblewrap' }
const model = { model: 'offline', apiKey: 'offline-only-fixture', baseUrl: 'https://offline.invalid' }
const proposal = {
  findings: [{ area: 'batch', text: 'Inspect the file.', evidence: ['E1C'] }], limitations: [], disputes: [],
}
const file = 'totals.json'
const artifacts = { [file]: '{"item":"A","count":3}', 'fixed.txt': 'same', 'blob.bin': 'AAE=' }
const rule = {
  kind: 'python' as const, script: 'reader', params: { key: 'count' },
  modules: { reader: 'import json\ndef parse(s): return json.loads(s)' },
}
// An intentionally fallible program. Its controls fail to exercise harmless
// key reordering and a changed item. All other invocation inputs are checked.
const script = `
def grade(task, answer, params):
    from pathlib import Path
    assert not Path('/tmp/generator').exists()
    assert not Path('/tmp/grader').exists()
    Path('/tmp/grader').touch()
    assert answer['output'] == 'delivered'
    assert answer['artifacts']['fixed.txt'] == 'same'
    assert answer['artifacts']['blob.bin'] == bytes([0, 1])
    assert params == ({'key':'count', 'alternate':True} if task['criteria']==['separate-params'] else {'key':'count'})
    if params.get('alternate'):
        assert task['criteria'] == ['separate-params']
    elif 'other' in evaluators:
        assert task['criteria'] == ['separate-modules']
    elif 'executions' in answer:
        assert task['criteria'] == ['activity']
    else:
        assert task['criteria'] == ['bundle','sibling']
    data = evaluators['reader'].parse(answer['artifacts']['totals.json'])
    ok = list(data) == ['item', 'count'] and data[params['key']] == int(task['inputs']['source.txt'])
    status = 'uncertain' if data.get('count') is None else 'pass' if ok else 'fail'
    def outcome(k):
        if k == 'sibling' and status != 'uncertain':
            return 'pass' if data['item']=='A' and data['count']==3 else 'fail'
        return status
    return {k:dict(status=outcome(k),reason='grader-only rationale',evidence='grader-only observation')
            for k in task['criteria']}
`
const code = `
import json, os, socket
from pathlib import Path
assert list(records) == ['E1C']
record = records['E1C']
assert 'check' not in record and 'grader-only' not in str(record)
assert not Path('/proc').exists() and 'HG_BWRAP_BIN' not in os.environ
try: socket.socket()
except OSError: pass
else: raise AssertionError("network")
Path('/tmp/generator').touch()
data = json.loads(record['artifacts']['totals.json'])
count = int(record['inputs']['source.txt'])
def variant(name, expected, value):
    return dict(name=name, reason='review-only reason '+name, expected=expected,
                artifacts={'totals.json':json.dumps(value)})
print(json.dumps([
    variant('other order', 'pass', dict(reversed(list(data.items())))),
    variant('wrong item', 'fail', dict(data, item='B')),
    variant('wrong count', 'fail', dict(data, count=count+1)),
    variant('unknown', 'fail', dict(data, count=None))
]))
`
const probe = { cite: 'E1C', criterion: 'bundle', code }
type Call = (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>
const reveal = (call: Call) => call('inspect_records', { cites: ['E1C'], sections: ['check'] })

async function fixture(t: TestContext, split = false) {
  const root = mkdtempSync(join(tmpdir(), 'hg-sensitivity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const row: Comparison = {
    kind: 'validation', candidateOnly: true, source: 'agent',
    check: {
      prompt: 'Copy the item and count.', label: 'totals', purpose: 'Copy the fields.', expected: '', match: 'exact',
      fileTask: {
        inputs: { 'source.txt': '3' }, outputs: {}, deliverables: Object.keys(artifacts), encodings: { 'blob.bin': 'base64' },
      },
      scoring: {
        scripts: { reader: script },
        criteria: [
          { ...rule, id: 'bundle', requirement: 'Copy both fields', path: file, requiredFiles: [file] },
          { ...rule, id: 'sibling', requirement: 'Read the files', path: 'fixed.txt' },
          { ...rule, id: 'activity', requirement: 'Process', path: 'blob.bin', trace: true },
          ...(split ? [
            { ...rule, id: 'separate-params', requirement: 'Other parameters', params: { ...rule.params, alternate: true } },
            { ...rule, id: 'separate-modules', requirement: 'Other module', modules: { ...rule.modules, other: 'x=1' } },
          ] : []),
          { id: 'wording', kind: 'model', requirement: 'Explain', expected: 'Clear language' },
        ],
        tests: (['pass', 'fail'] as const).map(status => ({
          name: status, output: 'delivered', expected: { bundle: status, sibling: status, activity: status,
            ...(split && { 'separate-params': status, 'separate-modules': status }) },
          artifacts: status === 'pass' ? artifacts : { ...artifacts, [file]: '{"item":"A","count":4}' },
        })),
      },
    },
  }
  const run: Run = {
    id: 'sensitivity', title: 'Counts', goal: 'Preserve both fields in any order.', mode: 'offline', stage: 'validating',
    planner: 'offline', actor: 'offline', harnessVersion: 'test', activities: [], createdAt: 1, updatedAt: 1,
    policy: 'independent', deliveryReview: true, skills: [], comparisons: [row], executionHistory: [], selectedAttempt: 1,
  }
  workspace(run).field = {}
  const request = { signal: t.signal, model }
  const grading = { ...request, receipts: run.executionHistory,
    grade: async () => [{ status: 'pass' as const, reason: 'synthetic model result' }] }
  const plan = await prepareGrading(row, grading)
  assert.equal(plan.status, 'validated', plan.reason)
  async function submit(id: string) {
    const version = digest(id)
    const saved = await runWorkspace({
      root, projectId: run.id, attemptId: id, operationId: id, version, prompt: row.check.prompt,
      files: publicFiles(row.check), signal: t.signal,
    }, async () => ({ output: 'delivered', skillRead: null, artifacts, artifactEncodings: { 'blob.bin': 'base64' as const } }))
    row.candidate = { ...saved.answer, durationMs: 5 }
    row.executionIds = { candidate: id }
    run.executionHistory!.push({
      id, version, side: 'candidate', revision: 1, components: digest([]),
      environment: digest('fixture'), status: 'completed', task: row.check.label, at: 1, scope: row.kind,
      input: taskInput(row.check), answerDigest: digest(row.candidate), receipt: saved.receipt, grading: plan.version,
    })
    const [grade] = await evaluateAnswers(row, ['candidate'], grading)
    assert.equal(grade.status, 'pass')
    assert.equal(grade.findings?.find(f => f.id === 'bundle')?.status, 'pass')
    row.candidateVerdict = grade
  }
  await submit('first')
  const logs: string[] = []
  const unavailable = async () => assert.fail('unexpected dispatch')
  const review = (script: (call: Call) => Promise<void>, log?: (text: string) => void, signal = t.signal) => fieldSession({
    run, request: { ...request, signal }, environmentRoot: root, log(text) { logs.push(text); log?.(text) },
    async session(session) {
      await script(async (name, args = {}) => {
        session.onModelActivity?.('started')
        session.onModelActivity?.('completed')
        return await session.tools.find(t => t.name === name)!.execute(args) as Record<string, any>
      })
    },
  }, { checkIndependent: unavailable, execute: unavailable, grading: { ...request, grade: unavailable } })
  return { run, row, submit, logs, review }
}

test('reviewer variants test the original script in isolation without issuing grades, evidence or new trials', native, async t => {
  const { run, row, logs, review } = await fixture(t)
  const original = structuredClone([row, run.executionHistory])
  await review(async call => {
    await reveal(call)
    const before = await call('acceptance_state')
    const proofs = structuredClone(run.acceptance!.proofs)
    const result = await call('probe_criterion', probe)
    assert.partialDeepStrictEqual(result, {
      diagnosticOnly: true, index: 1, current: true, matches: 1, mismatches: 2, unmeasured: 1,
      variants: [
        { expected: 'pass', actual: 'fail', changed: [file] },
        { expected: 'fail', actual: 'pass' }, { expected: 'fail', actual: 'fail' },
        { expected: 'fail', actual: 'uncertain' },
      ],
    })
    assert.doesNotMatch(JSON.stringify(result), /grader-only|proofIds|artifacts|executions/)
    const after = await call('acceptance_state')
    assert.deepEqual(after.evidence, before.evidence)
    assert.deepEqual(after.calculations, [])
    assert.equal(run.acceptance?.field?.disputes, undefined)
    assert.deepEqual(run.acceptance!.proofs, proofs)
    assert.partialDeepStrictEqual(after.sensitivity, [{ index: 1, current: true, mismatches: 2 }])
    assert.doesNotMatch(JSON.stringify(after.sensitivity), /review-only|grader-only/)
    const saved = await call('probe_criterion', { read: 1 })
    assert.equal(saved.code, code)
    assert.equal(saved.variants[0].artifacts[file], '{"count": 3, "item": "A"}')
    saved.variants[0].actual = 'pass'
    assert.equal((await call('probe_criterion', { read: 1 })).variants[0].actual, 'fail')
    assert.deepEqual(await call('submit_assessment', proposal), { saved: true })
  })
  assert.deepEqual(structuredClone([row, run.executionHistory]), original)
  const field = run.acceptance!.field!
  assert.equal(field.sensitivity?.length, 1)
  assert.equal(field.judgments, undefined)
  assert.equal(field.disputes, undefined)
  assert.equal(field.calculations, undefined)
  assert.deepEqual(field.report?.recordedTools, { requestedAnswers: 1, computations: 0, currentResults: 0, includedAnswers: 0 })
  assert.partialDeepStrictEqual(field.report?.coverage, { cases: 1, inputs: 1, pairs: 0, repeats: 0 })
  run.stage = 'ready'
  const runtime = { actor: model, planner: model } as Runtime
  const view = consoleSnapshot(run, runtime)
  assert.match(JSON.stringify(view.acceptance), /Inspect the file/)
  assert.doesNotMatch(JSON.stringify([view.acceptance, logs, field.report]), /review-only|other order|tmp\/generator/)
})

test('a saved diagnosis survives interruption but does not follow a replacement with identical text', native, async t => {
  const { run, review, submit } = await fixture(t)
  await assert.rejects(review(async call => {
    await reveal(call)
    assert.equal((await call('probe_criterion', probe)).current, true)
  }), /验收尚未完成/)
  run.acceptance = JSON.parse(JSON.stringify(run.acceptance))
  await assert.rejects(review(async call => {
    assert.equal((await call('probe_criterion', { read: 1 })).current, true)
    const entry = run.acceptance!.field!.sensitivity![0]
    entry.code = 'altered'
    assert.equal((await call('acceptance_state')).sensitivity[0].current, false)
    const changed = await call('probe_criterion', { read: 1 })
    assert.ok(changed.error)
    assert.equal(changed.code, undefined)
    entry.code = code
  }), /验收尚未完成/)
  await submit('replacement')
  await review(async call => {
    assert.equal((await call('acceptance_state')).sensitivity[0].current, false)
    const saved = await call('probe_criterion', { read: 1 })
    assert.equal(saved.current, false)
    assert.equal(saved.code, code)
    await call('submit_assessment', proposal)
  })
  assert.equal(run.acceptance!.field!.sensitivity?.[0].execution, 'first')
})

test('only current bound script findings and changed, delivered text files can be probed', native, async t => {
  const { run, row, review, logs } = await fixture(t)
  await review(async call => {
    await reveal(call)
    for (const override of [
      { cite: 'E1O' }, { criterion: 'wording' }, { criterion: 'activity' }, { criterion: '@delivery' },
      { read: 1 }, { scoring: {} }, { code: 'print("' + model.apiKey + '")' },
    ]) assert.ok((await call('probe_criterion', { ...probe, ...override })).error)
    const script = row.check.scoring!.scripts!.reader
    row.check.scoring!.scripts!.reader = 'print("unverified")'
    assert.match((await call('probe_criterion', probe)).error, /评分版本/)
    row.check.scoring!.scripts!.reader = script
    const binding = row.candidateVerdict!.binding
    delete row.candidateVerdict!.binding
    assert.match((await call('probe_criterion', probe)).error, /回执/)
    row.candidateVerdict!.binding = binding
    assert.ok(!logs.some(line => line.includes('构造交付')))
    const traceback = await call('probe_criterion', { ...probe, code: 'print(missing_variable)' })
    assert.match(traceback.stderr, /NameError/)
    assert.ok(traceback.error)
    const failures = (await call('acceptance_state')).toolDiagnostics
    assert.partialDeepStrictEqual(failures.at(-1), { tool: 'probe_criterion', stage: 'generate', reason: 'execution' })
    assert.doesNotMatch(JSON.stringify([failures, logs, run.acceptance!.field!.toolDiagnostics]),
      /Traceback|NameError|missing_variable|offline-only|E1[CO]|reader|totals\.json/)
    const rowData = { name: 'example', expected: 'pass', reason: 'why', artifacts: { [file]: '' } }
    const python = (data: unknown) => 'print(' + JSON.stringify(JSON.stringify(data)) + ')'
    for (const bad of [
      'print("not JSON")', 'print("offline-only-"+"fixture")', python([]),
      'print(\'[{"name":"bad","name":"x","reason":"y","expected":"pass","artifacts":{"fixed.txt":"b"}}]\')',
      python([rowData, { ...rowData, name: 'again' }]), python([{ ...rowData, output: 'changed' }]),
      ...[{ 'blob.bin': 'AA==' }, { '../other': 'x' }, { 'source.txt': 'x' }, { [file]: artifacts[file] },
        { [file]: 1 }, {}, { [file]: '\u0000' }].map(artifacts => python([{ ...rowData, artifacts }])),
    ]) {
      const result = await call('probe_criterion', { ...probe, code: bad })
      assert.ok(result.error, bad)
      assert.doesNotMatch(JSON.stringify(result), /fixture|stdout|artifacts.*totals/)
    }
    assert.equal(run.acceptance!.field!.sensitivity, undefined)
    const count = run.acceptance!.field!.toolDiagnostics!.length
    const failed = await call('probe_criterion', { ...probe, code: python([rowData]) })
    assert.partialDeepStrictEqual(failed, { matches: 0, mismatches: 0, unmeasured: 1, variants: [{ actual: 'error' }] })
    assert.equal(run.acceptance!.field!.toolDiagnostics!.length, count)
    await call('submit_assessment', proposal)
  })
})

test('truncation, cancellation and mid-diagnosis evidence changes cannot produce a current result', native, async t => {
  const { run, row, review } = await fixture(t)
  const env = process.env
  t.after(() => { process.env = env })
  process.env = { ...env, HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES: '32' }
  await assert.rejects(review(async call => {
    await reveal(call)
    const result = await call('probe_criterion', probe)
    assert.match(result.error, /截断/)
    assert.doesNotMatch(JSON.stringify(result), /review-only|artifacts/)
  }), /验收尚未完成/)
  process.env = env
  const controller = new AbortController()
  await assert.rejects(review(async call => {
    await call('probe_criterion', probe)
  }, text => {
    if (text.includes('构造交付')) controller.abort()
  }, controller.signal), { name: 'AbortError' })
  await assert.rejects(review(async call => {
    const result = await call('probe_criterion', probe)
    assert.match(result.error, /变化/)
  }, text => {
    if (text.includes('构造交付')) run.acceptance!.status = 'completed'
  }), /验收尚未完成/)
  run.acceptance!.status = 'running'
  await assert.rejects(review(async call => {
    const result = await call('probe_criterion', probe)
    assert.match(result.error, /变化/)
  }, text => {
    if (text.includes('构造交付')) row.grading!.status = 'invalid'
  }), /验收尚未完成/)
  assert.equal(run.acceptance!.field!.sensitivity, undefined)
  assert.deepEqual(run.acceptance!.field!.toolDiagnostics!.map(d => [d.stage, d.kind]), [
    ['generate', 'output_limit'], ['generate', 'interrupted'], ['result', 'changed'],
  ])
})

test('revisiting a failed calculation does not issue a second diagnosis or a proof', native, async t => {
  const { run, review, logs } = await fixture(t)
  await review(async call => {
    const before = await call('acceptance_state')
    const proofs = structuredClone(run.acceptance!.proofs)
    const failed = await call('recompute_records', { cites: ['E1C'], code: 'raise RuntimeError("private-error")' })
    assert.equal(failed.ok, false)
    const saved = await call('read_calculation', { index: failed.index })
    assert.equal(saved.ok, false)
    const after = await call('acceptance_state')
    assert.deepEqual(after.evidence, before.evidence)
    assert.deepEqual(run.acceptance!.proofs, proofs)
    assert.equal(after.toolDiagnostics.length, 1)
    assert.partialDeepStrictEqual(after.toolDiagnostics[0],
      { tool: 'recompute_records', stage: 'execute', reason: 'execution' })
    assert.doesNotMatch(JSON.stringify([logs, after.toolDiagnostics, run.acceptance!.field!.toolDiagnostics]),
      /RuntimeError|private-error|Traceback|E1C/)
    await reveal(call)
    assert.deepEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

test('one variant can expose different outcomes across a passed script group without expanding its permissions', native, async t => {
  const { run, row, logs, review } = await fixture(t, true)
  const original = structuredClone([row, run.executionHistory])
  const which = { cite: 'E1C', criterion: 'sibling' }
  const batch = code
    .replace("'other order', 'pass'", "'other order', {'bundle':'pass'}")
    .replace("'wrong item', 'fail'", "'wrong item', {'sibling':'fail','bundle':'fail'}")
    .replace("'unknown', 'fail'", "'unknown', {'sibling':'fail','bundle':'pass'}")
  await review(async call => {
    await reveal(call)
    const before = await call('acceptance_state')
    const goal = run.goal
    run.goal = 'Different request'
    assert.match((await call('probe_criterion', which)).error, /变化/)
    run.goal = goal
    assert.deepEqual(await call('probe_criterion', which), {
      ...which, diagnosticOnly: true, criteria: ['bundle', 'sibling'],
    })
    assert.deepEqual((await call('probe_criterion', { ...which, criterion: 'separate-params' })).criteria, ['separate-params'])
    assert.deepEqual((await call('probe_criterion', { ...which, criterion: 'separate-modules' })).criteria, ['separate-modules'])
    assert.equal(run.acceptance!.field!.sensitivity, undefined)
    assert.ok(!logs.some(line => line.includes('构造交付')))
    const result = await call('probe_criterion', { ...which, code: batch })
    assert.deepEqual(result.byCriterion, [
      { id: 'bundle', matches: 0, mismatches: 2, unmeasured: 1, observedOnly: 1 },
      { id: 'sibling', matches: 2, mismatches: 0, unmeasured: 1, observedOnly: 1 },
    ])
    assert.partialDeepStrictEqual(result, {
      ...which, current: true, diagnosticOnly: true, matches: 2, mismatches: 0, unmeasured: 1, observedOnly: 1,
    })
    assert.deepEqual(result.variants.map((v: { results: unknown }) => v.results), [
      [{ id: 'bundle', expected: 'pass', actual: 'fail' }, { id: 'sibling', actual: 'pass' }],
      [{ id: 'bundle', expected: 'fail', actual: 'pass' }, { id: 'sibling', expected: 'fail', actual: 'fail' }],
      [{ id: 'bundle', actual: 'fail' }, { id: 'sibling', expected: 'fail', actual: 'fail' }],
      [{ id: 'bundle', expected: 'pass', actual: 'uncertain' }, { id: 'sibling', expected: 'fail', actual: 'uncertain' }],
    ])
    assert.equal(result.variants[0].expected, undefined)
    assert.equal(result.variants[0].actual, 'pass')
    assert.equal(result.variants[2].expected, 'fail')
    assert.doesNotMatch(JSON.stringify(result), /activity|wording|grader-only|separate-|artifacts|proofIds|@delivery/)
    result.variants[1].results[0].actual = 'fail'
    const after = await call('acceptance_state')
    assert.deepEqual(after.evidence, before.evidence)
    assert.deepEqual(after.sensitivity[0].byCriterion, result.byCriterion)
    const reread = await call('probe_criterion', { read: 1 })
    assert.equal(reread.variants[1].results[0].actual, 'pass')
    assert.deepEqual(reread.byCriterion, result.byCriterion)
    assert.deepEqual(await call('submit_assessment', proposal), { saved: true })
  })
  assert.deepEqual(structuredClone([row, run.executionHistory]), original)
  assert.doesNotMatch(JSON.stringify([run.acceptance!.field!.report, logs]), /review-only|wrong item|grader-only|byCriterion/)
})

test('out-of-scope or ambiguous item predictions reject the entire batch', native, async t => {
  const { run, review } = await fixture(t, true)
  const altered = (text: string) => code.replace("'wrong count', 'fail'", "'wrong count', " + text)
  await review(async call => {
    await reveal(call)
    for (const value of ["{}", "[]", "{'sibling':None}", "{'bundle':'uncertain'}", "{'bundle':'fail','activity':'pass'}",
      "{'separate-params':'pass'}", "{'separate-modules':'pass'}", "{'@delivery':'fail'}", "{'wording':'pass'}", "{'__proto__':'fail'}"]) {
      const rejected = await call('probe_criterion', { ...probe, code: altered(value) })
      assert.ok(rejected.error, value)
      assert.doesNotMatch(JSON.stringify(rejected), /grader-only|review-only|stdout/)
      assert.equal(run.acceptance!.field!.sensitivity, undefined)
    }
    const duplicate = 'print(\'[{"name":"n","reason":"r","expected":{"bundle":"fail","bundle":"pass"},"artifacts":{"fixed.txt":"other"}}]\')'
    assert.ok((await call('probe_criterion', { ...probe, code: duplicate })).error)
    assert.equal(run.acceptance!.field!.sensitivity, undefined)
    assert.deepEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

test('an invalid sibling is omitted without changing the ordered script invocation', native, async t => {
  const { row, review } = await fixture(t)
  row.candidateVerdict!.findings!.find(f => f.id === 'sibling')!.invalidCriterion = 'inactive'
  await review(async call => {
    await reveal(call)
    const args = { cite: 'E1C', criterion: 'bundle' }
    assert.deepEqual((await call('probe_criterion', args)).criteria, ['bundle'])
    const rejected = await call('probe_criterion', { ...probe, code: code.replace("'wrong item', 'fail'", "'wrong item', {'sibling':'fail'}") })
    assert.match(rejected.error, /同组/)
    const result = await call('probe_criterion', probe)
    assert.deepEqual(result.variants[1].results, [{ id: 'bundle', expected: 'fail', actual: 'pass' }])
    assert.doesNotMatch(JSON.stringify(result), /sibling|inactive/)
    assert.deepEqual(await call('submit_assessment', proposal), { saved: true })
  })
})

test('editing a nested criterion after restart invalidates its receipt', native, async t => {
  const { run, review } = await fixture(t)
  await assert.rejects(review(async call => {
    await reveal(call)
    await call('probe_criterion', probe)
    throw new Error('interrupt')
  }), /interrupt/)
  run.acceptance = JSON.parse(JSON.stringify(run.acceptance))
  await review(async call => {
    const first = await call('probe_criterion', { read: 1 })
    assert.equal(first.current, true)
    assert.equal(first.byCriterion.length, 2)
    run.acceptance!.field!.sensitivity![0].variants[0].results![1].actual = 'error'
    assert.match((await call('probe_criterion', { read: 1 })).error, /不完整或已变化/)
    assert.deepEqual(await call('submit_assessment', proposal), { saved: true })
  })
})
