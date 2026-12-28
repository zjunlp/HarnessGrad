import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Answer, Comparison, Verdict } from '../contract.ts'
import { scoringConflict } from '../src/assessment-score.ts'
import { grade } from '../src/checks.ts'
import { contrastStatus } from '../src/evidence-overlap.ts'
import { observations } from '../src/evaluation/bindings.ts'
import { scoringInputs as observedInputs } from '../src/evaluation/model-files.ts'
import {
  currentGrading, diagnosticControls, evaluateAnswers, prepareGrading, rebindVerdict, type GradingContext,
} from '../src/evaluation/engine.ts'
import { bindScoring, scoringInputs } from '../src/evaluation/plan.ts'
import { reviewFileProbe } from '../src/file-probes.ts'
import { filePrompt, publicFiles } from '../src/file-task.ts'

const request = {
  model: { model: 'fixture', apiKey: 'offline-only', baseUrl: 'https://fixture.invalid' },
  signal: new AbortController().signal,
}
const left = 'included.txt', right = 'excluded.txt'
const all = { [left]: 'A', [right]: 'B\nC' }
const requirement = 'Partition the input without duplication into included.txt and excluded.txt.'
const artifacts = (files: Record<string, string>): Answer => ({
  output: '', durationMs: 1, skillRead: null, artifacts: files,
  executions: [{ kind: 'node', status: 'succeeded', entry: 'private-entry', component: 'private-component' }],
})
function fixture(joint = false): Comparison {
  return {
    kind: 'validation', source: 'user',
    check: {
      label: 'private-label', purpose: 'partition', expected: 'private-reference',
      prompt: 'Process the batch.', match: 'rubric',
      fileTask: {
        actorView: 'daily', outputMode: 'fixed',
        inputs: { 'source.txt': 'A\nB\nC', 'image.bin': 'AQIDBA==' },
        deliverables: [left, right], outputs: {}, encodings: { 'image.bin': 'base64' },
        service: { routes: [{ method: 'GET', path: '/private-page', response: 'unvisited' }] },
      },
      scoring: {
        criteria: [
          { id: 'included', kind: 'model', requirement, path: left, expected: 'included records',
            ...(joint && { contextFiles: [right] }) },
          { id: 'excluded', kind: 'model', requirement, path: right, expected: 'excluded records' },
        ],
      },
    },
    original: artifacts({ ...all }), candidate: artifacts({ ...all }),
  }
}

type Submitted = {
  id: string
  text: string
  inventory: { present: string[]; missing: string[]; extra: number | null; replyPresent: boolean }
  contextFiles?: Record<string, string>
}
type Context = {
  target: { kind: string; path?: string }
  answers: Submitted[]
  inputs: Record<string, unknown>
  reads: string[]
}
function judge(inspect: (context: Context, answer: Submitted) => Verdict['status']): GradingContext {
  return {
    ...request,
    grade: input => grade(input, async ({ context }) => {
      const data = context as Context
      assert.doesNotMatch(JSON.stringify(context), /private-|AQIDBA|unvisited|candidate|original|durationMs|skillRead/)
      const verdicts = data.answers.map(answer => ({
        id: answer.id, requirement: 1, status: inspect(data, answer), lines: [1], reason: 'checked',
      }))
      return { verdicts: verdicts.reverse() }
    }),
  }
}

test('independent review sees declared reads and original inputs, a daily actor receives no collection hints', async () => {
  const { check } = fixture(true)
  check.scoring!.tests = [{ name: 'author-control', artifacts: all, expected: { included: 'pass' } }]
  const result = await reviewFileProbe({
    ...request, goal: requirement, userProvided: true, previous: [], check,
  }, async ({ context }) => {
    assert.doesNotMatch(JSON.stringify(context), /author-control|AQIDBA/)
    assert.partialDeepStrictEqual(context, {
      sources: { 'inputs/source.txt': '[1] A\n[2] B\n[3] C', outputNames: '[1] included.txt\n[2] excluded.txt' },
      scoringInputs: {
        deliveryPaths: [left, right],
        methods: [
          { id: 'included', reads: ['prompt', 'inputs', 'inventory', 'reply', 'artifact:' + left, 'artifact:' + right] },
          { id: 'excluded', reads: ['prompt', 'inputs', 'inventory', 'reply', 'artifact:' + right] },
          { id: '@delivery', reads: ['inventory', 'reply'] },
        ],
      },
    })
    return { issues: [] }
  })
  assert.equal(result.status, 'accept')
  const prompt = filePrompt(check.prompt, publicFiles(check))
  assert.match(prompt, /source.txt/)
  assert.doesNotMatch(prompt, /included|excluded|author-control|private-reference|unvisited/)
})

test('a judge distinguishes an unmatched lookup from a prompted fixed path', async () => {
  for (const outputMode of ['open', 'fixed'] as const) {
    const row = fixture()
    delete row.check.fileTask!.actorView
    row.check.fileTask!.outputMode = outputMode
    row.candidate = artifacts({ [left]: 'A', 'another.txt': 'B\nC' })
    const ctx = judge((data, answer) => {
      assert.partialDeepStrictEqual(data, {
        promptedPaths: outputMode === 'open' ? [] : [left, right], outputMode, promptedReply: null,
      })
      assert.deepEqual(answer.inventory.missing, [right])
      assert.deepEqual(answer.inventory.present, outputMode === 'open' ? ['another.txt', left] : [left])
      return 'pass'
    })
    await prepareGrading(row, ctx)
    const [verdict] = await evaluateAnswers(row, ['candidate'], ctx)
    assert.equal(verdict.status, outputMode === 'open' ? 'uncertain' : 'fail')
  }
})

test('two local judges see the full manifest, never sibling content, extra file names or hidden references', async () => {
  const row = fixture()
  row.check.conditions = ['Batch A']
  row.check.doubts = ['Confirm the batch date']
  row.check.provenance = { source: 'private-submitter' }
  row.original = artifacts({ [left]: 'A', 'private-extra': 'private-extra-body' })
  row.original.extraArtifactCount = 2
  row.original.output = 'private-chat'
  row.check.scoring!.tests = [{ name: 'complete', artifacts: all, expected: { included: 'pass', excluded: 'pass' } }]
  const seen: Submitted[] = []
  const ctx = judge((data, answer) => {
    assert.partialDeepStrictEqual(data, {
      inputs: { 'source.txt': 'A\nB\nC', 'image.bin': { scope: 'metadata', bytes: 4 } },
      deliveryPaths: [left, right], replyMode: 'optional', actorView: 'daily',
      sourceRequirement: requirement,
      conditions: ['Batch A'], doubts: ['Confirm the batch date'],
    })
    assert.equal(answer.contextFiles, undefined)
    assert.deepEqual(data.reads, ['prompt', 'inputs', 'inventory', 'reply', 'artifact:' + data.target.path])
    if (data.target.path === left) {
      assert.equal(answer.text, '[1] A')
      assert.doesNotMatch(JSON.stringify(data), /\[1\] B|excluded records/)
    } else {
      assert.equal(answer.text, '[1] B\n[2] C')
      assert.doesNotMatch(JSON.stringify(data), /\[1\] A|included records/)
    }
    seen.push(answer)
    return 'pass'
  })
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  assert.equal(seen.length, 2)
  const [missing, complete] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  assert.equal(seen.length, 5)
  assert.deepEqual(seen.filter(a => a.inventory.missing.length).map(a => a.inventory), [
    { present: [left], missing: [right], extra: 3, replyPresent: true },
  ])
  assert.equal(complete.status, 'pass')
  assert.deepEqual(missing.findings?.map(f => f.status), ['pass', 'fail', 'fail'])
  assert.deepEqual(missing.binding!.observations[1].modelReads, [])
  assert.deepEqual(complete.binding!.observations[1].modelReads, record.methods[1].reads)
  assert.notDeepEqual(missing.binding!.observations[0], complete.binding!.observations[0])
  assert.doesNotMatch(JSON.stringify([missing.binding, complete.binding, record]), /private-|AQIDBA|unvisited|source.txt/)
})

test('joint review uses the original list to detect an omitted record even when every submitted row is valid', async () => {
  const row = fixture(true)
  row.original!.artifacts![right] = 'B'
  const ctx = judge((data, answer) => {
    assert.deepEqual(answer.inventory, { present: [left, right], missing: [], extra: 0, replyPresent: false })
    if (data.target.path === right) {
      assert.equal(answer.contextFiles, undefined)
      return 'pass'
    }
    const rows = answer.text.slice(4) + '\n' + answer.contextFiles![right]
    return rows === data.inputs['source.txt'] ? 'pass' : 'fail'
  })
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated')
  ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  assert.deepEqual(row.originalVerdict.findings?.map(f => f.status), ['fail', 'pass', 'pass'])
  assert.equal(row.candidateVerdict.status, 'pass')
  assert.equal(scoringConflict(row), false)
  assert.equal(scoringConflict({ ...row, check: { ...row.check, scoring: undefined } }), false)
  assert.notDeepEqual(row.originalVerdict.binding!.observations[0], row.candidateVerdict.binding!.observations[0])
  assert.throws(() => rebindVerdict(row, 'candidate', row.originalVerdict!, ctx), /不能复用/)
  const [diagnostic] = await diagnosticControls(row, [{
    name: 'missing row', artifacts: row.original!.artifacts, expected: { included: 'fail' },
  }], ctx)
  assert.equal(diagnostic.passed, true)
  assert.deepEqual(diagnostic.observations?.[0], row.originalVerdict.binding!.observations[0])
  const restored: Comparison = JSON.parse(JSON.stringify(row))
  assert.equal(currentGrading(restored, ctx), true)
  restored.grading!.methods[0].reads!.pop()
  assert.equal(currentGrading(restored, ctx), false)
  await assert.rejects(evaluateAnswers(restored, ['candidate'], ctx), /固定/)
})

test('presence, empty files and unavailable joint content are separate observations', async () => {
  const row = fixture(true)
  row.original = artifacts({ [left]: 'A' })
  row.candidate = artifacts({ [left]: 'A', [right]: '' })
  const ctx = judge((data, answer) => {
    assert.equal(data.answers.length, 1)
    assert.deepEqual(answer.inventory.missing, [])
    if (data.target.path === right) {
      assert.equal(answer.text, '[1] ')
      return 'pass'
    }
    assert.equal(data.target.path, left)
    assert.deepEqual(answer.contextFiles, { [right]: '' })
    return 'fail'
  })
  await prepareGrading(row, ctx)
  const [missing, empty] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  assert.deepEqual(missing.findings?.map(f => f.status), ['uncertain', 'fail', 'fail'])
  assert.deepEqual(empty.findings?.map(f => f.status), ['fail', 'pass', 'pass'])
  assert.equal(empty.findings?.[1].modelInput, 'supplied')
  const invalid = fixture(true)
  invalid.original!.artifactEncodings = { [right]: 'base64' }
  invalid.original!.artifacts![right] = 'AQIDBA=='
  invalid.check.scoring!.criteria[0].requiredFiles = [right]
  invalid.candidate = row.original
  await prepareGrading(invalid, ctx)
  const [binary, required] = await evaluateAnswers(invalid, ['original', 'candidate'], ctx)
  assert.deepEqual(binary.findings?.map(f => f.status), ['uncertain', 'fail', 'pass'])
  assert.deepEqual(required.findings?.map(f => f.status), ['uncertain', 'fail', 'fail'])
  assert.equal(required.findings?.[0].modelInput, 'skipped')
})

test('empty deliveries use their own manifest in controls, paired grading and citations', async () => {
  const row = fixture()
  row.check.scoring!.criteria = [row.check.scoring!.criteria[0]]
  row.check.fileTask!.deliverables = [left]
  row.check.scoring!.tests = [{ name: 'no records', artifacts: { [left]: '' }, expected: { included: 'pass' } }]
  row.original = artifacts({ [left]: '' })
  row.candidate = artifacts({ [left]: ' ' })
  const sizes: number[] = []
  const ctx: GradingContext = { ...request, grade: input => grade(input, async ({ context }) => {
    const { answers } = context as Context
    sizes.push(answers.length)
    return { verdicts: answers.map(({ id, inventory, text }) => {
      assert.deepEqual(inventory.present, [left])
      return { id, requirement: 1, status: text === '[1] ' ? 'pass' : 'fail', lines: [], reason: 'checked bytes' }
    }) }
  }) }
  assert.equal((await prepareGrading(row, ctx)).status, 'validated')
  ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  assert.equal(row.originalVerdict.status, 'pass')
  assert.equal(row.candidateVerdict.status, 'fail')
  assert.deepEqual(row.originalVerdict.findings?.[0].evidence, { source: 'answer', lines: [] })
  assert.deepEqual(sizes, [1, 2])
  assert.equal(currentGrading(row, ctx), true)
})

test('an absent optional reply supplies no model input and cannot certify the task alone', async () => {
  const row = fixture()
  row.check.fileTask = { inputs: { note: 'source' }, outputs: {}, reply: 'optional' }
  row.check.scoring = {
    criteria: [{ id: 'reply', kind: 'model', expected: 'short', requirement: 'brevity' }],
    tests: [{ name: 'omitted', expected: { reply: 'not_applicable' } }],
  }
  row.candidate = artifacts({})
  const ctx = judge(() => assert.fail('the empty reply should not reach a judge'))
  const plan = await prepareGrading(row, ctx)
  assert.equal(plan.status, 'validated', plan.reason)
  ;[row.candidateVerdict] = await evaluateAnswers(row, ['candidate'], ctx)
  assert.equal(row.candidateVerdict.status, 'uncertain')
  const reply = row.candidateVerdict.findings![0]
  assert.equal(reply.outcome, 'not_applicable')
  assert.equal(observedInputs(row, 'candidate')!.methods[0].modelInput, 'skipped')
  delete reply.modelInput
  assert.equal(observedInputs(row, 'candidate')!.methods[0].modelReads, undefined)
})

test('only declared text siblings are available to a joint model check', () => {
  const { check } = fixture(true)
  check.fileTask!.deliverables!.push('out.bin')
  check.fileTask!.encodings!['out.bin'] = 'base64'
  const item = check.scoring!.criteria[0]
  for (const paths of [[], [left], ['source.txt'], ['absent'], ['out.bin'], [right, right]]) {
    item.contextFiles = paths
    assert.throws(() => bindScoring(check), /contextFiles/)
  }
  item.contextFiles = [right]
  item.kind = 'text'
  assert.throws(() => bindScoring(check), /contextFiles/)
  item.kind = 'model'
  delete item.path
  item.requiredFiles = [right]
  assert.doesNotThrow(() => bindScoring(check))
  assert.deepEqual(scoringInputs(check).methods[0].reads, ['prompt', 'inputs', 'inventory', 'reply', 'output', 'artifact:' + right])
})

test('only a joint content check can witness a controlled change to a sibling file', async () => {
  const row = fixture(true)
  const contrast = {
    criterion: 'included', positive: 1, negative: 2,
    hypothesis: 'the two lists omit a record', derivation: 'remove C',
  }
  const origin = { requirement, method: 'original' as const, records: [], contrasts: [contrast] }
  row.review = {
    status: 'accept', reason: 'independent partition check', covers: [requirement], origins: [origin],
    controls: [
      { name: 'complete', artifacts: all, expected: { included: 'pass' } },
      { name: 'one omitted', artifacts: { ...all, [right]: 'B' }, expected: { included: 'fail' } },
    ],
  }
  const ctx = judge((_, answer) => answer.contextFiles![right] === all[right] ? 'pass' : 'fail')
  const record = await prepareGrading(row, ctx)
  assert.equal(record.status, 'validated', record.reason)
  assert.equal(contrastStatus(row, origin, contrast), 'verified')
  record.methods.find(m => m.id === 'included')!.reads = []
  assert.equal(contrastStatus(row, origin, contrast), 'unverified')
})

test('control reuse tracks actual inputs, the inventory and each declared read, independently of unseen contents', async () => {
  const row = fixture()
  row.check.scoring!.tests = [{ name: 'both', artifacts: all, expected: { included: 'pass', excluded: 'pass' } }]
  const calls: string[] = []
  const ctx = judge(({ target }) => {
    calls.push(target.path!)
    return 'pass'
  })
  async function prepare(expected: string[]) {
    calls.length = 0
    const prior = row.grading && JSON.parse(JSON.stringify(row.grading))
    delete row.grading
    const record = await prepareGrading(row, ctx, prior)
    assert.equal(record.status, 'validated', record.reason)
    assert.deepEqual(calls, expected)
    return record
  }
  await prepare([left, right])
  await prepare([])
  row.check.label = 'new display label'
  await prepare([])
  row.grading!.checks[0].observations!.find(o => o.id === 'included')!.sha256 = 'stale'
  assert.equal(currentGrading(row, ctx), false)
  await prepare([left])
  row.grading!.checks[0].actual.excluded = 'fail'
  assert.equal(currentGrading(row, ctx), false)
  await prepare([right])
  row.check.scoring!.tests![0].artifacts = { ...all, [right]: 'C\nB' }
  assert.deepEqual((await prepare([right])).checks[0].retained, ['included'])
  row.check.scoring!.criteria[0].contextFiles = [right]
  await prepare([left])
  row.check.scoring!.tests![0].artifacts = { ...all }
  await prepare([left, right])
  row.check.scoring!.tests![0].artifacts!['private-extra'] = 'private-content'
  await prepare([left, right])
  row.check.fileTask!.inputs['source.txt'] += '\nD'
  await prepare([left, right])
  row.check.fileTask!.inputs['image.bin'] = 'BQYHCA=='
  await prepare([left, right])
})

test('a file-based reply sees its own inventory but no file contents unless explicitly joined', async () => {
  const row = fixture()
  row.check.scoring!.criteria.unshift({ id: 'reply', kind: 'model', requirement, expected: 'Summarize the partition.' })
  row.original!.output = row.candidate!.output = 'All accounted for.'
  row.original!.artifacts![right] = 'B'
  row.candidate!.extraArtifactCount = 1
  const ctx = judge(({ target, answers }, answer) => {
    if (target.kind === 'reply') {
      assert.equal(answers.length, 2)
      assert.equal(answer.contextFiles, undefined)
      assert.equal(answer.inventory.replyPresent, true)
    }
    return 'pass'
  })
  const record = await prepareGrading(row, ctx)
  const [first, second] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
  assert.equal(first.status, 'pass')
  assert.equal(second.status, 'fail')
  const equalInventory = { ...row.candidate!, extraArtifactCount: 0 }
  assert.deepEqual(observations(row.check, equalInventory, record.methods)[0], first.binding!.observations[0])
  assert.notDeepEqual(first.binding!.observations[0], second.binding!.observations[0])
})
