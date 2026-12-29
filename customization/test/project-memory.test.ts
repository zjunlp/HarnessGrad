import { packageFixture } from './native-fixture.ts'
import { bindTrial, publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import { digest, installationBinding, taskInput } from '../src/execution.ts'
import { cleanText, publicText } from '../src/knowledge-filter.ts'
import { authorDigest } from '../src/decision-material.ts'
import { memoryTool } from '../src/project-memory.ts'
import { Records } from '../src/records.ts'
import { selectionReview } from '../src/selection-review.ts'
import { selectionTarget } from '../src/selection-target.ts'
import { citedDocuments } from './knowledge-rules-fixture.ts'

function run(id: string, extras: Partial<Run> = {}): Run {
  return {
    id, projectId: 'project-A', stage: 'unchanged', mode: 'offline',
    executionEnvironment: 'fixture-environment',
    createdAt: 1, updatedAt: 2, title: 'PRIVATE title', goal: '工单按顺序分流',
    reference: 'A -> 01', harnessVersion: 'fixture', actor: 'PRIVATE actor', planner: 'PRIVATE planner',
    activities: [{ at: 1, role: 'reviewer', text: 'PRIVATE activity' }],
    ...extras,
  }
}

function skill(name: string): Skill {
  return { name, summary: 'PRIVATE summary', markdown: 'PRIVATE body', files: { 'sample': 'PRIVATE file' } }
}

function answer(output: string): Answer {
  return { output, skillRead: true, durationMs: 3, commands: [{ command: 'PRIVATE command', exitCode: 0 }] }
}

function comparison(kind: Comparison['kind'], prompt: string): Comparison {
  return {
    ...(kind === 'development' && { publicCase: publicRef() }),
    kind, source: kind === 'development' ? 'user' : 'history',
    check: { label: 'PRIVATE label', prompt, expected: prompt + ' expected', purpose: 'PRIVATE purpose', match: 'exact' },
    original: answer(prompt + ' before'),
    candidate: answer(prompt + ' after'),
    originalVerdict: { status: 'fail', reason: 'PRIVATE grade' },
    candidateVerdict: { status: 'pass', reason: 'PRIVATE grade' },
    review: { status: 'accept', reason: 'PRIVATE review' },
  }
}

function fixture(t: TestContext, current = run('current', { stage: 'designing' })) {
  const db = new Records(':memory:')
  t.after(() => db.close())
  const tool = memoryTool(current, db)
  assert.equal(tool.name, 'recall_project')
  async function query(args: Record<string, unknown> = {}) {
    const result = await tool.execute(args)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
    return result as { records: Record<string, unknown>[]; nextOffset?: number }
  }
  return { db, query }
}

test('project recall preserves authorized corrections, reasons and limitations without private revisions', async t => {
  const { db, query } = fixture(t)
  const prior = run('prior', {
    selectionRationale: { decision: 'keep', revision: 1, candidate: 0, reason: 'initial advice' },
    stopReason: 'One edge case was not tested.',
    opinionRevisions: [{ id: 'revision', author: 'user',
      rebuts: 'lead-selection', audience: 'private', at: 2, basis: 'PRIVATE correction', limitations: [] }],
  })
  db.put(prior)
  assert.deepEqual(((await query({ runId: 'prior' })).records[0].opinions as any[]).map(op => op.decision), ['keep'])
  const correction = prior.opinionRevisions![0]
  correction.audience = 'shared'
  correction.basis = 'Evidence missing for the new format'
  correction.limitations = ['Only one format tested']
  db.put(prior)
  const updated = (await query({ runId: 'prior' })).records[0]
  assert.deepEqual((updated.opinions as any[]).map(op => op.decision), ['keep', undefined])
  assert.deepEqual((updated.opinions as any[]).map(op => [op.author, op.text, op.rebuts]), [
    ['planner', 'initial advice', undefined], ['user', correction.basis, 'lead-selection'],
  ])
  assert.deepEqual((updated.opinions as any[])[0].rebuttedBy, [correction.id])
  assert.deepEqual((updated.opinions as any[])[1].limitations, correction.limitations)
  assert.equal((updated.opinions as any[])[0].authorNote, prior.stopReason)
  const [search] = (await query({ query: 'Evidence missing' })).records
  assert.deepEqual((search.opinions as any[]).map(item => [item.id, item.at]), [['lead-selection', undefined], ['revision', 2]])
  prior.opinionRevisions!.push({ id: 'later', author: 'user', audience: 'shared', at: 3,
    supersedes: correction.id, basis: 'Only one case is missing.', limitations: [] })
  db.put(prior)
  const revised = (await query({ runId: 'prior' })).records[0].opinions as any[]
  assert.equal(revised[1].supersededBy, 'later')
  assert.equal(revised[1].text, correction.basis)
  assert.equal(revised[2].supersedes, correction.id)
  prior.stopReason = 'PRIVATE stop reason'
  prior.stopReasonGrants = ['history/deleted']
  db.put(prior)
  const restricted = (await query({ runId: 'prior' })).records[0].opinions as any[]
  assert.equal(restricted[0].authorNote, undefined)
  assert.equal(restricted[0].text, 'initial advice')
  assert.equal(db.get(prior.id)!.selectionRationale?.decision, 'keep')
})

test('selection rechecks failures, signed recommendations and explicit replies, ignoring ordinary notes', t => {
  const { db } = fixture(t)
  const archive = Uint8Array.of(1)
  const row = comparison('development', 'PRIVATE order')
  const saved = run('pick', {
    stage: 'ready', restored: true, delivery: packageFixture(archive), skills: [skill('route')],
    selectedAttempt: 1, comparisons: [row],
  })
  db.put(saved, archive)
  const first = db.selectionReview(saved)!
  assert.deepEqual(first.advice[0].opinions, [])
  row.candidateVerdict!.status = 'fail'
  db.put(saved, archive)
  const changed = db.selectionReview(saved)!
  assert.match(changed.limitations.join(' '), /#1 候选版计分首答未通过/)
  assert.notEqual(first.fingerprint, changed.fingerprint)
  assert.doesNotMatch(JSON.stringify(changed), /PRIVATE/)
  assert.ok('conflict' in db.selectChecked(saved, { expectedReview: first.fingerprint, expectedSelection: null })!)
  saved.opinionRevisions = [{ id: 'comment', author: 'user', at: 20, audience: 'private',
    target: { kind: 'candidate', candidate: 1, side: 'candidate' },
    basis: 'Avoid this candidate at all costs!', limitations: ['Ordinary comment'] }]
  db.put(saved, archive)
  assert.equal(db.selectionReview(saved)!.fingerprint, changed.fingerprint)
  saved.selectionRationale = { candidate: 1, revision: 1, reason: 'Use this version.', decision: 'adopt', at: 21 }
  db.put(saved, archive)
  const signed = db.selectionReview(saved)!
  assert.notEqual(signed.fingerprint, changed.fingerprint)
  saved.attempts = [
    { skills: saved.skills!, changes: [], reason: 'Selected', comparisons: [row] },
    { skills: [], changes: [], reason: 'Unrelated', comparisons: [{ ...row, candidateVerdict: { status: 'fail', reason: 'Other' } }] },
  ]
  saved.opinionRevisions.push({ id: 'other', author: 'user', at: 21, audience: 'shared',
    target: { kind: 'candidate', candidate: 2, side: 'candidate' }, basis: 'Different version.', limitations: [] })
  db.put(saved, archive)
  assert.equal(db.selectionReview(saved)!.fingerprint, signed.fingerprint)
  saved.opinionRevisions.push({ id: 'counter', author: 'user', at: 22, audience: 'shared',
    rebuts: 'lead-selection', basis: 'Keep the original.', limitations: [] })
  db.put(saved, archive)
  const disputed = db.selectionReview(saved)!
  assert.notEqual(disputed.fingerprint, signed.fingerprint)
  saved.opinionRevisions.push({ id: 'amendment', author: 'user', at: 23, audience: 'shared',
    supersedes: 'counter', basis: 'Keep it only in some cases.', limitations: [] })
  db.put(saved, archive)
  const last = db.selectionReview(saved)!
  assert.notEqual(last.fingerprint, disputed.fingerprint)
  assert.deepEqual(last.advice[0].opinions.map(op => op.id), ['lead-selection', 'counter', 'amendment'])
  assert.ok('conflict' in db.selectChecked(saved, { expectedReview: disputed.fingerprint, expectedSelection: null })!)
  assert.equal(db.selectionReceipts(saved.projectId!).length, 0)
  const selected = db.selectChecked(saved, { expectedReview: last.fingerprint, expectedSelection: null })
  assert.ok(selected && !('conflict' in selected) && selected.active)
})

test('host scope gates all lookups before a record body is fetched, including guessed IDs', async t => {
  const { db, query } = fixture(t)
  db.put(run('current'))
  db.put(run('foreign', { projectId: 'B', goal: 'PRIVATE foreign' }))
  db.put(run('unfinished', { stage: 'comparing' }))
  const read = t.mock.method(db, 'get')
  assert.deepEqual(await query(), { records: [] })
  assert.deepEqual(await query({ runId: 'foreign' }), await query({ runId: 'absent' }))
  assert.deepEqual(await query({ projectId: 'B' }), { records: [] })
  assert.equal(read.mock.callCount(), 0)
})

test('index omits original text, search excludes all private fields, detail projects only public evidence', async t => {
  const { db, query } = fixture(t)
  const hidden = comparison('validation', 'PRIVATE holdout')
  const archive = Uint8Array.of(1)
  const prior = run('prior', {
    stage: 'ready', restored: true, delivery: packageFixture(archive),
    trial: '公开工单', question: 'PRIVATE question',
    conclusion: 'PRIVATE conclusion', limitations: ['PRIVATE limitation'], criteria: ['PRIVATE rubric'],
    error: 'PRIVATE diagnostic', original: answer('PRIVATE alias'), candidate: answer('PRIVATE alias'),
    skills: [skill('route')], attempts: [{ reason: 'PRIVATE reason', changes: ['PRIVATE change'],
      answer: answer('PRIVATE prior attempt'), comparisons: [hidden], skills: [skill('old'), skill('route')] }],
    comparisons: [comparison('development', '公开工单'), hidden, comparison('regression', '另一道公开工单')],
  })
  db.put(prior, archive)
  const target = selectionTarget(prior, db)
  assert.ok(target.allowed)
  assert.ok(db.select({ ...prior, selectionReview: selectionReview(prior, target, null, db) }))
  const index = await query({ query: 'ROUTE' })
  assert.equal(index.records.length, 1)
  assert.equal(index.records[0].active, true)
  assert.deepEqual(index.records[0].opinions, [])
  assert.equal(index.records[0].candidateStatus, 'pass')
  assert.deepEqual(index.records[0].skills, ['route', 'old'])
  assert.doesNotMatch(JSON.stringify(index), /工单|A ->|after|expected/)
  assert.deepEqual((await query({ query: 'PRIVATE' })).records, [])
  assert.deepEqual((await query({ query: '另一道' })).records, index.records)
  const [detail] = (await query({ runId: 'prior' })).records
  assert.equal(detail.goal, prior.goal)
  assert.equal(detail.reference, prior.reference)
  const examples = detail.examples as Record<string, unknown>[]
  assert.equal(examples.length, 2)
  assert.equal(examples[0].candidate, '公开工单 after')
  assert.equal(examples[0].expected, '公开工单 expected')
  assert.equal(examples[1].kind, 'regression')
  assert.equal(examples[1].candidate, '另一道公开工单 after')
})

test('project scope follows parent and baseline lookups and stays fixed for the lifetime of a tool', async t => {
  const current = run('current', { stage: 'designing' })
  const { db, query } = fixture(t, current)
  db.put(run('foreign', { projectId: 'B', skills: [skill('PRIVATE baseline')] }))
  db.put(run('project-A'))
  db.put(run('prior', { parentId: 'foreign', baselineId: 'foreign',
    comparisons: [comparison('development', '公开工单')] }))
  assert.equal(db.get('foreign', 'project-A'), undefined)
  assert.equal(db.get('project-A', 'project-A')?.id, 'project-A')
  const get = t.mock.method(db, 'get')
  const [detail] = (await query({ runId: 'prior' })).records
  assert.equal(detail.publicPairs, undefined)
  assert.equal(detail.assessment, 'unmeasured')
  const linked = get.mock.calls.filter(c => c.arguments[0] === 'foreign')
  assert.ok(linked.length)
  assert.ok(linked.every(c => c.arguments[1] === 'project-A' && !c.result))
  current.projectId = 'B'
  assert.deepEqual(await query({ runId: 'foreign' }), { records: [] })
})

test('unpublished task service fields remain private via structural exclusion and credential filtering', async t => {
  const { db, query } = fixture(t)
  const review = comparison('validation', '独立验收题')
  review.check.scoring = {
    criteria: [{ id: 'S', kind: 'python', requirement: 'test', params: { parameters: [{ name: 'private-parameter' }] } }],
    tests: [{ name: 'control', serviceCalls: [{ method: 'POST', path: '/private-call', status: 200 }], expected: { S: 'pass' } }],
  }
  review.check.fileTask = { inputs: {}, outputs: {}, service: {
    initial: 'private-initial', browser: { title: 'private-title', intro: 'private-intro' },
    routes: [{ path: '/private-path', method: 'POST', response: 'private-response',
      label: 'private-label', from: 'private-from', to: 'private-to', expect: 'required' }],
    checks: [{ finalState: 'private-final' }, { method: 'POST', path: '/private-check', count: 2 }],
  } }
  db.put(run('review-run', { comparisons: [review] }))
  const [detail] = (await query({ runId: 'review-run' })).records
  assert.deepEqual(detail.examples, [])
  for (const field of ['initial', 'title', 'intro', '/path', 'response', 'label', 'from', 'to', 'final', '/check', 'parameter', '/call']) {
    const value = field.startsWith('/') ? '/private-' + field.slice(1) : 'private-' + field
    assert.deepEqual((await query({ query: value })).records, [])
    assert.ok(!JSON.stringify(detail).includes(value))
  }
  assert.equal(publicText('POST required 2'), 'POST required 2')
  assert.equal(publicText('Authorization: Bearer secret-token'), undefined)
})

test('rule changes preserve searchable examples and separate first answers from repeats', async t => {
  const { db, query } = fixture(t)
  for (const [id, changed] of [['goal', { goal: '新规则' }], ['reference', { reference: 'A -> 02' }]] as const) {
    const row = comparison('development', 'obsolete')
    row.repetitions = [{
      kind: row.kind, source: row.source, check: row.check, review: row.review,
      executionIds: { candidate: 'repeat-' + id },
      candidate: answer('changed reply'), candidateVerdict: { status: 'fail', reason: 'failed repeat' },
    }]
    db.put(run(id, { ...changed, comparisons: [row] }))
    const [detail] = (await query({ runId: id })).records
    assert.equal(detail.sameRules, false)
    assert.equal(detail[id + 'Changed'], true)
    assert.match(String(detail.warning), /不可直接套用/)
    assert.equal(detail.candidateStatus, 'pass')
    assert.partialDeepStrictEqual((detail.examples as unknown[])[0], {
      candidate: 'obsolete after', candidateStatus: 'pass', repeats: { candidate: { fail: 1 } },
    })
  }
  assert.equal((await query({ query: 'obsolete' })).records.length, 2)
})

test('ablation distinguishes full and reduced combinations without exposing validation answers', async t => {
  const { db, query } = fixture(t)
  db.put(run('smaller', { trial: 'AB', variant: { remove: ['route'] }, skills: [skill('format')],
    comparisons: [comparison('ablation', 'AB'), comparison('validation', 'PRIVATE future')] }))
  const [detail] = (await query({ runId: 'smaller', query: 'route' })).records
  assert.equal(detail.comparison, 'ablation')
  assert.deepEqual(detail.variant, { remove: ['route'] })
  assert.equal(detail.originalStatus, 'fail')
  assert.equal(detail.candidateStatus, 'pass')
  assert.equal((detail.examples as unknown[]).length, 1)
})

test('real credentials are not searchable or visible while ordinary technical prose remains visible', async t => {
  const reference = 'Authorization: Bearer PRIVATE-token'
  const { db, query } = fixture(t, run('current', { reference }))
  const trial = comparison('development', 'safe')
  trial.candidate = answer('api_key=sk-1234567890abcdef')
  trial.original = answer('token: 512, password: required, <thinking>notes</thinking>, /tmp/out.csv')
  db.put(run('masked', { reference, comparisons: [trial] }))
  assert.deepEqual((await query({ query: 'PRIVATE-token' })).records, [])
  assert.deepEqual((await query({ query: 'sk-1234567890abcdef' })).records, [])
  const [detail] = (await query({ runId: 'masked' })).records
  assert.equal(detail.reference, undefined)
  const [row] = detail.examples as Record<string, unknown>[]
  assert.equal(row.candidate, undefined)
  assert.equal(row.original, 'token: 512, password: required, <thinking>notes</thinking>, /tmp/out.csv')
})

test('project memory paginates each run once and rejects malformed selectors', async t => {
  const { db, query } = fixture(t)
  db.put(run('project-A'))
  for (let i = 0; i < 6; i++) db.put(run('past-' + i))
  const first = await query()
  const second = await query({ offset: first.nextOffset })
  assert.equal(first.nextOffset, first.records.length)
  assert.equal(second.nextOffset, undefined)
  const ids = [...first.records, ...second.records].map(r => r.runId)
  assert.deepEqual(ids.sort(), ['past-0', 'past-1', 'past-2', 'past-3', 'past-4', 'past-5', 'project-A'])
  for (const args of [{ offset: -1 }, { runId: '' }, { query: [] }, { fields: ['validation'] }]) {
    assert.deepEqual(await query(args), { records: [] })
  }
})

test('cited snapshot changes preserve earlier cases under their historical conditions', async t => {
  const { db, query } = fixture(t)
  db.put(run('past', {
    ...citedDocuments('earlier'),
    comparisons: [comparison('development', 'outdated')],
  }))
  const [detail] = (await query({ runId: 'past' })).records
  assert.equal(detail.sameRules, false)
  assert.equal(detail.referenceChanged, true)
  assert.equal((detail.examples as any[])[0].prompt, 'outdated')
})

test('recall compares the requested candidate with the current choice and ignores unrelated downloads', async t => {
  const current = run('current', { ...citedDocuments('current'), stage: 'improving' })
  const { db, query } = fixture(t, current)
  const past = citedDocuments('earlier', 'current')
  past.attempts[1].comparisons = [comparison('development', 'same version')]
  db.put(run('past', {
    ...past,
    comparisons: [comparison('development', 'obsolete case')],
  }))
  assert.equal((await query({ runId: 'past' })).records[0].sameRules, false)
  const [matching] = (await query({ runId: 'past', candidate: 2 })).records
  assert.equal(matching.sameRules, true)
  assert.equal((matching.examples as { prompt: string }[])[0].prompt, 'same version')
  current.selectedAttempt = undefined
  db.put(run('browsed', { sources: past.sources, comparisons: [comparison('development', 'open')] }))
  assert.equal((await query({ runId: 'browsed' })).records[0].sameRules, true)
  assert.equal((await query({ runId: 'past', candidate: 2 })).records[0].sameRules, false)
})

test('project memory includes prior development and regression examples while excluding independent checks', async t => {
  const { db, query } = fixture(t)
  db.put(run('past', {
    comparisons: [
      comparison('development', 'Example B'),
      comparison('regression', 'Example C'),
      comparison('validation', 'PRIVATE old'),
      comparison('development', 'ordinary development example'),
    ],
  }))
  assert.deepEqual((await query({ query: 'PRIVATE' })).records, [])
  const [detail] = (await query({ runId: 'past' })).records
  const rows = detail.examples as Record<string, unknown>[]
  assert.equal(rows.length, 3)
  assert.ok(rows.every((r) => r.kind !== 'validation'))
  assert.ok(rows.some((r) => r.prompt === 'ordinary development example'))
})

test('lookup by pinned version identifies the tested candidate and its authenticated reason', async t => {
  const { db, query } = fixture(t)
  const origin = { id: 'rules/route', version: 'v1.2', source: 'team/route' }
  const prior = run('pinned', { attempts: [
    { id: 'a', reason: 'Test the routing example.', changes: [], skills: [{ ...skill('route'), origin }] },
  ] })
  const draft = prior.attempts![0]
  draft.authorDigest = authorDigest(prior, draft)
  db.put(prior)
  assert.equal((await query({ query: origin.version })).records[0].runId, prior.id)
  const [detail] = (await query({ runId: prior.id, query: origin.id })).records
  const [candidate] = detail.candidates as Record<string, unknown>[]
  assert.deepEqual(candidate.versions, [{ catalogId: origin.id, version: origin.version, name: 'route', source: origin.source }])
  assert.equal(candidate.reason, draft.reason)
  draft.reason = 'PRIVATE changed'
  db.put(prior)
  await query({ runId: prior.id })
})

test('specific candidate numbers select their own public comparisons without exposing hidden or final answers', async t => {
  const { db, query } = fixture(t)
  const chosen = comparison('development', 'case')
  const first = { ...chosen, candidate: answer('first answer') }
  db.put(run('multi', {
    selectedAttempt: 2, comparisons: [chosen], skills: [skill('format')],
    attempts: [
      { reason: 'PRIVATE first', changes: [], skills: [skill('format'), skill('route')],
        comparisons: [first, comparison('validation', 'PRIVATE holdout')] },
      { reason: 'PRIVATE second', changes: [], skills: [skill('format')], comparisons: [chosen] },
      { reason: 'PRIVATE incomplete', changes: [], skills: [skill('route')] },
    ],
  }))
  const [summary] = (await query()).records
  assert.ok(!('candidates' in summary))
  const [detail] = (await query({ runId: 'multi' })).records
  assert.equal((detail.examples as Record<string, unknown>[])[0].candidate, 'case after')
  assert.deepEqual((detail.candidates as unknown[])[0], { candidate: 1, selected: false, skills: ['format', 'route'] })
  const [earlier] = (await query({ runId: 'multi', candidate: 1 })).records
  const examples = earlier.examples as Record<string, unknown>[]
  assert.equal(examples.length, 1)
  assert.equal(examples[0].candidate, 'first answer')
  assert.equal(earlier.opinions, undefined)
  assert.deepEqual((await query({ runId: 'multi', candidate: 3 })).records[0].examples, [])
  for (const args of [{ candidate: 1 }, { runId: 'multi', candidate: 4 }, { runId: 'multi', candidate: 1.2 }]) {
    assert.deepEqual(await query(args), { records: [] })
  }
})

test('recall leaves contradictory scores, unfinished cases and unreviewed grades out of public evidence', async t => {
  const { db, query } = fixture(t)
  const same = comparison('development', 'same result')
  const repeat = comparison('development', 'repeat')
  const incomplete = comparison('development', 'no answer')
  const rejected = comparison('development', 'needs review')
  db.put(run('conflicts', {
    comparisons: [
      { ...same, candidate: same.original },
      repeat,
      { ...repeat, kind: 'regression', candidateVerdict: { status: 'fail', reason: 'disputed' } },
      { ...incomplete, original: undefined },
      { ...rejected, review: { status: 'revise', reason: 'revise' } },
    ],
  }))
  const [detail] = (await query({ runId: 'conflicts' })).records
  assert.equal(detail.publicPairs, undefined)
  assert.equal(detail.assessment, 'conflict')
  assert.deepEqual(
    (detail.examples as { assessment: string }[]).map(row => row.assessment),
    ['conflict', 'conflict', 'conflict', 'unmeasured', 'unmeasured'],
  )
  assert.doesNotMatch(JSON.stringify(detail), /originalStatus|candidateStatus/)
  db.put(run('paused', { stage: 'paused', comparisons: [repeat] }))
  const [interrupted] = (await query({ runId: 'paused' })).records
  assert.equal(interrupted.assessment, 'unmeasured')
  assert.equal(interrupted.publicPairs, undefined)
  assert.doesNotMatch(JSON.stringify(interrupted), /originalStatus|candidateStatus/)
})

test('file comparisons use produced files even when the text answers match', async t => {
  const { db, query } = fixture(t)
  const files = (prompt: string, candidate: string): Comparison => {
    const sample = comparison('development', prompt)
    const fileTask = { inputs: { 'in.txt': '123' }, outputs: { 'out.txt': 'correct' } }
    return {
      ...sample,
      check: { ...sample.check, fileTask },
      original: { ...answer('done'), artifacts: { 'out.txt': 'incorrect' } },
      candidate: { ...answer('done'), artifacts: { 'out.txt': candidate } },
    }
  }
  db.put(run('files', { comparisons: [files('identical files', 'incorrect'), files('new files', 'correct')] }))
  const [detail] = (await query({ runId: 'files' })).records
  assert.deepEqual(detail.publicPairs, { total: 1, improved: 1, regressed: 0, original: 0, candidate: 1 })
  assert.equal((detail.examples as { assessment: string }[])[0].assessment, 'conflict')
  assert.doesNotMatch(JSON.stringify(detail), /out\.txt|incorrect/)
})

test('independent checks, delivery trials and search credentials stay out of project memory', async t => {
  const previous = process.env.HG_CUSTOMIZATION_SEARCH_API_KEY
  process.env.HG_CUSTOMIZATION_SEARCH_API_KEY = 'PRIVATE search-credential-fixture'
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_SEARCH_API_KEY
    else process.env.HG_CUSTOMIZATION_SEARCH_API_KEY = previous
  })
  const { db, query } = fixture(t, run('current', {
    comparisons: [{ ...comparison('validation', 'PRIVATE pending'), source: 'agent' }],
  }))
  db.put(run('past', {
    delivery: {
      trial: comparison('development', 'PRIVATE install'),
      trials: [comparison('development', 'PRIVATE install'), comparison('development', 'PRIVATE next install')],
    },
    skills: [skill('PRIVATE search-credential-fixture'), skill('safe')],
    comparisons: [
      comparison('validation', 'PRIVATE pending'),
      { ...comparison('development', '公开检查'), candidate: answer('PRIVATE search-credential-fixture') },
    ],
  }))
  const [detail] = (await query({ runId: 'past' })).records
  assert.deepEqual(detail.skills, ['safe'])
  assert.deepEqual((detail.examples as Comparison[]).map(x => x.candidate), [undefined])
  assert.deepEqual(await query({ query: 'PRIVATE' }), { records: [] })
})

test('experiment memory retains a refutation separately from measurements and requires both current receipts', async t => {
  const { db, query } = fixture(t)
  const row = comparison('development', '公开工单')
  row.executionIds = { original: 'before', candidate: 'after' }
  const prior = run('prior', {
    comparisons: [row],
    attempts: [{
      reason: 'check', skills: [skill('inventory')], changes: [], comparisons: [structuredClone(row)],
      lineage: { base: 0, removed: [], components: [] },
      lessons: [{
        at: 1, revision: 1, conclusion: 'refuted', conditions: '仓库有旧库存', lesson: '无需增加库存',
        evidence: [{ example: 1, control: 0, outcome: 'gain', before: 'before', after: 'after' }],
      }],
    }],
    executionHistory: (['original', 'candidate'] as const).map(side => ({
      id: row.executionIds![side]!, at: 1, scope: 'development', revision: 1, side,
      environment: 'fixture-environment', task: 'test', version: 'v1', components: 'skills', status: 'completed',
      input: taskInput(row.check), answerDigest: digest(row[side]),
    })),
  })
  for (const ticket of prior.executionHistory!) bindTrial(prior, row, ticket)
  db.put(prior)
  const args = { runId: prior.id }
  const report = (await query(args)).records[0]
  assert.match(JSON.stringify(report.experiments ?? []), /refuted/)
  assert.match(JSON.stringify(report.experiments), /gain/)
  assert.equal((report.examples as unknown[]).length, 1)
  const mismatched = structuredClone(prior)
  mismatched.comparisons![0].executionIds = { original: 'different', candidate: 'different' }
  db.put(mismatched)
  assert.equal((await query(args)).records[0].experiments, undefined)
  db.put(prior)
  assert.equal((await query({ query: '无需增加库存' })).records.length, 1)
  const changed = fixture(t, run('changed', { executionEnvironment: 'new-engine' }))
  changed.db.put(prior)
  assert.deepEqual((await changed.query(args)).records[0].experiments, report.experiments)
  const tampered = fixture(t)
  prior.executionHistory![0].answerDigest = 'invalid'
  tampered.db.put(prior)
  assert.equal((await tampered.query(args)).records[0].experiments, undefined)
  assert.equal((await tampered.query({ query: '无需增加库存' })).records.length, 0)
})

test('recall binds each experiment to its explicit control, case and pair of submissions', async t => {
  const { db, query } = fixture(t)
  const row = comparison('development', '公开合并工单')
  const reference = structuredClone(row)
  row.executionIds = { original: 'start', candidate: 'combined' }
  reference.executionIds = { candidate: 'branch' }
  const lesson = '两条规则在已测输入上均通过'
  const prior = run('branches', {
    comparisons: [row],
    attempts: [
      { reason: 'branch', skills: [skill('one')], changes: [], comparisons: [reference] },
      { reason: 'combined', skills: [skill('one'), skill('two')], changes: [], comparisons: [row],
        lineage: { base: 0, removed: [], components: [] },
        lessons: [{
          at: 1, revision: 1, conclusion: 'inconclusive', conditions: '单项输入', lesson,
          evidence: [{ example: 1, control: 1, outcome: 'bothPass', before: 'branch', after: 'combined',
            checkDigest: digest([row.check, row.grading?.version]) }],
        }] },
    ],
    executionHistory: ['start', 'branch', 'combined'].map(id => ({
      id, at: 1, scope: 'development', revision: 1, side: id === 'start' ? 'original' : 'candidate',
      environment: 'fixture-environment', task: 'test', version: 'v1', components: 'skills', status: 'completed',
      input: taskInput(row.check), answerDigest: digest(id === 'start' ? row.original : row.candidate),
    })),
  })
  prior.executionHistory!.forEach((ticket, i) => bindTrial(prior, row, ticket, i))
  db.put(prior)
  const experiments = (await query({ runId: prior.id })).records[0].experiments as {
    control: number; measurements: { outcome: string }[]; lessons: { lesson: string }[]
  }[]
  assert.deepEqual(experiments.map(e => [e.control, e.measurements[0].outcome, e.lessons.length]),
    [[0, 'gain', 0], [1, 'bothPass', 1]])
  assert.equal(experiments[1].lessons[0].lesson, lesson)
  const stale = fixture(t)
  prior.attempts![1].lessons![0].evidence[0].checkDigest = 'old-rules'
  stale.db.put(prior)
  assert.equal((await stale.query({ query: lesson })).records.length, 0)
})

test('knowledge summaries enforce credential and secret hygiene without word-overlap censorship', async t => {
  const prompt = '从 input.json 读取批次，交付 report.json'
  const note = (body: string) => ({ title: '通用规则', body, basis: '总结经验' })
  assert.equal(cleanText(note('核对交付结构与字段类型。')), true)
  assert.equal(cleanText(note('token: 512, password: required, <think>ok</think>, /tmp/out.csv')), true)
  assert.equal(cleanText(note('token = line.strip()')), true)
  for (const secret of ['Authorization: Bearer sk-secret-token', '-----BEGIN PRIVATE KEY-----', 'sk-1234567890abcdef'])
    assert.equal(cleanText(note('内容 ' + secret)), false, secret)
  assert.equal(publicText(prompt), prompt)
  assert.equal(publicText('inspect report.json'), 'inspect report.json')
  assert.equal(publicText('api_key=sk-synthetic-value-9876'), undefined)
})

test('delivery diagnostics require a specific attempt and authorization to its source example', async t => {
  const { db, query } = fixture(t)
  const entry = { component: 'reader', entry: 'scripts/read.py' }
  const row = comparison('development', 'public example')
  const priorRun = run('prior', { delivery: {
    archiveSha256: 'a'.repeat(64), environmentSha256: 'b'.repeat(64), trials: [row],
    history: [{ diagnostics: { probes: [{ ...entry, source: 'agent', stdout: 'prior-only' }] } }],
    diagnostics: { probes: [
      { ...entry, source: 'agent', stdout: 'latest-only' },
      { ...entry, source: 'public', caseId: 'missing', stdout: 'PRIVATE example' },
    ] },
  } })
  const binding = installationBinding(priorRun, 2, 1, row)!
  priorRun.executionHistory = [binding, 'other-scope'].map((id, index) => ({
    id, installation: { binding: id }, scope: 'installation', side: 'candidate', revision: 1, at: 1,
    task: 'public', status: 'failed', version: 'v', input: 'input', components: 'c', environment: 'e',
    trace: { source: 'codex', capture: 'complete', calls: [], reads: [], gaps: [],
      stderr: index ? 'PRIVATE wrong attempt' : 'installation-failure' },
  }))
  db.put(priorRun)
  assert.doesNotMatch(JSON.stringify(await query({ runId: 'prior' })), /prior-only|latest-only|installation-failure/)
  const prior = await query({ runId: 'prior', deliveryAttempt: 1 })
  assert.match(JSON.stringify(prior), /prior-only/)
  assert.doesNotMatch(JSON.stringify(prior), /latest-only/)
  const latest = await query({ runId: 'prior', deliveryAttempt: 2 })
  assert.match(JSON.stringify(latest), /latest-only/)
  assert.match(JSON.stringify(latest), /installation-failure/)
  assert.doesNotMatch(JSON.stringify(latest), /prior-only/)
})
