import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { runSession } from '../src/planner.ts'
import { Records, terminal } from '../src/records.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import { Workflow } from '../src/workflow.ts'
import { fixtureOrigin } from './discovery-fixture.ts'
import { createOfflinePiSdkStub, startFakeOpenAIServer } from './trial-session-fixture.ts'
import { makeEngines, makeRuntime, tempDir } from './workflow-fixture.ts'

test('a reviewer import is immediately usable by the author and the resulting candidate is reviewable', async t => {
  const dir = tempDir(t)
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_DIR: dir, HG_CUSTOMIZATION_RESEARCH: 'on' }
  t.after(() => { process.env = env })
  await createOfflinePiSdkStub(t, dir)
  const remote = fixtureOrigin()
  const records = new Records(join(dir, 'db'))
  records.saveDiscoverySettings({ enabled: ['github'], marketplaces: [] })
  const query = 'https://github.com/team/rules/tree/main/skills/sample-table'
  const tool = (name: string, args: Record<string, unknown> = {}) => ({ tool: { name, args } })
  let id = ''
  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn, lastToolResult }) => {
    const previous = () => JSON.parse(lastToolResult!.text)
    if (isPeer) {
      switch (turn) {
        case 1: return tool('search_plugins', { query })
        case 2: return tool('inspect_plugin', { id: previous().candidates[0].id })
        case 3: return tool('import_plugin', { inspectionId: previous().inspectionId })
        case 4:
          id = previous().components[0].catalogId
          return { text: 'Try ' + id }
        case 5: return tool('read_review_material')
        case 6:
          assert.match(previous().text, /Use the supplied table/)
          assert.match(previous().text, /case,A/)
          return tool('run_review_trial', { prompt: 'another case', side: 'candidate' })
        default: return { text: 'Reviewed the candidate.' }
      }
    }
    switch (turn) {
      case 1: return tool('tool_search', { query: 'search_skills', limit: 1 })
      case 2: return tool('tool_search', { query: 'inspect_skill', limit: 1 })
      case 3: return tool('prepare_trial')
      case 4: return tool('request_review', { candidate: 0, question: 'Find a public lookup component.' })
      case 5:
        assert.equal(previous().reply, 'Try ' + id)
        return tool('search_skills', { query: 'sample-table' })
      case 6:
        assert.equal(previous()[0]?.id, id)
        return tool('inspect_skill', { id })
      case 7:
        assert.match(previous().markdown, /Use the supplied table/)
        return tool('propose_candidate', { catalogIds: [id], reason: 'Try the suggested table.' })
      case 8: return tool('request_review', { candidate: 1, question: 'Check the selected table.' })
      default: return tool('finish', { candidate: 0, reason: 'Keep the original.' })
    }
  })
  const runtime = makeRuntime()
  runtime.planner = { ...runtime.planner, baseUrl, wireApi: 'openai-completions' }
  const trials: string[] = []
  const engines = makeEngines({ session: runSession, discoveryTransport: () => remote.io })
  engines.actors.codex!.answer = async ({ prompt, skills }) => {
    if (skills?.length) {
      assert.equal(skills[0].origin?.id, id)
      trials.push(prompt)
    }
    return { output: 'OK', skillRead: Boolean(skills?.length) }
  }
  const flow = new Workflow(runtime, records, engines)
  t.after(async () => {
    await flow.close()
    records.close()
  })
  const started = flow.start({
    goal: 'Read the public table', trial: 'lookup case', policy: 'trial', goalAllowOutboundSearch: true,
    materialGroups: [{ id: 'development-inputs', purpose: 'development', label: 'public', allowOutboundSearch: true }],
  })
  const run = await new Promise<Run>(resolve => {
    const off = records.watch(started.id, row => {
      if (terminal(row.stage)) {
        off()
        resolve(row)
      }
    })
  })
  assert.equal(run.stage, 'unchanged', run.error)
  assert.deepEqual(trials, ['lookup case', 'another case'])
  assert.deepEqual(run.discoveries?.map(item => item.catalogId), [id])
  const restored = RunCatalog.forRun(records.get(run.id)!, records)
  assert.deepEqual(restored.read(id), run.attempts![0].skills[0])
})
