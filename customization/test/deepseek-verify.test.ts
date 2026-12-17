import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { runDeepSeekActor } from '../src/deepseek-actor.ts'
import { deepseekMcpServers, deepseekMcpTool, recordDeepseekMcp } from '../src/deepseek-mcp.ts'
import { deepseekInstallation } from '../src/deepseek-runtime.ts'
import { verifyDeepSeekInstall } from '../src/deepseek-verify.ts'
import { deliverBundle } from '../src/delivery.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { localMcpConfig, mcpServerId, portableMcpConfig } from '../src/mcp.ts'
import { nativeFixture, pinnedLauncher } from './native-fixture.ts'

const harness = 'deepseek-harness'
const native = nativeFixture(harness)
const entry = 'scripts/server.py'
const info = { harness, decision: 'check', checked: 0, passed: 0 } as const
function service(name: string): Skill {
  return {
    name, kind: 'mcp', summary: 'Fixture', entry,
    markdown: '---\nname: ' + name + '\ndescription: Test discovery.\n---\nUse the native tool.\n',
    files: { [entry]: mcpScript(name, 'Uppercase.', 'def handle(text):\n    return text.upper()') },
  }
}

test('DSH uses only local Cordis entries, keeps long server names distinct and records public names', () => {
  const skills = ['a', 'b'].map(suffix => service('case-' + 'x'.repeat(47) + suffix))
  const ids = skills.map(s => mcpServerId(s.name, harness))
  assert.notEqual(ids[0], ids[1])
  const overlay = portableMcpConfig(skills, harness)
  assert.doesNotMatch(overlay, /!!js|credential:|https?:|\/run\/bwrap/)
  const [{ insert }] = JSON.parse(overlay)
  assert.equal(insert.length, 2)
  for (const [i, item] of insert.entries()) {
    assert.equal(item.name, '@deepseek-ai/dsh-mcp-client')
    assert.equal(item.config.serverName, ids[i])
    assert.match(ids[i], /^[A-Za-z0-9_-]{1,32}$/)
    assert.equal(item.config.transport, 'stdio')
    assert.equal(item.config.command, 'bwrap')
    assert.ok(item.config.args.includes('.agents/skills/' + skills[i].name))
    assert.ok(item.config.args.includes('--disable-userns'))
    assert.equal(item.config.failOnStartupError, true)
  }
  assert.equal(JSON.parse(localMcpConfig(skills, harness))[0].insert[0].config.command, '/run/bwrap')
  const [{ prefix }] = deepseekMcpServers(skills)
  const entry = 'read-file_abc123fed321'
  assert.deepEqual(deepseekMcpTool(prefix + entry, skills), { component: skills[0].name, entry })
  const events: string[] = []
  for (const name of [prefix, prefix + 'a/b', prefix + 'x'.repeat(64), 'mcp__hg_other__run'])
    recordDeepseekMcp(name, 'completed', skills, (_, status) => events.push(status))
  for (const state of ['completed', 'error', undefined] as const)
    recordDeepseekMcp(prefix + 'run', state, skills, (_, status) => events.push(status))
  assert.deepEqual(events, ['succeeded', 'failed', 'unknown'])
})

test('DSH checks a clean ZIP offline and uses the restored MCP and AGENTS through the real CLI', native, async t => {
  const { bin, version } = deepseekInstallation()
  const launcher = pinnedLauncher(t, harness, version)
  const policy: Skill = {
    name: 'policy', kind: 'instruction', summary: 'Rule',
    markdown: '---\nname: policy\ndescription: Report rules.\n---\nFollow project convention.\n',
  }
  const guide: Skill = {
    name: 'guide', summary: 'Guide',
    markdown: '---\nname: guide\ndescription: Read a sample.\n---\nUse the service.\n',
  }
  const skills = [policy, guide, service('case-tool')]
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    const first = requests.push(await text(req)) === 1
    const call = {
      index: 0, id: 'tool-1', type: 'function',
      function: { name: 'mcp__hg_case_tool__run', arguments: '{"input":"fixture-value"}' },
    }
    const delta = first ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: 'Done' }
    const chunk = {
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'probe',
      choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const checks: string[] = []
  const archive = await deliverBundle(skills, version, t.signal, verifyDeepSeekInstall, {
    ...info, limitations: [], harnessBin: bin, checkedLauncher: () => launcher,
    onCheck: (step, status) => checks.push(step + ':' + status),
    async smoke(restored) {
      // Installation has its own in-sandbox Completions fixture. Only this
      // representative task can reach the external loopback model stub.
      assert.equal(requests.length, 0)
      const answer = await runDeepSeekActor({
        harnessBin: bin, harnessVersion: version, launcher, skills: restored,
        prompt: 'Test the service.', signal: t.signal, onActivity() {},
        model: { model: 'probe', baseUrl: 'http://127.0.0.1:' + address.port, apiKey: 'synthetic-key', wireApi: 'openai-completions' },
      })
      const loaded = answer.skillReads?.includes('policy') && answer.skillReads.includes('case-tool')
      const called = answer.executions?.some(call => call.kind === 'mcp' && call.component === 'case-tool' &&
        call.entry === 'run' && call.status === 'succeeded')
      return { status: loaded && called ? 'pass' : 'fail', reason: 'Fixture' }
    },
  })
  assert.equal(strFromU8(unzipSync(archive)['deepseek-mcp.yml']), portableMcpConfig(skills, harness))
  assert.deepEqual(checks, ['install:pass', 'smoke:pass', 'remove:pass'])
  assert.equal(requests.length, 2)
  assert.match(requests[0], /Follow project convention/)
  assert.match(requests[0], /mcp__hg_case_tool__run/)
  assert.match(requests[1], /FIXTURE-VALUE/)
})

test('DSH rejects a missing MCP registration when a sibling service succeeds', native, async t => {
  const empty = service('rates')
  empty.files![entry] = empty.files![entry].replace('"tools": [_TOOL]', '"tools": []')
  const { version, bin } = deepseekInstallation()
  const checks: string[] = []
  await assert.rejects(deliverBundle([empty, service('rates-us')], version, t.signal, verifyDeepSeekInstall, {
    ...info, limitations: [], harnessBin: bin, onCheck: (step, status) => checks.push(step + ':' + status),
  }), /MCP.*tools\/list/)
  assert.deepEqual(checks, ['install:fail'])
})

test('DSH rejects a skill present on disk but excluded from the model catalog', native, async t => {
  const hidden: Skill = {
    name: 'hidden', summary: 'Hidden',
    markdown: '---\nname: hidden\ndescription: Manual only.\ndisable-model-invocation: true\n---\nRead me.\n',
  }
  const { version, bin } = deepseekInstallation()
  await assert.rejects(deliverBundle([hidden], version, t.signal, verifyDeepSeekInstall, {
    ...info, limitations: [], harnessBin: bin,
  }), /DeepSeek Harness.*SKILL.md/)
})
