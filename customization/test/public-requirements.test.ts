import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { addConditions, workspace } from '../src/acceptance-evidence.ts'
import { publicEvidenceTool } from '../src/cooperation-review.ts'
import { publicReference } from '../src/public-requirements.ts'

const goal = '处理所有工单。\r\n退款按所附手册分派。\r\n特殊情况须复核。'
const reference = '手册第一版\r\n退款归 RF 组。\r\n物流归 LT 组。'

test('the public reference preserves line endings and withholds credentials', () => {
  const apiKey = 'local-fixture-credential'
  assert.deepEqual(publicReference({ reference }, apiKey), { reference })
  assert.deepEqual(publicReference({}, apiKey), {})
  for (const tail of [apiKey, 'token: sk_live_abc123def456', 'Authorization: Bearer secret-token-123456'])
    assert.deepEqual(publicReference({ reference: reference + '\n' + tail }, apiKey), {})
})

test('version pages expose user material without assessment data and recheck access between pages', async () => {
  const run: Run = {
    id: 'public-requirements', title: 'Routing', goal, reference: reference + '\n' + '用户资料'.repeat(1600),
    createdAt: 1, updatedAt: 1, mode: 'offline', policy: 'independent', stage: 'validating', phase: 'evaluation',
    harnessVersion: 'fixture', actor: 'offline', planner: 'offline', activities: [], comparisons: [],
  }
  addConditions(run, workspace(run), [{
    scope: 'required', kind: 'behavior', description: 'private assessment', method: 'private rubric',
    source: 'reference', requirement: '退款归 RF 组', authorityQuote: '按所附手册分派',
  }])
  const tool = publicEvidenceTool({ run, log() {} }, 'fixture-key')
  const first = await tool.execute({ candidate: 0 }) as { digest: string; next: number; text: string }
  assert.ok(first.next > 0)
  const request = { candidate: 0, offset: first.next, digest: first.digest }
  const last = await tool.execute(request) as { next: null; text: string }
  assert.equal(last.next, null)
  const material = first.text + last.text
  assert.equal(JSON.parse(material).reference, run.reference)
  assert.doesNotMatch(material, /private assessment|private rubric|authorityQuote|passages/)
  delete run.reference
  const denied = await tool.execute(request) as { error: string }
  assert.ok(denied.error)
  const refreshed = await tool.execute({ candidate: 0 }) as { text: string }
  assert.equal(JSON.parse(refreshed.text).reference, undefined)
})
