import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { recordRequirements } from '../src/commission-requirements.ts'
import { scenarioProtocol } from '../src/usage-scenarios.ts'

const goal = '按附件中的分组规则整理。测试三个输入。'
const reference = '退款分到 RF。\n取消分到 CL。'
const key = 'fixture-credential'
const rule = { source: 'reference', first: 1, last: 1, authorityQuote: '按附件中的分组规则整理。', comparison: '检查退款分组。' }
const measurements = [{ quote: '测试三个输入。', count: 3, side: 'selected', scope: 'all', unit: 'inputs' }]
function project(): Run {
  return { id: 'offline', title: goal, mode: 'offline', stage: 'planning', createdAt: 1, updatedAt: 1,
    planner: 'stub', actor: 'stub', activities: [], harnessVersion: '1', goal, reference, trial: '退款', expected: 'RF', exact: true,
    conversation: { revision: 2, messages: [] } }
}

test('optional interpretations cite the original and updates leave earlier tasks and explicit conditions untouched', async () => {
  const run = project()
  const tool = recordRequirements(run, key, () => false)
  assert.equal(scenarioProtocol(run), undefined)
  const requirements = [rule]
  await tool.execute({ requirements, measurements })
  const first = run.interpretation!
  const prior = scenarioProtocol(run)!
  assert.partialDeepStrictEqual(first, {
    version: 1, revision: 2,
    requirements: [{ quote: '退款分到 RF。', comparison: rule.comparison, authorityQuote: rule.authorityQuote }],
    measurements: [{ count: 3 }],
  })
  await tool.execute({ requirements })
  assert.equal(run.interpretationHistory, undefined)
  run.protocol = prior
  const changed = { requirements: [{ ...rule, comparison: '同时区分退款与取消。' }] }
  await assert.rejects(tool.execute(changed), /reason/)
  assert.equal(run.interpretation, first)
  await tool.execute({ ...changed, reason: '核对了例外。' })
  assert.deepEqual(run.interpretationHistory, [first])
  assert.partialDeepStrictEqual(run.interpretation, { version: 2, reason: '核对了例外。', measurements: first.measurements })
  assert.equal(prior.interpretationVersion, 1)
  assert.equal(scenarioProtocol(run)?.interpretationVersion, 2)
  assert.equal(prior.requirements[0].comparison, rule.comparison)
  assert.equal(scenarioProtocol(run)?.requirements[0].comparison, changed.requirements[0].comparison)
  assert.partialDeepStrictEqual(run, { goal, reference, trial: '退款', expected: 'RF', exact: true })
  await tool.execute({ requirements: [], reason: '撤回不确定的解释。' })
  assert.equal(run.interpretation?.requirements, undefined)
  assert.deepEqual(run.interpretation?.measurements, first.measurements)
  assert.deepEqual(scenarioProtocol(run)?.requirements, [])
})

test('only delivered user messages support an interpretation and malformed partial changes are atomic', async () => {
  const run = project()
  const message = { id: 'm1', runId: run.id, text: '用大写分组。', state: 'read' as const, createdAt: 1 }
  const requirements = [{ source: 'goal', messageId: message.id, quote: message.text, comparison: '大写分组。' }]
  const tool = recordRequirements(run, key, () => false)
  await assert.rejects(tool.execute({ requirements }), /送达/)
  run.conversation!.messages.push({ ...message, delivery: 'delivered' })
  await assert.rejects(tool.execute({ requirements, measurements: [{ ...measurements[0], quote: '四个' }] }))
  await assert.rejects(tool.execute({ requirements: [{ ...rule, authorityQuote: '未提供' }] }))
  await assert.rejects(tool.execute({ requirements: [{ ...rule, comparison: key }] }))
  assert.equal(run.interpretation, undefined)
  await tool.execute({ requirements })
  assert.partialDeepStrictEqual(run.interpretation, { version: 1, requirements })
  run.conversation!.closingCutoffSequence = 1
  await assert.rejects(tool.execute({ measurements }), /停止/)
  assert.equal(run.interpretationHistory, undefined)
})
