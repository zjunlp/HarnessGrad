import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import type { Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { cleanResearchTool, runCleanOutboundResearch } from '../src/clean-research.ts'
import { checkSessionDependencies, checkSessionOutboundSearch, effectiveOutboundPolicy, hostedSearchPermitted, outboundAuthorizedContext } from '../src/controls.ts'
import { Records } from '../src/records.ts'
import { researchInputs, researchWorkspace } from '../src/research-workspace.ts'
import { Workflow } from '../src/workflow.ts'
import { makeRuntime, makeEngines, tempDir } from './workflow-fixture.ts'

const root = { id: 'development-inputs', purpose: 'development' }
const original = {
  goal: 'audit labels', dailyRequest: 'check this', trial: 'sample', expected: 'RFC 3339', exact: true,
  fileTask: { inputs: { 'log.txt': 'input fragment' }, outputs: { 'answer.txt': 'answer fragment' }, reply: 'required' },
  reference: 'confidential EUR 100 CHAPTER 3',
}

function setup(t: TestContext) {
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_RESEARCH: 'on', HG_CUSTOMIZATION_SEARCH_PROVIDER: 'native' }
  const records = new Records(join(tempDir(t), 'runs.sqlite'))
  records.claimNext = () => undefined
  const runtime = makeRuntime()
  const flow = new Workflow(runtime, records, makeEngines())
  const app = api(flow)
  const url = '/api/customization/runs'
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
    process.env = env
  })
  async function post(payload: object, path = '', code = 202) {
    const response = await app.inject({ method: 'POST', url: url + path, payload })
    assert.equal(response.statusCode, code, response.body)
    return response.json<Run>()
  }
  function read(run: Run) {
    const clues = outboundAuthorizedContext(records.get(run.id)!, records)
    assert.ok(clues.allowed)
    return clues
  }
  return { flow, records, post, read, request: { signal: t.signal, model: runtime.planner } }
}

test('all is scoped to the submitted development revision, including its actual criteria and output files', async t => {
  const { flow, records, post, read, request } = setup(t)
  const run = await post({ ...original, research: 'all', materialGroups: [
    { id: 'standards', purpose: 'development', mandatory: true,
      cases: [{ id: 'public', prompt: 'section', expected: 'ISO 8601' }] },
  ] })
  assert.equal(run.researchScope?.mode, 'direct')
  assert.ok(checkSessionOutboundSearch(run, records).allowed)
  assert.ok(hostedSearchPermitted(run, records))
  const added = await post({ operationId: randomUUID(), text: 'internal message' }, '/' + run.id + '/messages')
  assert.equal(added.researchScope?.mode, 'isolated')
  assert.equal(hostedSearchPermitted(added, records), false)
  const result = await runCleanOutboundResearch({
    run: records.get(run.id)!, records, request, signal: t.signal, log() {},
    session: async s => {
      const { authorizedForOutbound: clues } = s.context as { authorizedForOutbound: {
        scoring: { exact: boolean }; expected: string; cases: { expected: string }[]; attachments: { name: string; id: string }[]
      } }
      assert.equal(clues.expected, original.expected)
      assert.equal(clues.scoring.exact, true)
      assert.equal(clues.cases[0].expected, 'ISO 8601')
      assert.doesNotMatch(JSON.stringify(s.context), /internal message/)
      const file = clues.attachments.find(file => file.name === 'answer.txt')!
      const workspace = researchWorkspace({ runId: run.id, ...researchInputs(records.get(run.id)!, records) })
      assert.deepEqual(workspace.list().map(f => f.name), ['log.txt'])
      assert.equal(workspace.select([file.id])?.[0].content, 'answer fragment')
      const read = s.tools.find(item => item.name === 'read_search_attachment')!
      assert.partialDeepStrictEqual(await read.execute({ id: file.id }), { content: 'answer fragment' })
      await s.tools.find(item => item.name === 'finish_public_research')!.execute({ summary: 'Done' })
    },
  })
  assert.equal(result.ok, true, result.reason)
  await flow.cancel(run.id)
  const next = await post({ parentId: run.id, expected: 'internal answer', exact: true })
  assert.equal(next.researchScope?.mode, 'isolated')
  const retained = read(next)
  assert.equal(retained.expected, undefined)
  assert.equal(retained.scoring, undefined)
  assert.equal(retained.reference, original.reference)
  assert.equal(retained.attachments?.length, 2)
  assert.equal(retained.cases[0].expected, 'ISO 8601')
  await flow.cancel(next.id)
  const last = await post({ parentId: next.id, dailyRequest: 'internal', reference: original.reference })
  assert.equal(read(last).reference, undefined)
  assert.equal(read(last).dailyRequest, undefined)
  assert.equal(read(last).trial, original.trial)
  flow.updateRunControls(run.id, { action: 'revoke_material', groupId: root.id })
  assert.equal(read(last).trial, undefined)
  assert.equal(read(last).cases[0].expected, 'ISO 8601')
})

test('only selected fields, excerpts and attachments reach the isolated researcher', async t => {
  const { records, post, read, request } = setup(t)
  const run = await post({ ...original, research: 'selected', materialGroups: [
    { ...root, searchInputs: [{ field: 'trial' }, { field: 'reference', range: [21, 30] },
      { field: 'input', file: 'log.txt', range: [0, 5] }] },
    { purpose: 'development', cases: [{ prompt: 'internal rubric source', expected: 'ISO 8601' }],
      searchInputs: [{ field: 'expected', caseIndex: 0 }] },
  ] })
  assert.equal(run.researchScope?.mode, 'isolated')
  assert.equal(read(run).reference, 'CHAPTER 3')
  assert.ok(run.researchScope?.clues.some(item => item.includes('参考资料（选段')))
  const tool = cleanResearchTool({
    run, records, signal: t.signal, request, log() {},
    session: async s => {
      const context = JSON.stringify(s.context)
      assert.match(context, /CHAPTER 3/)
      assert.match(context, /ISO 8601/)
      assert.doesNotMatch(context, /RFC|fragment|internal rubric source|audit labels|confidential|check this|answer.txt/)
      const list = s.tools.find(t => t.name === 'list_research_files')!
      const { files } = await list.execute({}) as { files: { id: string }[] }
      assert.equal(files.length, 1)
      const read = s.tools.find(t => t.name === 'read_search_attachment')!
      assert.partialDeepStrictEqual(await read.execute({ id: files[0].id }), { content: 'input' })
      const workspace = researchWorkspace({ runId: run.id, ...researchInputs(records.get(run.id)!, records) })
      assert.equal(workspace.select([files[0].id])?.[0].content, 'input')
      if (process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN) {
        const analysis = s.tools.find(t => t.name === 'analyze_python')!
        assert.partialDeepStrictEqual(await analysis.execute({
          materials: ['reference'], fileIds: [files[0].id], code: 'print(reference, workspace["log.txt"])',
        }), { stdout: 'CHAPTER 3 input\n' })
      }
      await s.tools.find(t => t.name === 'finish_public_research')!.execute({ summary: 'Done' })
    },
  })!
  assert.ok('error' in (await tool.execute({ query: 'caller text' }) as object))
  const result = await tool.execute({}) as { ok: boolean; reason?: string }
  assert.equal(result.ok, true, result.reason)
  if (process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN)
    assert.deepEqual(records.get(run.id)?.evidence?.[0].materialRanges, [{ field: 'reference', range: [21, 30] }])
  await post({ ...original, materialGroups: [{ ...root, searchInputs: [{ field: 'input', file: 'answer.txt' }] }] }, '', 400)
  await post({ ...original, materialGroups: [{ ...root, searchInputs: [{ field: 'reference', range: [0, 101] }] }] }, '', 400)
  await post({ ...original, research: 'all', goalAllowOutboundSearch: false }, '', 400)
  await post({ ...original, research: 'all', materialGroups: [{ ...root, searchInputs: [{ field: 'reference' }] }] }, '', 400)
})

test('a continuation can grant a retained original without granting history or reinstating an optional trial', async t => {
  const { flow, records, post, read } = setup(t)
  const parent = await post({ ...original, trialMandatory: false })
  await flow.cancel(parent.id)
  const next = await post({ parentId: parent.id, research: 'selected', materialGroups: [
    { ...root, searchInputs: [{ field: 'reference' }] },
  ] })
  assert.equal(next.trial, undefined)
  assert.deepEqual(read(next), { allowed: true, reference: original.reference, messages: [], cases: [] })
  await flow.cancel(next.id)
  const third = await post({ parentId: next.id, research: 'all' })
  assert.equal(read(third).reference, original.reference)
  assert.equal(read(third).dailyRequest, original.dailyRequest)
  assert.equal(read(third).trial, undefined)
  flow.updateRunControls(parent.id, { action: 'revoke_material', groupId: root.id })
  assert.equal(outboundAuthorizedContext(records.get(third.id)!, records).allowed, false)
})

test('dependency policy remains independent of a live search stop, including on repeated continuations', async t => {
  const { flow, records, post } = setup(t)
  const run = await post({ ...original, research: 'all' })
  flow.updateRunControls(run.id, { action: 'restrict_outbound', outboundPolicy: { research: false } })
  assert.equal(checkSessionDependencies(run, records).allowed, true)
  assert.equal(checkSessionOutboundSearch(records.get(run.id), records).allowed, false)
  await flow.cancel(run.id)
  const second = await post({ parentId: run.id })
  await flow.cancel(second.id)
  const third = await post({ parentId: second.id })
  assert.equal(third.researchScope?.mode, 'off')
  assert.equal(checkSessionDependencies(third, records).allowed, true)
  flow.updateRunControls(run.id, { action: 'restrict_outbound', outboundPolicy: { toolNetwork: false } })
  assert.equal(checkSessionDependencies(third, records).allowed, false)
})

test('research off excludes all search even after authorized messages without disabling models or dependency access', async t => {
  const { records, post, request } = setup(t)
  const start = await post({ ...original, research: 'off' })
  const run = await post({ operationId: randomUUID(), text: 'public message', allowOutboundSearch: true }, '/' + start.id + '/messages')
  const policy = effectiveOutboundPolicy(run, records)
  assert.equal(run.researchScope?.mode, 'off')
  assert.equal(policy.remoteModel, true)
  assert.equal(policy.toolNetwork, true)
  assert.equal(hostedSearchPermitted(run, records), false)
  assert.equal(checkSessionOutboundSearch(run, records).allowed, false)
  assert.equal(outboundAuthorizedContext(run, records).allowed, false)
  assert.equal(cleanResearchTool({ run, request, records, signal: t.signal, session: async () => assert.fail(), log() {} }), undefined)
})
