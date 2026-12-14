import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { bubblewrap, installations } from '../src/codex.ts'
import { portableMcpConfig } from '../src/codex-mcp.ts'
import { deliverBundle, exportSkill, type Reinstall } from '../src/delivery.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { piInstallation } from '../src/pi-runtime.ts'
import { verifyPiInstall } from '../src/pi-verify.ts'
import { verifyInstall } from '../src/verify-install.ts'
import { validatePlugin } from '../src/plugins.ts'

const script = resolve(import.meta.dirname, '../src/deploy.ts')
const plugin = {
  id: 'sample',
  name: 'Sample',
  format: 'codex' as const,
  version: '1.2.3',
  manifest: '.codex-plugin/plugin.json',
  revision: 'a'.repeat(40),
  gaps: ['未启用原生 Hooks。'],
}
const info = { decision: 'review', checked: 1, passed: 1, limitations: [] }
const markdown = (name: string, body: string) =>
  '---\nname: ' + name + '\ndescription: Check sample data.\n---\n\n' + body + '\n'
const policy: Skill = {
  plugin,
  name: 'report-rule',
  kind: 'instruction',
  summary: 'private',
  markdown: markdown('report-rule', 'Use the language of the project.'),
}
const service: Skill = {
  plugin,
  name: 'report-tool',
  kind: 'mcp',
  summary: 'private',
  markdown: markdown('report-tool', 'Use hg_report_tool to compute the result.'),
  entry: 'scripts/service.py',
  files: { 'scripts/service.py': mcpScript('report-tool', 'Demo', 'def handle(text):\n    return text') },
}
const review: Skill = {
  plugin,
  name: 'review',
  kind: 'skill',
  summary: 'private',
  markdown: markdown('review', 'Use the project rules to review the input.'),
  requires: [{ name: 'report-rule' }, { name: 'optional-tool', optional: true }],
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-deploy-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const project = join(root, 'project')
  const zip = join(root, 'bundle.zip')
  const marker = join(root, 'executed')
  mkdirSync(project)
  for (const name of ['codex', 'pi', 'bwrap', 'python3'])
    writeFileSync(join(root, name), '#!/bin/sh\necho invoked > ' + marker + '\n', { mode: 0o700 })
  function check(bytes: Uint8Array, success: boolean, path = root, action = 'check') {
    writeFileSync(zip, bytes)
    const result = spawnSync(process.execPath, [script, action, zip, project, '--json'], {
      cwd: root,
      env: { PATH: path, HOME: root },
      encoding: 'utf8',
    })
    assert.equal(result.status, success ? 0 : 1, result.stderr + result.stdout)
    assert.equal(existsSync(marker), false)
    assert.doesNotMatch(result.stdout + result.stderr, /private/)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, success)
    return report
  }
  return { root, project, marker, check }
}

test('source metadata cannot expose credentials, internal library IDs or private links', () => {
  for (const gap of ['https://example.invalid/?key=value', 'api_key=abc', 'hg-private-sample', 'Bearer abc'])
    assert.throws(() => validatePlugin({ ...plugin, gaps: [gap] }), /敏感|来源/)
  assert.throws(() => exportSkill({ ...service, plugin: { ...plugin, name: 'hg-project-sample' } }), /敏感/)
})

test('explicit installation is exclusive and removal preserves user edits, new files and pre-existing folders', async (t) => {
  const { root, project, check } = fixture(t)
  const archive = await deliverBundle([policy, review], '1.2.3', t.signal, async () => {}, info)
  const agents = join(project, '.agents')
  const instructions = join(project, 'AGENTS.md')
  const skill = join(agents, 'skills/review/SKILL.md')
  mkdirSync(agents)
  writeFileSync(join(agents, 'existing.txt'), 'private')
  const install = (success: boolean) => check(archive, success, root, 'install')
  const remove = (success: boolean) => check(archive, success, root, 'remove')
  remove(false)
  install(true)
  assert.equal(readFileSync(skill, 'utf8'), review.markdown)
  assert.match(readFileSync(instructions, 'utf8'), /harnessgrad:report-rule/)
  assert.match(check(archive, false).errors.join(' '), /上次安装的回执/)
  install(false)
  writeFileSync(skill, 'old edit')
  remove(false)
  assert.equal(readFileSync(skill, 'utf8'), 'old edit')
  assert.ok(existsSync(instructions))
  writeFileSync(skill, review.markdown)
  const extra = join(agents, 'skills/report-rule/extra.txt')
  writeFileSync(extra, 'manual addition')
  remove(false)
  assert.equal(readFileSync(extra, 'utf8'), 'manual addition')
  rmSync(extra)
  remove(true)
  assert.deepEqual(readdirSync(project), ['.agents'])
  assert.deepEqual(readdirSync(agents), ['existing.txt'])
  assert.equal(readFileSync(join(agents, 'existing.txt'), 'utf8'), 'private')
})

test('explicit installation refuses symlink parents and pre-existing project configuration', (t) => {
  const { root, project, check } = fixture(t)
  const archive = exportSkill(policy)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(project, '.agents'))
  check(archive, false, root, 'install')
  assert.deepEqual(readdirSync(outside), [])
  rmSync(join(project, '.agents'))
  writeFileSync(join(project, 'AGENTS.md'), 'private rules')
  check(archive, false, root, 'install')
  assert.deepEqual(readdirSync(project), ['AGENTS.md'])
  assert.equal(readFileSync(join(project, 'AGENTS.md'), 'utf8'), 'private rules')
})

test('grouped components keep upstream identity and declared gaps through the ZIP, smoke and project check', async (t) => {
  const { project, check } = fixture(t)
  const archive = await deliverBundle([policy, review], '1.2.3', t.signal, async () => {}, {
    ...info,
    harness: 'pi',
    async smoke(skills) {
      assert.deepEqual(
        skills.map((s) => s.plugin),
        [plugin, plugin],
      )
      return { status: 'pass', reason: 'synthetic' }
    },
  })
  const files = unzipSync(archive)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.equal(manifest.plugins.length, 1)
  assert.deepEqual(manifest.plugins[0].plugin, plugin)
  assert.equal(manifest.plugins[0].harness, 'pi')
  assert.equal(manifest.plugins[0].components[0].nativeFile, 'AGENTS.md')
  assert.deepEqual(manifest.plugins[0].components[1].requires, [policy.name])
  assert.match(strFromU8(files['README.md']), /deploy.ts check/)
  const report = check(archive, true)
  assert.match(report.warnings.join(' '), /未启用原生 Hooks/)
  assert.match(report.warnings.join(' '), /optional-tool/)
  assert.deepEqual(report.paths, ['.agents/skills/report-rule/', '.agents/skills/review/', 'AGENTS.md'])
  assert.deepEqual(readdirSync(project), [])
  manifest.plugins[0].components[0].installPath = '../outside'
  const tampered = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
  assert.match(check(tampered, false).errors.join(' '), /分组|清单/)
})

test('preflight checks runtime and name conflicts without executing package code or reading project secrets', async (t) => {
  const { project, marker, check } = fixture(t)
  const injected = {
    ...service,
    files: { [service.entry!]: 'from pathlib import Path\nPath(' + JSON.stringify(marker) + ').touch()' },
  }
  const zip = await deliverBundle([policy, injected], '1.2.3', t.signal, async () => {}, info)
  const config = join(project, '.codex/config.toml')
  mkdirSync(join(project, '.agents/skills', service.name), { recursive: true })
  mkdirSync(join(project, '.codex'))
  writeFileSync(config, 'private-token')
  writeFileSync(join(project, 'AGENTS.md'), 'private')
  writeFileSync(join(project, 'AGENTS.override.md'), 'private')
  const before = readdirSync(project, { recursive: true })
  const messages = check(zip, false).errors.join('\n')
  for (const name of ['--disable-userns', 'hg_report_tool', 'AGENTS.md', 'AGENTS.override.md', 'report-tool'])
    assert.ok(messages.includes(name), messages)
  assert.deepEqual(readdirSync(project, { recursive: true }), before)
  assert.equal(readFileSync(config, 'utf8'), 'private-token')
  assert.match(check(zip, false, '').errors.join(' '), /codex/)
})

test('single-component checks identify required companions and avoid inferring a tested harness', (t) => {
  const { check } = fixture(t)
  const archive = exportSkill(review)
  const manifest = JSON.parse(strFromU8(unzipSync(archive)['manifest.json']))
  assert.deepEqual(manifest.components[0].plugin, plugin)
  assert.equal(manifest.plugins, undefined)
  assert.equal(manifest.harness, undefined)
  const report = check(archive, false)
  assert.match(report.errors.join(' '), /缺少必需组件 report-rule/)
  assert.match(report.warnings.join(' '), /单独导出/)
})

test('forged native config, unexpected files, damaged scripts and project symlinks fail closed', (t) => {
  const { project, root, check } = fixture(t)
  const unsafe = policy.markdown.replace('name:', '"hooks" : []\nname:')
  assert.throws(() => exportSkill({ ...policy, markdown: unsafe }), /头部/)
  const hooks = unzipSync(exportSkill(policy))
  hooks['skills/' + policy.name + '/SKILL.md'] = strToU8(unsafe)
  assert.match(check(zipSync(hooks), false).errors.join(' '), /头部/)
  const archive = exportSkill(service)
  const entries = unzipSync(archive)
  for (const key of [
    'codex-mcp.toml',
    'skills/report-tool/scripts/service.py',
    '../outside',
    'hooks/run.sh',
  ]) {
    const invalid = zipSync({ ...entries, [key]: strToU8('private') })
    assert.match(check(invalid, false).errors.join(' '), /一致|缺少|核对/)
  }
  symlinkSync(root, join(project, '.agents'))
  assert.match(check(archive, false).errors.join(' '), /符号链接/)
  assert.equal(existsSync(join(root, 'outside')), false)
})

test(
  'a native Codex thread reads the delivered project TOML, and refuses modified commands before launch',
  {
    skip: !process.env.HG_CODEX_BIN && 'Set HG_CODEX_BIN to the native Codex executable',
  },
  async (t) => {
    const { version, bin } = installations()[0]
    const checks: string[] = []
    let probe: Uint8Array | undefined
    const verify: Reinstall = Object.assign(
      async (input: Parameters<Reinstall>[0]) => {
        probe = input.mcpConfig
        assert.ok(probe)
        const changed = strToU8(strFromU8(probe).replace('command = "bwrap"', 'command = "untrusted"'))
        await assert.rejects(verifyInstall({ ...input, mcpConfig: changed }), /配置.*不一致/)
        await verifyInstall(input)
      },
      { verifyRemoved: verifyInstall.verifyRemoved },
    )
    const archive = await deliverBundle([policy, service], version, t.signal, verify, {
      ...info,
      harnessBin: bin,
      onCheck: (step, status) => checks.push(step + ':' + status),
    })
    assert.deepEqual(probe, unzipSync(archive)['codex-mcp.toml'])
    assert.equal(strFromU8(probe!), portableMcpConfig([service]))
    assert.deepEqual(checks, ['install:pass', 'smoke:uncertain', 'remove:pass'])
    const { root, project, check } = fixture(t)
    const path = dirname(bubblewrap(bin)) + ':' + root
    check(archive, true, path, 'install')
    const installed = readFileSync(join(project, '.codex/config.toml'))
    assert.ok(installed.equals(probe!))
    check(archive, true, path, 'remove')
    assert.deepEqual(readdirSync(project), [])
  },
)

test(
  'a native Pi recognizes the complete group and verifies removal without MCP or a provider',
  {
    skip: !process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT && 'Set HG_CONSOLE_HARNESS_INSTALL_ROOT',
  },
  async (t) => {
    const { version, bin } = piInstallation()
    const checks: string[] = []
    await deliverBundle([policy, review], version, t.signal, verifyPiInstall, {
      ...info,
      harness: 'pi',
      harnessBin: bin,
      onCheck: (step, status) => checks.push(step + ':' + status),
    })
    assert.deepEqual(checks, ['install:pass', 'smoke:uncertain', 'remove:pass'])
  },
)
