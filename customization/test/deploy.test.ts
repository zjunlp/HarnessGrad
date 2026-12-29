import assert from 'node:assert/strict'
import { wheel } from './wheel-fixture.ts'
import { createHash } from 'node:crypto'
import { prepareAnalysisPackages, prepareSkillDependencies, resolveDependencies } from '../src/dependency-runtime.ts'
import type { ProjectOperation } from '../src/deploy-project.ts'
import { stageTrialPython } from '../src/skill-package-mounts.ts'
import { stageComponents } from '../src/stage-components.ts'
import { inspectZip, managedProject, verifyDeployment } from '../src/deploy.ts'
import { nativeFixture } from './native-fixture.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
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
import { deliver, deliverBundle, exportSkill, type Reinstall } from '../src/delivery.ts'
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
  function check(bytes: Uint8Array, success: boolean, path = root, action = 'check', env: NodeJS.ProcessEnv = {}) {
    writeFileSync(zip, bytes)
    const result = spawnSync(process.execPath, [script, action, zip, project, '--json'], {
      cwd: root,
      env: { ...env, PATH: path, HOME: root },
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
  for (const gap of ['https://example.invalid/?key=value', 'api_key=sk-0123456789abcdef', 'hg-private-sample', 'Authorization: Bearer abc'])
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
  assert.equal(install(true).launcher, undefined)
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

test('CLI and isolated projects share receipts, conflict checks and removal in both directions', async t => {
  const { root, project, check } = fixture(t)
  const archive = await deliverBundle([policy, review], '1.2.3', t.signal, async () => {})
  const bundle = inspectZip(archive)
  const work = join(project, 'notes.txt')
  writeFileSync(work, 'my draft')
  assert.throws(() => managedProject(bundle, project, 'install', () => { throw new Error('revoked') }), /revoked/)
  assert.deepEqual(readdirSync(project), ['notes.txt'])
  const race: ProjectOperation = { action: 'install', files: [] }
  const instructions = join(project, 'AGENTS.md')
  assert.throws(() => managedProject(bundle, project, 'install', () => {
    writeFileSync(instructions, 'concurrent edit')
  }, race))
  assert.equal(race.failedPath, 'AGENTS.md')
  assert.equal(race.error, 'EEXIST')
  assert.ok(race.files.includes('.agents/skills/review/SKILL.md'))
  assert.ok(!race.files.includes('AGENTS.md'))
  assert.deepEqual(new Set(race.rolledBack), new Set(race.files))
  assert.equal(readFileSync(instructions, 'utf8'), 'concurrent edit')
  rmSync(instructions)
  const installed = managedProject(bundle, project, 'install')
  const checked = managedProject(bundle, project, 'check-installed')
  assert.deepEqual(checked, installed)
  assert.ok(checked.paths.includes('AGENTS.md'))
  assert.ok(checked.paths.includes('.agents/.harnessgrad-' + bundle.sha256 + '.json'))
  assert.equal(checked.runtime.project, project)
  check(archive, true, root, 'check-installed')
  check(archive, true, root, 'remove')
  check(archive, true, root, 'install')
  assert.deepEqual(managedProject(bundle, project, 'check-installed'), installed)
  writeFileSync(join(project, 'AGENTS.override.md'), 'other rules')
  assert.throws(() => managedProject(bundle, project, 'check-installed'), /AGENTS\.override/)
  managedProject(bundle, project, 'remove')
  assert.deepEqual(readdirSync(project).sort(), ['AGENTS.override.md', 'notes.txt'])
  assert.equal(readFileSync(work, 'utf8'), 'my draft')
})

test('a missing script lock cannot be supplied by the host interpreter or the original candidate', async t => {
  const { root, project, check } = fixture(t)
  const tool: Skill = {
    name: 'convert', summary: 'internal', markdown: markdown('convert', 'Run scripts/convert.py'),
    files: { 'scripts/convert.py': 'print(123)' },
  }
  const files = unzipSync(await deliverBundle([tool], '1.2.3', t.signal, async () => {}))
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.ok(manifest.dependencyLock)
  delete manifest.dependencyLock
  files['manifest.json'] = strToU8(JSON.stringify(manifest))
  const bytes = zipSync(files)
  assert.throws(() => inspectZip(bytes), /依赖锁/)
  assert.match(check(bytes, false, root, 'install').errors.join(''), /依赖锁/)
  await assert.rejects(verifyDeployment(join(root, 'bundle.zip')), /依赖锁/)
  assert.deepEqual(readdirSync(project), [])
})

test('a Node-only script keeps its tested interpreter lock on a target without Python', async t => {
  const { root, project, check } = fixture(t)
  const skill: Skill = {
    name: 'sum', summary: 'Test', markdown: markdown('sum', 'Run node scripts/sum.mjs.'),
    files: { 'scripts/sum.mjs': 'console.log(2 + 2)\n' },
  }
  const trial = resolveDependencies([skill])
  assert.equal(trial.python, undefined)
  assert.equal(trial.node?.version, process.versions.node)
  assert.match(trial.node.sha256, /^[a-f0-9]{64}$/)
  const archive = await deliverBundle([skill], '1.2.3', t.signal, async () => {}, { expectedDependencies: [trial.sha256] })
  const files = unzipSync(archive)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.deepEqual(manifest.dependencyLock, trial)
  assert.doesNotMatch(strFromU8(files['README.md']), /Python/)

  symlinkSync(process.execPath, join(root, 'node'))
  rmSync(join(root, 'python3'))
  writeFileSync(join(root, 'no-python.mjs'), `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const stat = fs.statSync
    fs.statSync = (file, ...options) => {
      if (file === '/usr/bin/python3') throw Object.assign(new Error('missing Python'), { code: 'ENOENT' })
      return stat(file, ...options)
    }
    syncBuiltinESMExports()
  `)
  const env = { NODE_OPTIONS: '--import=./no-python.mjs' }
  for (const action of ['check', 'install', 'check-installed', 'remove'])
    check(archive, true, root, action, env)
  assert.deepEqual(readdirSync(project), [])

  const declared = exportSkill({ ...skill, runtime: { python: '3' } })
  assert.match(check(declared, false, root, 'install', env).errors.join(' '), /Python|python3/)

  manifest.dependencyLock.node.sha256 = '0'.repeat(64)
  const changed = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
  const errors = check(changed, false, root, 'install', env).errors.join(' ')
  assert.match(errors, /解释器/)
  assert.doesNotMatch(errors, /wheel|PyPI/i)
})

test('staging and installation grant owner execute only to matching script interpreters', async (t) => {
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
    'scripts/start.mjs': '#!/usr/bin/env node\nconsole.log(42)\n',
    'scripts/helper.cjs': '#!/usr/bin/node\nconsole.log(42)\n',
    'scripts/options.cjs': '#!/usr/bin/env node --inspect\nconsole.log(42)\n',
    'scripts/wrong.mjs': '#!/bin/python3\nconsole.log(42)\n',
  }
  const skill = { name: 'inspect', summary: 'Test', markdown: markdown('inspect', 'Test.'), files }
  const zip = exportSkill(skill)
  await stageComponents(root, [skill])
  const { dependencyLock } = JSON.parse(strFromU8(unzipSync(zip)['manifest.json']))
  assert.ok(dependencyLock.python.sha256 && dependencyLock.node.sha256)
  assert.match(check(zip, false).errors.join(' '), /PATH 中的 node/)
  symlinkSync(process.execPath, join(root, 'node'))
  check(zip, true, root, 'install')
  const dir = join(project, '.agents/skills/inspect')
  const executable = new Set(['scripts/run.py', 'scripts/nested/helper.py', 'scripts/env.py', 'scripts/start.mjs', 'scripts/helper.cjs'])
  for (const name of [...Object.keys(files), 'SKILL.md']) {
    assert.equal(statSync(join(dir, name)).mode & 0o777, executable.has(name) ? 0o500 : 0o600, name)
    assert.equal(statSync(join(root, '.agents/skills/inspect', name)).mode & 0o111, executable.has(name) ? 0o100 : 0, name)
  }
  for (const cwd of [root, project])
    assert.equal(execFileSync('.agents/skills/inspect/scripts/start.mjs', {
      cwd, env: { PATH: root }, encoding: 'utf8',
    }).trim(), '42')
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
  const unsafe = policy.markdown.replace('name:', '"hooks" : [example]\nname:')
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
    assert.deepEqual(checks, ['install:pass', 'remove:pass'])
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
    assert.deepEqual(checks, ['install:pass', 'remove:pass'])
  },
)

function pythonSkill(name: string, dep: string, script: string): Skill {
  return {
    name, summary: 'Test',
    markdown: markdown(name, 'Run python3 .agents/skills/' + name + '/scripts/read.py'),
    runtime: { packages: [dep] },
    files: { 'scripts/read.py': script },
  }
}

function environment(t: TestContext, values: NodeJS.ProcessEnv) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

test('a standard library plugin can import its own helpers during reinstall and in a normal project without leaving unremovable files', async t => {
  const { root, project, check } = fixture(t)
  const entry = '.agents/skills/ledger/scripts/read.py'
  const skill = {
    name: 'ledger', summary: 'Read totals', markdown: markdown('ledger', 'Run python3 ' + entry),
    files: {
      'scripts/read.py': '#!/usr/bin/python3\nimport sys\nfrom currency import convert\nprint(convert(sys.argv[1]))\n',
      'scripts/currency/__init__.py': 'from .format import convert\n',
      'scripts/currency/format.py': 'from decimal import Decimal\ndef convert(n): return int(Decimal(n)*100)\n',
    },
  }
  function total(cwd: string, value: string) {
    return execFileSync('/usr/bin/python3', [entry, value], { cwd, env: {}, encoding: 'utf8' }).trim()
  }
  let staged = false
  const zip = await deliver(skill, '1', t.signal, async ({ project: cwd }) => {
    assert.equal(execFileSync(join(cwd, entry), ['2.71'], { cwd, env: {}, encoding: 'utf8' }).trim(), '271')
    staged = true
  })
  assert.ok(staged)
  // PATH contains a different python3, and the caller is outside the project.
  const { launcher } = check(zip, true, root, 'install')
  assert.equal(execFileSync(join(project, launcher), ['python3', entry, '3.14'], {
    cwd: root, env: { PATH: root }, encoding: 'utf8',
  }).trim(), '314')
  assert.equal(total(project, '3.14'), '314')
  check(zip, true, root, 'check-installed')

  // A user-added bytecode-shaped file cannot be attributed to the install.
  const cache = join(project, dirname(entry), 'currency/__pycache__')
  const originalMode = statSync(cache).mode & 0o777
  chmodSync(cache, 0o700)
  check(zip, false, root, 'check-installed')
  const added = join(cache, 'format.cpython-312.pyc')
  writeFileSync(added, 'my data')
  chmodSync(cache, originalMode)
  check(zip, false, root, 'check-installed')
  check(zip, false, root, 'remove')
  assert.equal(readFileSync(added, 'utf8'), 'my data')
  chmodSync(cache, 0o700)
  rmSync(added)
  chmodSync(cache, originalMode)
  check(zip, true, root, 'remove')
  assert.deepEqual(readdirSync(project), [])
})

test('project startup uses each script’s locked package version without the wheelhouse or cache', async t => {
  const { root, project, check } = fixture(t)
  // The synthetic CLI uses the same command as a normal user. PATH also has a
  // different python3 command, which must not run for an installed script.
  writeFileSync(join(root, 'codex'), '#!/bin/sh\nexec python3 "$@"\n')
  const source = join(root, 'wheels')
  mkdirSync(source)
  for (const version of ['1', '2'])
    writeFileSync(join(source, 'toy-' + version + '-py3-none-any.whl'), wheel('toy', version, 'n = ' + version + '\n'))
  const settings = { HG_CUSTOMIZATION_DIR: join(root, 'cache'), HG_CUSTOMIZATION_WHEELHOUSE: source }
  environment(t, { ...settings, HG_CUSTOMIZATION_ONLINE_PACKAGES: undefined })
  const script = [
    'import os, sys, toy', 'from pathlib import Path',
    'if not sys.argv[0].startswith(".agents/skills/"): raise RuntimeError(sys.argv[0])',
    'os.chdir("/")',
    'print(toy.n * int(sys.argv[1]) * int(Path(__file__).with_name("rate.txt").read_text()))',
    'if "--flags" in sys.argv: print(sys.stdout.write_through, sys.flags.optimize, sys.warnoptions[-1], sys.flags.utf8_mode)',
  ].join('\n')
  const skills = await prepareSkillDependencies([pythonSkill('first', 'toy==1', script), pythonSkill('second', 'toy==2', script)])
  for (const skill of skills) skill.files!['scripts/rate.txt'] = '1'
  const zip = await deliverBundle(skills, '1', t.signal, async () => {}, {})
  const { launcher } = check(zip, true, root, 'install', settings)
  rmSync(source, { recursive: true })
  rmSync(settings.HG_CUSTOMIZATION_DIR, { recursive: true })
  for (const [name, expected] of [['first', '7'], ['second', '14']]) {
    const entry = '.agents/skills/' + name + '/scripts/read.py'
    assert.equal(readFileSync(join(project, entry), 'utf8'), script)
    assert.equal(execFileSync(join(project, launcher), ['codex', entry, '7'], {
      cwd: root, env: { PATH: root }, encoding: 'utf8',
    }).trim(), expected)
    const command = ['codex', '-uO', '-W', 'error', '-X', 'utf8', '--', entry, '7', '--flags']
    assert.equal(execFileSync(join(project, launcher), command, {
      cwd: root, env: { PATH: root }, encoding: 'utf8',
    }).trim(), expected + '\nTrue 1 error 1')
  }
  writeFileSync(join(root, 'python3'), '#!/bin/sh\necho original-python\n')
  assert.equal(execFileSync(join(project, launcher), ['codex', '-V'], {
    cwd: project, env: { PATH: root }, encoding: 'utf8',
  }).trim(), 'original-python')
  check(zip, true, root, 'check-installed')
  const extra = join(project, dirname(launcher), 'user.txt')
  writeFileSync(extra, 'my notes')
  check(zip, false, root, 'remove')
  assert.equal(readFileSync(extra, 'utf8'), 'my notes')
  rmSync(extra)
  check(zip, true, root, 'remove')
  assert.deepEqual(readdirSync(project), [])
})

test('a different Python patch build can install the locked packages but cannot reuse the trial identity', async t => {
  const { root, project, check } = fixture(t)
  const settings = { HG_CUSTOMIZATION_WHEELHOUSE: root, HG_CUSTOMIZATION_DIR: join(root, 'cache') }
  environment(t, settings)
  writeFileSync(join(root, 'toy-1-py3-none-any.whl'), wheel('toy', '1', 'n=17\n'))
  const skills = await prepareSkillDependencies([pythonSkill('sample', 'toy', 'import toy\nprint(toy.n)\n')])
  const files = unzipSync(await deliverBundle(skills, '1', t.signal, async () => {}, {}))
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  const { sha256, ...conditions } = manifest.dependencyLock
  const [major, minor, patch] = conditions.python.version.split('.').map(Number)
  function archive(version: string) {
    const python = { entry: 'python3', version, sha256: 'a'.repeat(64) }
    const data = { ...conditions, python }
    manifest.dependencyLock = { ...data, sha256: createHash('sha256').update(JSON.stringify(data)).digest('hex') }
    return zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) })
  }
  check(archive([major, minor + 1, patch].join('.')), false, root, 'install', settings)
  const compatible = archive([major, minor, patch + 1].join('.'))
  const restored = inspectZip(compatible).skills
  assert.notEqual(resolveDependencies(restored).sha256, manifest.dependencyLock.sha256)
  assert.equal(resolveDependencies(restored).sha256, sha256)
  await assert.rejects(deliverBundle(restored, '1', t.signal, async () => {}, {}), /解释器或依赖文件已变化/)
  const { launcher, warnings } = check(compatible, true, root, 'install', settings)
  assert.match(warnings.join(' '), /构建不同/)
  assert.equal(execFileSync(join(project, launcher), ['python3', '.agents/skills/sample/scripts/read.py'], {
    cwd: project, env: { PATH: root }, encoding: 'utf8',
  }).trim(), '17')
  check(compatible, true, root, 'check-installed')
  check(compatible, true, root, 'remove')
})

test('a clean target rebuilds the selected wheel versions from local files with no cache or implicit mounts', async t => {
  const { root, project, check } = fixture(t)
  const source = join(root, 'wheels')
  mkdirSync(source)
  const original = join(source, 'part-2-py3-none-any.whl')
  const bytes = wheel('part', '2', 'n=2\n')
  writeFileSync(original, bytes)
  const helper = 'tools/format'
  const kit = unzipSync(wheel('kit', '1', [
    'import subprocess',
    'from pathlib import Path',
    'from part import n',
    'def number(): return subprocess.check_output([Path(__file__).with_name("tools") / "format", str(n)], text=True).strip()',
  ].join('\n'), 'part>=2', {
    [helper]: '#!/bin/sh\necho "$1"\n',
    'kit-1.dist-info/entry_points.txt': '[console_scripts]\nnumber = kit:number\n',
  }))
  const wheelPath = join(source, 'kit-1-py3-none-any.whl')
  const executable = zipSync({ ...kit, [helper]: [kit[helper], { os: 3, attrs: 0o100755 << 16 }] })
  writeFileSync(wheelPath, executable)
  const settings = { HG_CUSTOMIZATION_WHEELHOUSE: source, HG_CUSTOMIZATION_DIR: join(root, 'producer') }
  environment(t, { ...settings, HG_CUSTOMIZATION_ONLINE_PACKAGES: undefined })
  // Research sees the resolved interpreter name. Rebuilding the generated
  // console script and RECORD must not depend on which tool populated the cache.
  await prepareAnalysisPackages(['kit'], realpathSync('/usr/bin/python3'), join(root, 'analysis'))
  const skills = await prepareSkillDependencies([pythonSkill('sample', 'kit',
    'from kit import number\nimport part\nprint(number())\nprint(part.__file__)\n')])
  const run = (cwd: string, launcher: string) => execFileSync(join(cwd, launcher),
    ['python3', '.agents/skills/sample/scripts/read.py'], { cwd, env: { PATH: root }, encoding: 'utf8' }).trim().split('\n')
  await stageComponents(root, skills)
  assert.equal(run(root, (await stageTrialPython(root, skills))!)[0], '2')
  const operations: ProjectOperation[] = []
  const zip = await deliverBundle(skills, '1', t.signal, async ({ project, deployment }) => {
    assert.equal(run(project, deployment!.runtime.launcher!.slice('/work/'.length))[0], '2')
  }, { onOperation: operation => operations.push(operation) })
  const installed = operations.find(op => op.action === 'install')!
  assert.ok(installed.files.some(file => file.endsWith('/' + helper)))
  assert.deepEqual(new Set(operations.find(op => op.action === 'remove')!.files), new Set(installed.files))
  assert.ok(!JSON.stringify(operations).includes(root))
  rmSync(settings.HG_CUSTOMIZATION_DIR, { recursive: true })
  writeFileSync(join(source, 'part-3-py3-none-any.whl'), wheel('part', '3', 'n=3\n'))
  settings.HG_CUSTOMIZATION_DIR = join(root, 'consumer')
  const path = root + ':' + process.env.PATH
  check(zip, true, path, 'check', settings)
  assert.equal(existsSync(settings.HG_CUSTOMIZATION_DIR), false)
  assert.deepEqual(readdirSync(project), [])
  writeFileSync(original, wheel('part', '2', 'n=321\n'))
  check(zip, false, path, 'check', settings)
  check(zip, false, path, 'install', settings)
  assert.deepEqual(readdirSync(project), [])
  writeFileSync(original, bytes)
  // Equal file contents without the wheel helper's execution bit do not
  // reproduce the environment in which the script was actually tested.
  writeFileSync(wheelPath, zipSync(kit))
  check(zip, false, path, 'check', settings)
  writeFileSync(wheelPath, executable)
  const { launcher } = check(zip, true, path, 'install', settings)
  rmSync(settings.HG_CUSTOMIZATION_DIR, { recursive: true })
  rmSync(source, { recursive: true })
  const [value, part] = run(project, launcher)
  assert.equal(value, '2')
  assert.ok(part.startsWith(project + '/'))
  check(zip, true, root, 'check-installed')
  const tool = join(dirname(part), helper)
  assert.equal(statSync(tool).mode & 0o777, 0o500)
  chmodSync(tool, 0o400)
  assert.match(check(zip, false, root, 'check-installed').errors.join(' '), /tools\/format.*执行权限/)
  chmodSync(tool, 0o500)
  chmodSync(part, 0o600)
  writeFileSync(part, 'n=3\n')
  check(zip, false, root, 'check-installed')
  check(zip, false, root, 'remove')
  assert.equal(readFileSync(part, 'utf8'), 'n=3\n')
  writeFileSync(part, 'n=2\n')
  check(zip, true, root, 'remove')
  assert.deepEqual(readdirSync(project), [])
})
