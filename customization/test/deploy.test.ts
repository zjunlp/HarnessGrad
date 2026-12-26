import assert from 'node:assert/strict'
import { nativeFixture } from './native-fixture.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { bubblewrap, installations } from '../src/codex.ts'
import { portableMcpConfig } from '../src/mcp.ts'
import { deliverBundle, exportSkill, type Reinstall } from '../src/delivery.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { piInstallation } from '../src/pi-runtime.ts'
import { verifyPiInstall } from '../src/pi-verify.ts'
import { verifyInstall } from '../src/verify-install.ts'
import { validatePlugin } from '../src/plugins.ts'
import { componentDigest } from '../src/components.ts'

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
const info = {}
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

function fixture(t: TestContext, { compatibleBwrap = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hg-deploy-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const project = join(root, 'project')
  const zip = join(root, 'bundle.zip')
  const marker = join(root, 'executed')
  mkdirSync(project)
  for (const name of ['codex', 'pi', 'opencode', 'dsh', 'bwrap', 'python3']) {
    // Preflight may look for the option in executable bytes, but never run the command.
    const flag = name === 'bwrap' && compatibleBwrap ? '# --disable-userns\n' : ''
    writeFileSync(join(root, name), '#!/bin/sh\n' + flag + 'echo invoked > ' + marker + '\n', { mode: 0o700 })
  }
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
  check(archive, true, root, 'check-installed')
  install(false)
  writeFileSync(skill, 'old edit')
  assert.match(check(archive, false, root, 'check-installed').errors.join(' '), /组件内容/)
  remove(false)
  assert.equal(readFileSync(skill, 'utf8'), 'old edit')
  assert.ok(existsSync(instructions))
  writeFileSync(skill, review.markdown)
  const extra = join(agents, 'skills/report-rule/extra.txt')
  writeFileSync(extra, 'manual addition')
  check(archive, false, root, 'check-installed')
  remove(false)
  assert.equal(readFileSync(extra, 'utf8'), 'manual addition')
  rmSync(extra)
  remove(true)
  assert.deepEqual(readdirSync(project), ['.agents'])
  assert.deepEqual(readdirSync(agents), ['existing.txt'])
  assert.equal(readFileSync(join(agents, 'existing.txt'), 'utf8'), 'private')
})

test('a fresh install grants owner execute only to Python 3 entry scripts', (t) => {
  const { root, project, check } = fixture(t)
  const source = 'print(42)\n'
  const direct = '#!/usr/bin/python3\n' + source
  const files = {
    'scripts/run.py': direct,
    'scripts/nested/helper.py': '#!/bin/python3\n' + source,
    'scripts/env.py': '#!/usr/bin/env python3\n' + source,
    'scripts/plain.py': source,
    'scripts/windows.py': '#!/usr/bin/python3\r\n' + source,
    'scripts/unrelated.py': '#!/bin/sh\n' + source,
    'scripts/data.csv': direct,
    'lib/helper.py': direct,
    'scripts/module.mjs': 'console.log(42)\n',
  }
  const zip = exportSkill({ name: 'inspect', summary: 'Test', markdown: markdown('inspect', 'Test.'), files })
  assert.match(check(zip, false).errors.join(' '), /PATH 中的 node/)
  symlinkSync(process.execPath, join(root, 'node'))
  check(zip, true, root, 'install')
  const dir = join(project, '.agents/skills/inspect')
  const executable = new Set(['scripts/run.py', 'scripts/nested/helper.py', 'scripts/env.py'])
  for (const name of [...Object.keys(files), 'SKILL.md'])
    assert.equal(statSync(join(dir, name)).mode & 0o777, executable.has(name) ? 0o500 : 0o600, name)
  check(zip, true, root, 'check-installed')
  const script = join(dir, 'scripts/run.py')
  chmodSync(script, 0o600)
  const old = check(zip, false, root, 'check-installed')
  assert.match(old.errors.join(' '), /scripts\/run\.py.+所有者执行权限.+python3/)
  assert.equal(statSync(script).mode & 0o777, 0o600)
  assert.equal(readFileSync(script, 'utf8'), direct)
  const table = join(dir, 'scripts/data.csv')
  chmodSync(table, 0o700)
  assert.match(check(zip, false, root, 'check-installed').errors.join(' '), /data\.csv.+额外执行权限/)
  assert.equal(statSync(table).mode & 0o777, 0o700)
  check(zip, true, root, 'remove')
  assert.deepEqual(readdirSync(project), [])
})

test('explicit installation refuses symlink parents and pre-existing project configuration', (t) => {
  const { root, project, check } = fixture(t)
  const archive = exportSkill(policy)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(project, '.agents'))
  check(archive, false, root, 'install')
  check(archive, false, root, 'check-installed')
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

test('OpenCode ZIP uses project skills and instructions, leaving local configuration untouched', async (t) => {
  const { project, root, check } = fixture(t)
  const archive = await deliverBundle([policy, review], '2.5.1', t.signal, async () => {}, {
    ...info, harness: 'opencode',
  })
  const files = unzipSync(archive)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.equal(manifest.harness, 'opencode')
  assert.equal(manifest.plugins[0].harness, 'opencode')
  assert.match(strFromU8(files['README.md']), /OpenCode CLI 2\.5\.1/)
  assert.equal(files['codex-mcp.toml'], undefined)
  const config = join(project, 'opencode.json')
  writeFileSync(config, 'private')
  assert.match(check(archive, false, '').errors.join(' '), /opencode/)
  assert.match(check(archive, true).warnings.join(' '), /项目发现/)
  check(archive, true, root, 'install')
  assert.equal(readFileSync(join(project, '.agents/skills/review/SKILL.md'), 'utf8'), review.markdown)
  assert.equal(readFileSync(join(project, 'AGENTS.md'), 'utf8'), strFromU8(files['AGENTS.md']))
  check(archive, true, root, 'remove')
  assert.deepEqual(readdirSync(project), ['opencode.json'])
  assert.equal(readFileSync(config, 'utf8'), 'private')
  await assert.rejects(
    deliverBundle([{ ...service, runtime: { harness: 'codex' } }], '2.5.1', t.signal,
      async () => assert.fail(), { ...info, harness: 'opencode' }),
    /codex/i,
  )
})

for (const [harness, archiveName, config, id] of [
  ['pi', 'pi-mcp.json', '.pi/mcp.json', 'hg_report_tool'],
  ['opencode', 'opencode-mcp.json', 'opencode.jsonc', 'hg_report-tool'],
  ['deepseek-harness', 'deepseek-mcp.yml', '.dsh/harnessgrad-mcp.yml', 'hg_report_tool'],
] as const) {
  test(harness + ' standalone target selects a configuration without binding the component or claiming verification', (t) => {
    const { project, check, root } = fixture(t, { compatibleBwrap: true })
    assert.throws(() => exportSkill({ ...service, runtime: { harness: 'codex' } }, harness), /codex/i)
    const zip = exportSkill(service, harness)
    const files = unzipSync(zip)
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    assert.equal(manifest.harness, harness)
    assert.equal(manifest.harnessVersion, undefined)
    assert.equal(manifest.components[0].runtime, undefined)
    assert.equal(manifest.components[0].sha256, componentDigest(service))
    assert.match(strFromU8(files['README.md']), /未验装/)
    assert.equal(strFromU8(files[archiveName]), portableMcpConfig([service], harness))
    const report = check(zip, true, root, 'install')
    assert.equal(report.harness, harness)
    assert.match(report.warnings.join(' '), /单独导出/)
    assert.ok(readFileSync(join(project, config)).equals(files[archiveName]))
    check(zip, true, root, 'remove')
    assert.deepEqual(readdirSync(project), [])
  })

  test(harness + ' deploys only the checked MCP file and preserves user edits on removal', async (t) => {
    const { root, project, check } = fixture(t, { compatibleBwrap: true })
    const archive = await deliverBundle([policy, service], '1.2.3', t.signal, async () => {}, { ...info, harness })
    const files = unzipSync(archive)
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    assert.equal(manifest.plugins[0].components[1].nativeFile, archiveName)
    manifest.plugins[0].components[1].nativeFile = 'codex-mcp.toml'
    const changed = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
    assert.match(check(changed, false).errors.join(' '), /分组|清单/)
    assert.equal(strFromU8(files[archiveName]), portableMcpConfig([service], harness))
    assert.deepEqual(Object.keys(files).filter((name) => name.includes('-mcp.')), [archiveName])
    const readme = strFromU8(files['README.md'])
    for (const required of [archiveName, config, 'bwrap --disable-userns']) assert.ok(readme.includes(required))
    if (harness === 'deepseek-harness') {
      const command = 'dsh --profile headless --patch ' + config
      assert.ok(readme.includes(command))
      const report = check(archive, true)
      assert.ok(report.warnings.some((warning: string) => warning.includes(command)))
      assert.match(report.warnings.join(' '), /dsh --version/)
    }
    assert.doesNotMatch(readme, /codex-mcp|\.codex\/config/)
    const expected = ['.agents/skills/report-rule/', '.agents/skills/report-tool/', 'AGENTS.md', config]
    assert.deepEqual(check(archive, true).paths, expected)
    assert.deepEqual(readdirSync(project), [])
    if (harness === 'pi') mkdirSync(join(project, '.pi'))
    assert.deepEqual(check(archive, true, root, 'install').paths, expected)
    const installed = join(project, config)
    assert.ok(readFileSync(installed).equals(files[archiveName]))
    assert.ok(check(archive, false).errors.join(' ').includes(id))
    writeFileSync(installed, 'private edit')
    assert.match(check(archive, false, root, 'remove').errors.join(' '), /回执/)
    assert.equal(readFileSync(installed, 'utf8'), 'private edit')
    assert.ok(existsSync(join(project, '.agents/skills/report-tool/scripts/service.py')))
    writeFileSync(installed, files[archiveName])
    assert.deepEqual(check(archive, true, root, 'remove').paths, expected)
    assert.deepEqual(readdirSync(project, { recursive: true }), harness === 'pi' ? ['.pi'] : [])
  })

  test(harness + ' rejects forged or cross-harness MCP files and conflicting project settings', (t) => {
    const { root, project, check } = fixture(t, { compatibleBwrap: true })
    const archive = exportSkill({ ...service, runtime: { harness } })
    const files = unzipSync(archive)
    assert.equal(JSON.parse(strFromU8(files['manifest.json'])).harness, undefined)
    assert.equal(strFromU8(files[archiveName]), portableMcpConfig([service], harness))
    const forged = strToU8(strFromU8(files[archiveName]).replace('"bwrap"', '"private"'))
    const other = harness === 'pi' ? 'opencode-mcp.json' : 'pi-mcp.json'
    const { [archiveName]: _, ...withoutConfig } = files
    for (const changed of [withoutConfig, { ...files, [archiveName]: forged }, { ...files, [other]: forged }])
      assert.match(check(zipSync(changed), false, root, 'install').errors.join(' '), /一致|缺少/)
    assert.deepEqual(readdirSync(project), [])
    const parent = harness === 'opencode' ? '.opencode' : dirname(config)
    symlinkSync(root, join(project, parent))
    assert.match(check(archive, false, root, 'install').errors.join(' '), /符号链接/)
    rmSync(join(project, parent))
    mkdirSync(join(project, parent))
    const conflicts = harness === 'opencode'
      ? [config, 'opencode.json', '.opencode/opencode.json', '.opencode/opencode.jsonc']
      : [config]
    for (const path of conflicts) writeFileSync(join(project, path), 'private')
    const report = check(archive, false, root, 'install')
    assert.ok(report.paths.includes(config))
    assert.match(report.warnings.join(' '), /单独导出/)
    for (const path of conflicts) {
      assert.ok(report.errors.some((message: string) => message.startsWith(path + ' ') && message.includes(id)))
      assert.equal(readFileSync(join(project, path), 'utf8'), 'private')
    }
    assert.equal(existsSync(join(project, '.agents')), false)
  })
}

test('DSH refuses shadowing skill roots and flat Markdown without executing a project launcher', (t) => {
  const { project, root, check } = fixture(t)
  const archive = exportSkill(policy, 'deepseek-harness')
  assert.match(check(archive, false, '').errors.join(' '), /dsh/)
  for (const path of ['.dsh/skills/report-rule', '.dsh/skills/report-rule.md', '.agents/skills/report-rule.md']) {
    const conflict = join(project, path)
    mkdirSync(dirname(conflict), { recursive: true })
    writeFileSync(conflict, 'user file')
    assert.match(check(archive, false, root, 'install').errors.join(' '), /同名技能/)
    assert.equal(readFileSync(conflict, 'utf8'), 'user file')
    rmSync(conflict)
  }
  assert.equal(existsSync(join(project, 'AGENTS.md')), false)
})

test('MCP installation rejects a digest that requires an undeclared harness on either target', (t) => {
  const { project, check, root } = fixture(t, { compatibleBwrap: true })
  const files = unzipSync(exportSkill(service))
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.equal(manifest.components[0].runtime, undefined)
  manifest.components[0].sha256 = componentDigest({ ...service, runtime: { harness: 'codex' } })
  const mismatch = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
  assert.match(check(mismatch, false, root, 'install').errors.join(' '), /摘要/)
  assert.deepEqual(readdirSync(project), [])
  manifest.harness = 'pi'
  const { 'codex-mcp.toml': _, ...rest } = files
  const changed = zipSync({
    ...rest,
    'manifest.json': strToU8(JSON.stringify(manifest)),
    'pi-mcp.json': strToU8(portableMcpConfig([service], 'pi')),
  })
  assert.match(check(changed, false, root, 'install').errors.join(' '), /摘要/)
  assert.deepEqual(readdirSync(project), [])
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

test('preflight checks the full system Python version and leaves custom interpreters unexecuted', (t) => {
  const { root, check, marker } = fixture(t)
  const version = execFileSync('/usr/bin/python3', ['-IBS', '--version'], { encoding: 'utf8' }).trim().split(' ')[1]
  const dependencies = { python: ['==' + version], packages: [], commands: [], services: [], network: false, notes: [] }
  const skill = { name: 'pinned', summary: 'Fixture', markdown: markdown('pinned', 'Check input.'), dependencies }
  const archive = exportSkill(skill)
  const bin = join(root, 'python3')
  rmSync(bin)
  symlinkSync('/usr/bin/python3', bin)
  assert.doesNotMatch(check(archive, true).warnings.join(' '), /自定义解释器/)
  const files = unzipSync(archive)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  dependencies.python = ['!=' + version]
  Object.assign(manifest.components[0], { dependencies, sha256: componentDigest(skill) })
  const other = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
  assert.ok(check(other, false).errors.join(' ').includes('!=' + version))
  rmSync(bin)
  const wrapper = join(root, 'python3.99')
  writeFileSync(wrapper, '#!/bin/sh\necho invoked > ' + marker + '\n', { mode: 0o700 })
  symlinkSync(wrapper, bin)
  for (const zip of [archive, other]) {
    const warning = check(zip, true).warnings.join(' ')
    assert.match(warning, /自定义解释器/)
    assert.ok(warning.includes(version))
  }
  dependencies.python = ['==3.10rc1']
  Object.assign(manifest.components[0], { dependencies, sha256: componentDigest(skill) })
  const invalid = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
  assert.match(check(invalid, false).errors.join(' '), /无法核对 Python/)
  rmSync(bin)
  assert.match(check(archive, false).errors.join(' '), /PATH.*python3/)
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
    assert.equal(strFromU8(probe!), portableMcpConfig([service], 'codex'))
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
    ...nativeFixture('pi'),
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
