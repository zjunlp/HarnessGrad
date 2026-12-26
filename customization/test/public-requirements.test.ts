import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { publicEvidenceTool } from '../src/cooperation-review.ts'
import { publicReference, publicRequirement, publicRequirementStatus } from '../src/public-requirements.ts'

const goal = '处理所有工单。\r\n退款按所附手册分派。\r\n特殊情况须复核。'
const reference = '手册第一版\r\n退款归 RF 组。\r\n物流归 LT 组。'
const authorityQuote = '按所附手册分派'
const requirement = '退款归 RF 组'
const excerpt = { source: 'reference', requirement, authorityQuote }

function register(input = { goal, reference }, citation: object = excerpt) {
  const run: Run = {
    id: 'public-requirements', title: 'Routing', ...input, createdAt: 1, updatedAt: 1,
    mode: 'offline', policy: 'independent', stage: 'validating', phase: 'evaluation',
    harnessVersion: 'fixture', actor: 'offline', planner: 'offline', activities: [], comparisons: [],
  }
  run.acceptance = workspace(run)
  const [condition] = addConditions(run, run.acceptance, [{
    scope: 'required', kind: 'behavior', description: 'private assessment', method: 'private rubric', ...citation,
  }])
  return { run, condition }
}

test('the author can locate an exact clause and its authority without reviewer fields', () => {
  const { run, condition } = register()
  const expected = {
    source: 'reference', referenceClause: requirement, authorityQuote,
    passages: [{ source: 'reference', first: 2, last: 2 }], authorityLines: { first: 2, last: 2 },
  }
  const before = structuredClone(condition)
  assert.deepEqual(publicRequirement(run, condition), expected)
  assert.deepEqual(condition, before)
  assert.deepEqual(publicRequirement(run, { ...condition, passages: undefined, authorityLines: undefined }), expected)
  assert.deepEqual(publicReference(run), { reference })
  run.reference = '新版用户资料。'
  assert.deepEqual(publicReference(run), { reference: run.reference })
  assert.deepEqual(publicRequirement(run, condition), {})
})

test('explicit repeated lines and cross-document prerequisites preserve only public coordinates', () => {
  const passages = [
    { source: 'reference', first: 4, last: 4 },
    { source: 'goal', first: 3, last: 3 },
    { source: 'reference', first: 1, last: 2 },
  ]
  const authorityLines = { first: 4, last: 4 }
  const { run, condition } = register(
    { goal: goal + '\n退款按所附手册分派。', reference: reference + '\n退款归 RF 组。' },
    { passages, authorityLines },
  )
  const stored = {
    ...condition, reason: 'private reason', proofIds: ['private proof'],
    passages: condition.passages!.map(p => ({ ...p, quote: 'private fixture' })),
    authorityLines: { ...authorityLines, detail: 'private comment' },
  }
  assert.deepEqual(publicRequirement(run, stored), {
    source: 'reference', referenceClause: '退款归 RF 组。', authorityQuote: '退款按所附手册分派。',
    passages, authorityLines,
  })
  // Per §3.1, omitting optional line-number coordinates still returns the authorized clause.
  assert.deepEqual(publicRequirement(run, { ...condition, passages: undefined }), {
    source: 'reference', referenceClause: '退款归 RF 组。', authorityQuote: '退款按所附手册分派。',
    authorityLines,
  })
  assert.deepEqual(publicRequirement(run, { ...condition, authorityLines: undefined }), {
    source: 'reference', referenceClause: '退款归 RF 组。', authorityQuote: '退款按所附手册分派。',
    passages,
  })
})

test('changed context, absent authorization and invalid positions cannot reissue a reference clause', () => {
  const { run, condition } = register()
  for (const current of [
    { goal, reference: undefined },
    { goal, reference: reference.replace('第一版', '第二版') },
    { goal: '不要' + goal, reference },
  ]) assert.deepEqual(publicRequirement(current, condition), {})
  for (const changed of [
    { authorityQuote: undefined }, { requirementId: undefined },
    { requirementVersion: undefined }, { requirementVersion: 'stale' },
  ]) assert.deepEqual(publicRequirement(run, { ...condition, ...changed }), {})
  run.reference = undefined
  assert.deepEqual(publicReference(run), {})
})

test('goal clauses retain their locations and become stale when the source moves', () => {
  const { run, condition } = register(undefined, { requirement: '所有工单' })
  assert.deepEqual(publicRequirement(run, condition), {
    source: 'goal', goalClause: '所有工单', passages: [{ source: 'goal', first: 1, last: 1 }],
  })
  assert.equal(publicRequirementStatus({ goal: '重新说明\n' + goal }, condition).availability, 'stale')
  assert.deepEqual(publicRequirement({ goal: '重新说明\n' + goal }, condition), {})
})

test('active credentials and restricted material are withheld even when an excerpt looks harmless', () => {
  const apiKey = 'local-fixture-credential'
  for (const tail of [apiKey, 'token: sk_live_abc123def456', 'Bearer secret-token-123456']) {
    const { run, condition } = register({ goal, reference: reference + '\n' + tail })
    assert.equal(publicRequirementStatus(run, condition, apiKey).availability, 'restricted')
    assert.deepEqual(publicRequirement(run, condition, apiKey), {})
    assert.deepEqual(publicReference(run, apiKey), {})
  }
})

test('version pages expose user material without assessment data and recheck access between pages', async () => {
  const { run } = register({ goal, reference: reference + '\n' + '用户资料'.repeat(1600) })
  const tool = publicEvidenceTool({ run, log() {} }, 'fixture-key')
  const first = await tool.execute({ candidate: 0 }) as { digest: string; next: number; text: string }
  assert.ok(first.next > 0)
  const request = { candidate: 0, offset: first.next, digest: first.digest }
  const last = await tool.execute(request) as { next: null; text: string }
  assert.equal(last.next, null)
  const material = first.text + last.text
  assert.equal(JSON.parse(material).reference, run.reference)
  assert.doesNotMatch(material, /private|authorityQuote|referenceClause|passages/)
  delete run.reference
  const denied = await tool.execute(request) as { error: string }
  assert.ok(denied.error)
  const refreshed = await tool.execute({ candidate: 0 }) as { text: string }
  assert.equal(JSON.parse(refreshed.text).reference, undefined)
})
