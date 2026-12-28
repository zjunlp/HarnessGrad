import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import type { Answer, Check, Comparison } from '../contract.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { digest, taskInput } from '../src/execution.ts'
import { readScoring } from '../src/evaluation/plan.ts'
import { runScript } from '../src/evaluation/script.ts'
import type { Criterion } from '../src/evaluation/types.ts'

const native = {
  skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap',
}
const criterion: Criterion = {
  id: 'count',
  requirement: 'Report all records',
  kind: 'python',
  script: 'audit',
}
const check: Check = {
  label: 'private label',
  purpose: 'private purpose',
  prompt: 'Export the active records.',
  match: 'rubric',
  expected: 'private answer key',
  fileTask: {
    inputs: { 'source.txt': 'A\nB\n', 'data.bin': 'AQID' },
    outputs: { 'report.txt': 'private report', 'out.bin': 'cHJpdmF0ZQ==' },
    encodings: { 'data.bin': 'base64', 'out.bin': 'base64' },
  },
}
const answer: Answer = {
  output: 'complete',
  artifacts: { 'report.txt': 'A\n', 'out.bin': 'BAUG', 'private.extra': 'extra' },
  extraArtifactCount: 2,
  durationMs: 1423,
  skillRead: true,
  skillReads: ['private-component'],
  commands: [{ command: 'private-command', exitCode: 0 }],
  executions: [
    { component: 'private-component', entry: 'private-entry', kind: 'python', status: 'succeeded' },
  ],
}
const base = { check, answer, criteria: [criterion] }
const success = `def grade(task, answer, params):
    return {"count": {"status": "pass", "reason": "matched", "evidence": "one record"}}`

function env(t: TestContext, name: string, value: string) {
  const previous = process.env[name]
  process.env[name] = value
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
}

test('no local Python fallback when isolation is unavailable, and aborted work stays cancelled', async (t) => {
  env(t, 'HG_BWRAP_BIN', '/missing-evaluation-binary')
  const [result] = await runScript({ ...base, signal: t.signal, code: success })
  assert.equal(result.status, 'uncertain')
  assert.equal(result.outcome, 'error')
  assert.doesNotMatch(result.reason, /missing-evaluation|private/)
  await assert.rejects(runScript({ ...base, signal: AbortSignal.abort(), code: success }), {
    name: 'AbortError',
  })
})

test(
  'documented evaluator, adapter and all controls run as submitted for both anonymous sides',
  native,
  async (t) => {
    const doc = readFileSync(
      new URL('../../docs/customization/script-evaluation.md', import.meta.url),
      'utf8',
    )
    const prompt = doc.split('```text\n')[1].split('\n```')[0]
    const scoring = readScoring(JSON.parse(doc.split('```json\n')[1].split('\n```')[0]))
    const sources = doc
      .split('```python\n')
      .slice(1)
      .map((s) => s.split('\n```')[0])
    assert.deepEqual(sources, [scoring.criteria[0].modules?.inventory, scoring.scripts?.compare])
    const ctx = {
      signal: t.signal,
      model: { model: 'fixture', apiKey: 'unused', baseUrl: 'https://fixture.invalid' },
      grade: async () => assert.fail('No model grading expected'),
    }
    const row: Comparison = {
      source: 'user',
      kind: 'development',
      check: { ...check, fileTask: undefined, prompt, scoring },
      original: { output: '0012\n0456', skillRead: false, durationMs: 4 },
      candidate: { output: '0012\n0034', skillRead: true, durationMs: 9 },
    }
    const record = await prepareGrading(row, ctx)
    assert.equal(record.status, 'validated', record.reason)
    assert.equal(record.checks.length, 3)
    const [left, right] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
    assert.equal(left.status, 'pass')
    assert.equal(left.findings?.[0].metric?.value, 0)
    assert.equal(right.status, 'fail')
    assert.equal(right.findings?.[0].observation, '1 missing, 1 extra')
    assert.equal(right.findings?.[0].metric?.value, 2)
  },
)

test(
  'submitted modules have independent scopes, read-only bindings and no host imports',
  native,
  async (t) => {
    const module = `from __future__ import annotations
from dataclasses import dataclass
@dataclass
class Result:
    rows: int
def evaluate():
    return Result(3)
`
    const code = `def grade(task, answer, params):
    assert 'Result' not in globals()
    try:
        evaluators['audit'] = None
    except TypeError:
        pass
    else:
        raise AssertionError()
    try:
        evaluators['audit'].evaluate = None
    except TypeError:
        pass
    else:
        raise AssertionError()
    n = evaluators['audit'].evaluate().rows
    return {key: dict(status='pass', reason='count', evidence=str(n)) for key in task['criteria']}`
    const criteria = [
      { ...criterion, modules: { audit: module } },
      { ...criterion, id: 'other', modules: { audit: module.replace('Result(3)', 'Result(5)') } },
      { ...criterion, id: 'broken', modules: { audit: 'import private_missing_evaluator' } },
    ]
    const results = await runScript({ ...base, code, criteria, signal: t.signal })
    assert.deepEqual(
      results.map((r) => r.observation),
      ['3', '5', undefined],
    )
    assert.equal(results[2].outcome, 'error')
    assert.doesNotMatch(JSON.stringify(results), /private_missing_evaluator/)
  },
)

test(
  'isolated adapter receives one projected answer and returns evidence and an independently named metric',
  native,
  async (t) => {
    const metric = { name: 'records', unit: 'rows', direction: 'higher' } as const
    const params = { rows: 2 }
    const code = `
import os, sys

def count_records(text):
    return len(text.splitlines())

def grade(task, answer, params):
    assert sys.flags.isolated and 'HG_CUSTOMIZATION_API_KEY' not in os.environ
    assert task == {"prompt": "Export the active records.", "criteria": ["count", "binary"],
                    "inputs": {"source.txt": "A\\nB\\n", "data.bin": bytes([1,2,3])}}
    assert answer == {"output": "complete", "extraArtifactCount": 3,
                      "artifacts": {"report.txt": "A\\n", "out.bin": bytes([4,5,6])}}
    count = count_records(answer["artifacts"]["report.txt"])
    return {"binary": {"status": "pass", "reason": "width", "evidence": "three bytes"},
            "count": {"status": "pass" if count == params["rows"] else "fail", "reason": "row count",
                      "evidence": f"found {count}", "value": count}}
`
    const results = await runScript({
      ...base,
      code,
      criteria: [
        { ...criterion, params, metric },
        { ...criterion, params: { ...params }, id: 'binary', requirement: 'Three bytes' },
      ],
      signal: t.signal,
    })
    assert.deepEqual(
      results.map((r) => [r.id, r.status, r.outcome]),
      [
        ['count', 'fail', 'fail'],
        ['binary', 'pass', 'pass'],
      ],
    )
    assert.deepEqual(results[0].metric, { ...metric, value: 1 })
    assert.equal(results[0].observation, 'found 1')
    assert.equal(results[1].requirement, 'Three bytes')
    assert.doesNotMatch(JSON.stringify(results), /private/)
  },
)

test(
  'different parameters and trace access get separate isolated processes, preserving criterion order',
  native,
  async (t) => {
    const code = `
from pathlib import Path
def grade(task, answer, params):
    marker = Path("per-run")
    assert not marker.exists()
    marker.touch()
    visible = "executions" in answer
    if visible:
        assert task["criteria"] == ["tool"]
        assert answer["executions"] == [{"kind":"python","status":"succeeded"}]
    elif params:
        assert task["criteria"] == ["other"] and params == {"mode": 2}
    else:
        assert task["criteria"] == ["count", "format"]
    return {k: {"status":"pass", "reason":"checked", "evidence":str(visible)}
            for k in task["criteria"]}
`
    const criteria = [
      criterion,
      { ...criterion, id: 'tool', trace: true },
      { ...criterion, id: 'other', params: { mode: 2 } },
      { ...criterion, id: 'format', trace: false, params: {} },
    ]
    const results = await runScript({ ...base, code, criteria, signal: t.signal })
    assert.deepEqual(
      results.map((r) => r.observation),
      ['False', 'True', 'False', 'False'],
    )
    assert.deepEqual(
      results.map((r) => r.id),
      criteria.map((c) => c.id),
    )
  },
)

test(
  'clarification, applicability and missing evidence stay distinct from measured failures',
  native,
  async (t) => {
    const names = ['uncertain', 'clarify', 'not_applicable', 'error']
    const results = await runScript({
      ...base,
      check: { ...check, fileTask: undefined },
      answer: { output: 'text only', skillRead: false, durationMs: 0 },
      criteria: names.map((id) => ({ ...criterion, id })),
      signal: t.signal,
      code: `def grade(task, answer, params):
    assert not task["inputs"] and not answer["artifacts"]
    return {k: {"status": k, "reason": "not scored", "evidence": "no input"} for k in task["criteria"]}`,
    })
    assert.deepEqual(
      results.map((r) => r.outcome),
      names,
    )
    assert.ok(results.every((r) => r.status === 'uncertain' && !r.metric))
  },
)

test(
  'bad rows and undeclared metrics never certify a result or obscure a valid sibling',
  native,
  async (t) => {
    const ids = ['missing', 'noEvidence', 'badStatus', 'badMetric', 'noMetric', 'extraField', 'valid']
    const results = await runScript({
      ...base,
      criteria: ids.map((id) => ({
        ...criterion,
        id,
        ...(id === 'noMetric' && { metric: { name: 'n', unit: 'items', direction: 'higher' as const } }),
      })),
      signal: t.signal,
      code: `def grade(task, answer, params):
    item = {"status":"pass","reason":"ok","evidence":"present"}
    return {"noEvidence":dict(item,evidence=" "), "badStatus":dict(item,status="approved"),
            "badMetric":dict(item,value=1), "noMetric":item, "extraField":dict(item,unknown=1),
            "valid":item}`,
    })
    assert.equal(results.at(-1)?.status, 'pass')
    assert.ok(results.slice(0, -1).every((r) => r.status === 'uncertain' && r.outcome === 'error'))
  },
)

test('a scoring reason may contain literal markup', native, async (t) => {
  const reason = '<thinking>example</thinking>'
  const code = success.replace('matched', reason)
  const [result] = await runScript({ ...base, code, signal: t.signal })
  assert.equal(result.status, 'pass')
  assert.equal(result.reason, reason)
})

test(
  'invalid output, an exception or an incomplete run cannot produce a grade or expose stderr',
  native,
  async (t) => {
    const [invalid] = await runScript({
      ...base,
      code: success,
      signal: t.signal,
      criteria: [{ ...criterion, params: { limit: Infinity } }],
    })
    assert.equal(invalid.outcome, 'error')
    env(t, 'HG_CUSTOMIZATION_TEST_API_KEY', 'private-canary-123')
    const bad = [
      'raise RuntimeError("private exception")',
      success + '\nprint("extra output")',
      success + '\nimport sys\nsys.stdout.buffer.write(bytes([255]))',
      success + '\nimport json\nprint(json.dumps(grade({}, {}, {})))\nraise SystemExit(0)',
      success.replace('"count"', '"foreign"'),
      success.replace('"status":', '"value":float("inf"), "status":'),
      success.replace('"matched"', '"private-" + "canary-123"'),
    ]
    for (const code of bad) {
      const [result] = await runScript({ ...base, code, signal: t.signal })
      assert.equal(result.status, 'uncertain')
      assert.equal(result.outcome, 'error')
      assert.doesNotMatch(JSON.stringify(result), /private|RuntimeError|extra output/)
    }
    env(t, 'HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES', '16')
    const [truncated] = await runScript({ ...base, code: success, signal: t.signal })
    assert.equal(truncated.outcome, 'error')
    assert.match(truncated.reason, /截断/)
  },
)

test('the existing sandbox deadline also covers grader code', native, async (t) => {
  env(t, 'HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS', '150')
  const code = 'import time\ntime.sleep(10)\n' + success
  const [result] = await runScript({ ...base, code, signal: t.signal })
  assert.equal(result.outcome, 'error')
  assert.equal(result.status, 'uncertain')
  assert.match(result.reason, /超时/)
})

test('service-aware controls replay real transitions without sharing service evidence with sibling scripts', native, async t => {
  const call = { method: 'POST' as const, path: '/approve', status: 200 }
  const service = { initial: 'draft', routes: [
    { method: call.method, path: call.path, from: 'draft', to: 'approved', response: 'private' },
  ] }
  const criteria = [{ ...criterion, serviceTrace: true }, { ...criterion, id: 'blind' }]
  const code = `def grade(task, answer, params):
    assert "executions" not in answer
    if task["criteria"] == ["blind"]:
        assert "service" not in answer
        return {"blind":{"status":"pass","reason":"isolated","evidence":"absent"}}
    assert task["criteria"] == ["count"]
    trace = answer["service"]
    assert set(trace) == {"initial", "state", "calls"}
    assert all(set(row) == {"method","path","status","from","to"} for row in trace["calls"])
    match = trace["state"] == answer["output"] and len(trace["calls"]) == 1
    return {"count":{"status":"pass" if match else "fail", "reason":"checked","evidence":"replayed"}}`
  const task = { ...check, fileTask: { inputs: {}, outputs: {}, service } }
  const reply = { output: 'approved', skillRead: null, durationMs: 1, service: { state: 'approved', calls: [call] } }
  const results = await runScript({ check: task, answer: reply, code, criteria, signal: t.signal })
  assert.deepEqual(results.map(r => r.observation), ['replayed', 'absent'])
  const scoring = readScoring({ criteria: [criteria[0]], scripts: { audit: code }, tests: [
    { name: 'yes', output: 'approved', serviceCalls: [call], expected: { count: 'pass' } },
    { name: 'no', output: 'approved', serviceCalls: [], expected: { count: 'fail' } },
  ] })
  const row: Comparison = { source: 'user', kind: 'development', check: { ...task, scoring }, original: reply }
  const ctx = { signal: t.signal, model: { model: 'fixture', apiKey: 'unused', baseUrl: '' } }
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  assert.equal(record.checks.length, 2)
  await assert.rejects(evaluateAnswers(row, ['original'], ctx), /封存/)
  row.executionIds = { original: 'attempt' }
  const [graded] = await evaluateAnswers(row, ['original'], { ...ctx, receipts: [{
    id: 'attempt', side: 'original', task: 'test', version: 'v1', at: 1, status: 'completed', scope: 'validation',
    revision: 1, input: taskInput(row.check), environment: 'host', components: 'bundle', answerDigest: digest(reply),
    receipt: { operationId: 'op', attemptId: 'attempt', sessionId: 's', version: 'v1',
      requestDigest: 'request', evidenceDigest: 'evidence', complete: true, cleanupPending: false },
  }] })
  assert.equal(graded.status, 'pass')
  assert.equal(graded.binding?.integrity, 'verified')
})

test('an isolated file check can use the actual text and binary outputs without naming them up front', native, async t => {
  const [result] = await runScript({
    ...base, signal: t.signal,
    check: { ...check, fileTask: { inputs: {}, outputs: {}, outputMode: 'open' } },
    answer: { ...answer, artifacts: { 'notes': 'A', 'folder/image': 'BAUG' }, artifactEncodings: { 'folder/image': 'base64' } },
    code: `def grade(task, answer, params):
    assert answer["artifacts"] == {"notes": "A", "folder/image": bytes([4, 5, 6])}
    assert answer["extraArtifactCount"] == 2
    return {"count": {"status": "pass", "reason": "received both outputs", "evidence": "one text file and one binary file"}}`,
  })
  assert.equal(result.status, 'pass', result.reason)
})
