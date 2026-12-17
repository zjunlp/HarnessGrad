import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Skill } from '../contract.ts'
import { deliverBundle } from '../src/delivery.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { mcpUsage } from '../src/mcp-usage.ts'
import { piMcpServers, piMcpTool, recordPiMcp, type PiToolResult } from '../src/pi-mcp.ts'
import { piFlags, piInstallation } from '../src/pi-runtime.ts'
import { verifyPiInstall } from '../src/pi-verify.ts'
import { nativeFixture } from './native-fixture.ts'

const service: Skill = {
  name: 'case-tool', kind: 'mcp', summary: '大写', entry: 'scripts/server.py', runtime: { harness: 'pi' },
  markdown: '---\nname: case-tool\ndescription: Convert text to uppercase.\n---\n\nUse the native service.\n',
  files: {
    'scripts/server.py': mcpScript('case-tool', 'Convert text to uppercase.', 'def handle(text):\n    return text.upper()'),
  },
}

test('Pi only opts into the built-in MCP client for a selected service', () => {
  assert.ok(piFlags().includes('--no-mcp'))
  const flags = piFlags(undefined, true)
  assert.ok(flags.includes('--no-extensions'))
  assert.ok(!flags.includes('--no-mcp'))
  assert.equal(flags[flags.indexOf('--extension') + 1], 'builtin:mcp')
  assert.deepEqual(piMcpTool('mcp__hg_case_tool__run', [service]), { component: service.name, entry: 'run' })
  for (const name of ['mcp__hg_case__run', 'mcp__hg_case_tool_other__run', 'mcp__hg_case_tool__',
    'mcp__hg_case_tool__run()', 'mcp__hg_case_tool__' + 'x'.repeat(50), 'codemode', 'list_mcp_resources'])
    assert.equal(piMcpTool(name, [service]), undefined)
  assert.equal(piMcpTool('mcp__hg_case_tool__run', [{ ...service, kind: 'skill' }]), undefined)
})

test('Pi verifies the original tool name, including sanitized collisions and truncation', () => {
  const prefix = 'mcp__hg_case_tool__'
  const server = 'hg_case_tool'
  function receipt(entry: string, result: PiToolResult, failed = false) {
    const events: unknown[] = []
    recordPiMcp(prefix + entry, result, failed, [service], (_, status, tool) => events.push({ status, tool }))
    return events
  }
  for (const [entry, tool] of [
    ['check_date', 'check-date'],
    ['check_date_94a160a0', 'check-date'],
    ['check_date_3e34defe', 'check_date'],
    ['x'.repeat(36) + '_35c8c2fa', 'x'.repeat(50)],
  ]) {
    assert.deepEqual(receipt(entry, { details: { server, tool } }), [{ status: 'succeeded', tool }])
  }
  const details = { server, tool: 'run' }
  for (const result of [{}, { details: { server: 'hg_other', tool: 'run' } }, { details: { server, tool: 'fake' } }])
    assert.deepEqual(receipt('run', result), [{ status: 'unknown', tool: undefined }])
  assert.deepEqual(receipt('run', {}, true), [{ status: 'failed', tool: undefined }])
  assert.deepEqual(receipt('run', { details, structuredContent: { isError: true } }), [{ status: 'failed', tool: 'run' }])
})

test('Pi keeps long sibling service names distinct and only credits advertised calls', () => {
  const skills = ['a', 'b'].map(suffix => ({ ...service, name: 'case-' + 'x'.repeat(58) + suffix }))
  const names = piMcpServers(skills).map(id => 'mcp__' + id + '__run')
  assert.notEqual(names[0], names[1])
  const reads = new Set<string>()
  const usage = mcpUsage(skills, reads, {
    prompt: 'test', signal: new AbortController().signal, onActivity() {},
    model: { model: 'offline', baseUrl: 'http://localhost', apiKey: 'placeholder' },
  })
  assert.ok(usage.advertise(names[0], piMcpTool(names[0], skills)))
  assert.ok(usage.missing())
  assert.equal(usage.complete(names[1], 'succeeded'), undefined)
  assert.ok(usage.advertise(names[1], piMcpTool(names[1], skills)))
  assert.equal(usage.missing(), undefined)
  assert.equal(usage.complete(names[0], 'failed')?.status, 'failed')
  assert.equal(reads.size, 0)
  assert.equal(usage.complete(names[1], 'succeeded')?.component, skills[1].name)
  assert.deepEqual([...reads], [skills[1].name])
})

test('Pi rejects a connected MCP server that returned an empty tools/list', nativeFixture('pi'), async () => {
  const empty = {
    ...service,
    files: {
      'scripts/server.py': service.files!['scripts/server.py'].replace('"tools": [_TOOL]', '"tools": []'),
    },
  }
  const { version, bin } = piInstallation()
  const checks: string[] = []
  await assert.rejects(deliverBundle([empty], version, AbortSignal.timeout(20_000), verifyPiInstall, {
    harness: 'pi', harnessBin: bin, checked: 0, passed: 0, limitations: [], decision: '核对工具列表',
    onCheck: (step, status) => checks.push(step + '-' + status),
  }), /MCP.*tools\/list/)
  assert.deepEqual(checks, ['install-fail'])
})
