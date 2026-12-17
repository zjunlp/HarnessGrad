import assert from 'node:assert/strict'
import { test } from 'node:test'
import { unzipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { deliverBundle } from '../src/delivery.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { portableMcpConfig } from '../src/mcp.ts'
import { openCodeMcpTool } from '../src/opencode-mcp.ts'
import { opencodeInstallation } from '../src/opencode-runtime.ts'
import { verifyOpenCodeInstall } from '../src/opencode-verify.ts'
import { nativeFixture } from './native-fixture.ts'

const native = nativeFixture('opencode')
const script = 'scripts/server.py'
function service(name: string): Skill {
  const code = mcpScript(name, 'A test tool.', 'def handle(text):\n    raise AssertionError("unexpected call")')
  return {
    name, kind: 'mcp', summary: 'Fixture', runtime: { harness: 'opencode' },
    markdown: '---\nname: ' + name + '\ndescription: Test discovery.\n---\n\nUse the native tool.\n',
    entry: script, files: { [script]: code },
  }
}

test('OpenCode separates servers from native function names at an unambiguous boundary', () => {
  const skills = [service('rates'), service('rates-us')]
  assert.deepEqual(openCodeMcpTool('hg_rates-us_read_rate', skills), { component: 'rates-us', entry: 'read_rate' })
  assert.deepEqual(openCodeMcpTool('hg_rates_us_read_rate', skills), { component: 'rates', entry: 'us_read_rate' })
  for (const name of ['shell', 'hg_rates_', 'hg_rates-eu_run', 'hg_rates_bad/path', 'mcp__hg_rates__run'])
    assert.equal(openCodeMcpTool(name, skills), undefined)
  assert.equal(openCodeMcpTool('hg_rates_run', [{ ...skills[0], kind: 'skill' }]), undefined)
})

function deliver(skills: Skill[], signal: AbortSignal, checks: string[]) {
  const { bin: harnessBin, version } = opencodeInstallation()
  return deliverBundle(skills, version, signal, verifyOpenCodeInstall, {
    harness: 'opencode', harnessBin, decision: 'check', checked: 0, passed: 0, limitations: [],
    onCheck: (step, status) => checks.push(step + ':' + status),
  })
}

test('OpenCode loads all services from the portable ZIP config and verifies removal offline', native, async t => {
  const skills = [service('rates'), service('rates-us')]
  const checks: string[] = []
  const archive = unzipSync(await deliver(skills, t.signal, checks))
  assert.deepEqual(checks, ['install:pass', 'smoke:uncertain', 'remove:pass'])
  assert.equal(Buffer.from(archive['opencode-mcp.json']).toString(), portableMcpConfig(skills, 'opencode'))
})

test('OpenCode rejects an installed service with no tools even when its sibling registers', native, async t => {
  const empty = service('rates')
  empty.files![script] = empty.files![script].replace('"tools": [_TOOL]', '"tools": []')
  const checks: string[] = []
  await assert.rejects(deliver([empty, service('rates-us')], t.signal, checks), /MCP.*tools\/list/)
  assert.deepEqual(checks, ['install:fail'])
})
