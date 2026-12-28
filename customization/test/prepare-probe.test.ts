import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import type { EvaluationFile } from '../src/acceptance-resources-contract.ts'
import { publicFiles } from '../src/file-task.ts'
import { prepareProbe } from '../src/prepare-probe.ts'
import { createDirectComparison } from '../src/trials.ts'

function fixture() {
  const run: Run = {
    id: 'local', title: 'test', createdAt: 0, updatedAt: 0, stage: 'planning',
    mode: 'offline', planner: 'fixture', actor: 'fixture', harnessVersion: '1', activities: [],
    goal: 'Read the file and return the record number.',
  }
  const apiKey = 'offline-fixture-key'
  const files: EvaluationFile[] = [
    { id: 'input', name: 'data.bin', content: 'AAE=', encoding: 'base64' },
    { id: 'answer', name: 'number.txt', content: '0001' },
    { id: 'secret', name: 'private.txt', content: apiKey },
    { id: 'revoked', name: 'old.txt', content: 'old', developmentFiles: [{ groupId: 'gone', caseId: 'gone' }] },
  ]
  const read = (id: string) => files.find(file => file.id === id)
  const author = { apiKey, read, fallback: 'delegate' as const }
  const reviewer = { apiKey, read, fallback: 'observe' as const, task: { reviewExchangeId: 'exchange-1' } }
  const independent = { ...author, acceptance: { space: workspace(run), scoring: (value: unknown) => value } }
  return { run, author, reviewer, independent }
}

test('the same task and reference bind to the actual source without putting the answer in actor input', async () => {
  const { run, author, reviewer, independent } = fixture()
  const args = {
    prompt: run.goal, inputFileIds: ['input'], expectedFileId: 'answer', exact: true,
    fileTask: { reply: 'required' }, provenance: { source: 'worksheet' },
  }
  for (const options of [author, reviewer, independent]) {
    const prepared = await prepareProbe(run, args, options)
    assert.equal(prepared.mode, 'direct')
    const { preview, spec } = prepared
    assert.equal(preview.kind, options === independent ? 'validation' : 'development')
    assert.equal(preview.source, options === reviewer ? 'reviewer' : 'agent')
    assert.equal(preview.reviewExchangeId, options === reviewer ? 'exchange-1' : undefined)
    assert.equal(preview.check.expected, '0001')
    assert.equal(preview.check.provenance?.source, 'worksheet')
    assert.deepEqual(preview.check.trialMaterials?.files?.map(f => [f.id, f.use]), [['input', 'input'], ['answer', 'expected']])
    const actor = publicFiles(preview.check)
    assert.deepEqual(actor?.inputs, { 'data.bin': 'AAE=' })
    assert.deepEqual(actor?.encodings, { 'data.bin': 'base64' })
    assert.doesNotMatch(JSON.stringify(actor), /0001|number.txt/)
    assert.equal(preview.sample, undefined)
    let verified = 0
    const verify = async (row: typeof preview) => { verified++; return row }
    const bound = { ...spec, purpose: 'Check leading zeros', checkRoster: true }
    await assert.rejects(createDirectComparison(run, { ...bound, prior: [preview.check] }, verify, preview), /已有相同输入/)
    const saved = await createDirectComparison(run, bound, verify, preview)
    assert.equal(verified, 1)
    assert.equal(saved.sample?.source, preview.source)
    assert.equal(saved.check.purpose, bound.purpose)
  }
})

test('probe defaults differ only when a grader was omitted and material authorization is still required', async () => {
  const { run, author, reviewer, independent } = fixture()
  const args = { prompt: run.goal, inputFileIds: ['input'] }
  for (const options of [author, reviewer, independent]) {
    const result = await prepareProbe(run, args, options)
    assert.equal(result.mode, options === reviewer ? 'observe' : 'delegated')
    await assert.rejects(prepareProbe(run, { ...args, inputFileIds: ['revoked'] }, options), /授权/)
    await assert.rejects(prepareProbe(run, { ...args, expectedFileId: 'secret' }, options), /凭据/)
    await assert.rejects(prepareProbe(run, { ...args, observeOnly: true, expectedFileId: 'answer' }, options), /observeOnly/)
    await assert.rejects(prepareProbe(run, { ...args, observeOnly: true, evidenceIds: ['missing'] }, options), /资料不可用/)
  }
  await assert.rejects(prepareProbe(run, {
    ...args, source: 'a', provenance: { source: 'b' },
  }, reviewer), /来源.*冲突/)
})
