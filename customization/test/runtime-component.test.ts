import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { planEnvironment, taskEnvironments } from '../src/environments/catalog.ts'
import { ComponentInputError } from '../src/environments/component.ts'
import { EnvironmentIntegrityError } from '../src/environments/protocol.ts'
import { runtimeLock, runtimeManifest, runtimeProvider } from '../src/environments/runtime-component.ts'
import { exportRuntime, installedRuntime, installRuntime } from '../src/environments/runtime-delivery.ts'
import { RuntimeIssue, runtimeTree } from '../src/environments/runtime-files.ts'
import { readWorkspace, recoverWorkspace, runWorkspace } from '../src/environments/workspace.ts'
import { filePrompt, stageInputFiles } from '../src/file-task.ts'
import { ActorUnavailable } from '../src/trial-failure.ts'

const sandbox = { skip: !process.env.HG_BWRAP_BIN && 'set HG_BWRAP_BIN to a launcher with --disable-userns' }
const answer = { output: '42', skillRead: null, durationMs: 10 }
const zeros = '0'.repeat(64)

function set(t: TestContext, key: string, value: string) {
  const previous = process.env[key]
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  process.env[key] = value
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-rt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'stock')
  mkdirSync(join(source, 'bin'), { recursive: true })
  const script = join(source, 'bin', 'query.py')
  writeFileSync(script, [
    'import os, sys',
    'from pathlib import Path',
    'assert "HG_CUSTOMIZATION_API_KEY" not in os.environ',
    'folder = Path(__file__).parents[2]',
    'assert os.statvfs(folder).f_flag & os.ST_RDONLY',
    'count = int((folder / "deps" / "stocklist").read_text())',
    'print(count + int(sys.stdin.read()) if sys.argv[1:] == ["check"] else count)',
  ].join('\n'))
  const dependency = join(root, 'list.txt')
  writeFileSync(dependency, '42')
  const config = {
    runtime: 'python', version: '1.0.1', source, entry: 'bin/query.py', sha256: runtimeTree(source).sha256,
    dependencies: [{ name: 'stocklist', source: dependency, sha256: runtimeTree(dependency).sha256 }],
  }
  const ctx = {
    root, projectId: 'project', attemptId: 'attempt', operationId: 'op', version: '1', id: 'supply', mounts: [],
  }
  return { config, ctx, root, script, dependency }
}

const probe = { args: ['check'], stdin: '93881', expected: '93923\n' }

test('the catalog shows only the profile and a workspace records portable locks without trusting actor claims', async t => {
  const { config, ctx, root, dependency } = fixture(t)
  const path = join(root, 'environments.json')
  set(t, 'HG_CUSTOMIZATION_ENVIRONMENTS', path)
  const info = { id: 'inventory', title: 'Inventory', description: '' }
  const row = { type: 'runtime', id: ctx.id }
  const register = (version: string) => writeFileSync(path, JSON.stringify({ environments: [
    { ...info, components: [{ ...row, config: { ...config, version } }] },
  ] }))
  register(config.version)
  const listing = taskEnvironments()
  assert.partialDeepStrictEqual(listing, [{ ...info, components: [row] }])
  const capabilities = listing[0].components[0].capabilities!
  assert.deepEqual(capabilities.operations, ['在终端运行工具'])
  assert.ok(!capabilities.tools?.run && capabilities.limits.length)
  assert.doesNotMatch(JSON.stringify(listing), /query\.py|stocklist|hg-rt-|sha256/)
  const plan = planEnvironment(info.id)
  const lock = runtimeLock(ctx.id, config)
  assert.equal(lock.payload.files, 1)
  assert.ok(lock.interpreter?.version.startsWith('3.'))
  assert.equal(lock.dependencies[0].bytes, 2)
  register('1.0.2')
  assert.notEqual(planEnvironment(info.id).digest, plan.digest)
  let snapshot = ''
  const result = await runWorkspace({ ...ctx, prompt: 'Count', plan }, async ({ prompt, files }) => {
    const mount = files?.mounts?.[0]
    assert.ok(mount)
    snapshot = mount.source
    assert.notEqual(snapshot, config.source)
    const visible = filePrompt(prompt, files)
    assert.ok(visible.includes('/bin/python3 -EBS /tools/supply/payload/bin/query.py'))
    assert.ok(visible.includes('/tools/supply/deps/stocklist'))
    assert.ok(!visible.includes(root) && !visible.includes(snapshot))
    const args = await stageInputFiles(root, files)
    const index = args.indexOf('/tools/supply')
    assert.deepEqual(args.slice(index - 2, index + 1), ['--ro-bind', snapshot, '/tools/supply'])
    writeFileSync(dependency, '99')
    assert.equal(readFileSync(join(snapshot, 'deps/stocklist'), 'utf8'), '42')
    return { output: '42', skillRead: null, environment: { id: 'fake', digest: zeros, components: [] } }
  })
  assert.equal(existsSync(snapshot), false)
  assert.throws(() => planEnvironment(info.id), /无法准备任务环境/)
  const report = readWorkspace(root, ctx.projectId, result.receipt).environment!
  assert.deepEqual(recoverWorkspace(root, ctx.projectId, ctx.operationId), result)
  assert.equal(report.id, info.id)
  assert.equal(report.components[0].details?.probe, 'not-configured')
  assert.deepEqual(runtimeManifest(report), [lock])
  assert.deepEqual(runtimeManifest(), [])
  assert.ok(!JSON.stringify(result).includes(root))
  report.components[0].details!.lock = { ...lock, source: root, probe, payload: { ...lock.payload, source: root } }
  assert.deepEqual(runtimeManifest(report), [lock])
  report.components[0].details!.lock = { ...lock, entry: '../bad' }
  assert.throws(() => runtimeManifest(report), RuntimeIssue)
})

test('runtime versions bind directory bytes, execute bits and each named dependency at plan and launch', async t => {
  const { config, ctx, dependency, script } = fixture(t)
  const plan = runtimeProvider(config)
  const original = runtimeLock(ctx.id, config)
  assert.notEqual(runtimeLock(ctx.id, { ...config, version: '1.0.2' }).sha256, original.sha256)
  assert.throws(() => runtimeProvider({ ...config, entry: 'missing' }), /入口缺失/)
  assert.throws(() => runtimeProvider({ ...config, runtime: 'native' }), /不可执行/)
  assert.throws(() => runtimeProvider({ ...config, extra: 'unsupported' }), RuntimeIssue)
  assert.throws(() => runtimeProvider({ ...config, dependencies: [...config.dependencies, ...config.dependencies] }), /重复/)
  assert.throws(() => runtimeProvider({ ...config, dependencies: [{ ...config.dependencies[0], name: '../escape' }] }), RuntimeIssue)
  assert.throws(() => runtimeProvider({ ...config, runtime: 'data', probe }), RuntimeIssue)
  chmodSync(script, 0o700)
  assert.throws(() => runtimeProvider(config), /固定摘要/)
  chmodSync(script, 0o600)
  writeFileSync(dependency, '99')
  await assert.rejects(plan.open(ctx), (error: Error) =>
    error instanceof ActorUnavailable && /stocklist.*摘要/.test(error.message))
  writeFileSync(dependency, '42')
  const live = await plan.open(ctx)
  t.after(() => live.close())
  const path = join(live.mounts![0].source, 'deps/stocklist')
  chmodSync(path, 0o600)
  writeFileSync(path, '77')
  await assert.rejects(live.finish(answer), EnvironmentIntegrityError)
  writeFileSync(script, 'print(43)')
  await assert.rejects(plan.open(ctx), ActorUnavailable)
})

test('unsafe sources and recognizable protected content are refused even in binary dependencies', t => {
  const { config, root, dependency } = fixture(t)
  const inside = join(config.source, 'leak')
  symlinkSync(dependency, inside)
  assert.throws(() => runtimeTree(config.source), RuntimeIssue)
  rmSync(inside)
  linkSync(dependency, inside)
  assert.throws(() => runtimeTree(config.source), RuntimeIssue)
  rmSync(inside)
  chmodSync(dependency, 0o606)
  assert.throws(() => runtimeTree(dependency), RuntimeIssue)
  chmodSync(dependency, 0o600)
  const secret = 'secret-synthetic-value-452'
  set(t, 'HG_CUSTOMIZATION_API_KEY', secret)
  writeFileSync(dependency, 'password = fields[0].strip()')
  assert.doesNotThrow(() => runtimeTree(dependency))
  for (const data of [root + '/private', 'password=' + secret, '\0'.repeat(131065) + secret]) {
    writeFileSync(dependency, data)
    assert.throws(() => runtimeTree(dependency), /受保护内容/)
  }
  for (const name of ['.env', 'private-tests.json', 'credentials', 'private.key']) {
    const file = join(root, name)
    writeFileSync(file, 'blocked')
    assert.throws(() => runtimeTree(file), RuntimeIssue)
  }
})

test('probe runs inside Bubblewrap with read-only mounts, clean environment and sealed diagnostics', sandbox, async t => {
  const { config, ctx, root } = fixture(t)
  set(t, 'HG_CUSTOMIZATION_API_KEY', 'secret-synthetic-value-452')
  const live = await runtimeProvider({ ...config, probe }).open(ctx)
  t.after(() => live.close())
  const result = await live.finish(answer)
  assert.equal(result.status, 'pass')
  assert.equal(result.details?.probe, 'pass')
  assert.deepEqual(result.details?.lock, runtimeLock(ctx.id, config))
  const data = JSON.stringify([live.instructions, result])
  for (const value of [root, probe.stdin, '93923', 'secret-synthetic-value-452']) assert.ok(!data.includes(value))
  await assert.rejects(runtimeProvider({ ...config, probe: { ...probe, expected: 'wrong' } }).open(ctx),
    (error: Error) => error instanceof ActorUnavailable && /隔离验收/.test(error.message) && !error.message.includes('wrong'))
})

test('standalone JavaScript, native executables and data resources have distinct launch policies', sandbox, async t => {
  const { root, ctx, dependency } = fixture(t)
  const config = { runtime: 'data', version: '1', source: dependency, sha256: runtimeTree(dependency).sha256 }
  const data = await runtimeProvider(config).open(ctx)
  t.after(() => data.close())
  assert.match(data.instructions!, /只读数据路径 \/tools\/supply\/payload/)
  for (const runtime of ['node', 'native']) {
    const source = join(root, runtime)
    if (runtime === 'native') copyFileSync('/usr/bin/printf', source)
    else writeFileSync(source, 'process.stdout.write(process.argv[2])')
    const live = await runtimeProvider({
      runtime, version: '1', source, sha256: runtimeTree(source).sha256, probe: { args: ['hello'], expected: 'hello' },
    }).open(ctx)
    t.after(() => live.close())
    assert.equal((await live.finish(answer)).details?.probe, 'pass')
  }
})

test('export defaults to a lock, requires an exact local grant for bytes and rejects changed offline media', t => {
  const { root, ctx, config } = fixture(t)
  const id = ctx.id
  const lock = runtimeLock(id, config)
  const delivery = join(root, 'delivery')
  const authorized = join(root, 'authorized')
  const installed = join(root, 'installed')
  const notice = 'Synthetic example. Redistribution permitted.'
  const grant = (sha256: string) => JSON.stringify({ ['runtime:' + id]: { sha256, notice } })
  const setting = 'HG_CUSTOMIZATION_REDISTRIBUTION'
  set(t, setting, '{}')
  const source = { ...config, probe }
  assert.deepEqual(exportRuntime(id, source, delivery), { lock })
  assert.deepEqual(readdirSync(delivery), ['manifest.json'])
  assert.deepEqual(JSON.parse(readFileSync(join(delivery, 'manifest.json'), 'utf8')), lock)
  assert.throws(() => exportRuntime(id, source, authorized, true), /再分发许可/)
  process.env[setting] = grant(lock.payload.sha256)
  assert.throws(() => exportRuntime(id, source, authorized, true), /再分发许可/)
  assert.equal(existsSync(authorized), false)
  process.env[setting] = grant(lock.sha256)
  assert.throws(() => exportRuntime(id, { ...source, version: '2' }, authorized, true), /再分发许可/)
  const result = exportRuntime(id, source, authorized, true)
  const expected = result.bundleSha256!
  assert.match(expected, /^[a-f0-9]{64}$/)
  assert.deepEqual(readdirSync(authorized).sort(), ['LICENSE.txt', 'deps', 'manifest.json', 'payload'])
  const manifest = readFileSync(join(authorized, 'manifest.json'), 'utf8')
  assert.ok(!manifest.includes(root) && !manifest.includes('probe') && !manifest.includes(probe.stdin))
  writeFileSync(join(authorized, 'ignored'), 'outside the signed files')
  assert.throws(() => installRuntime(authorized, installed, zeros), /离线包/)
  assert.equal(existsSync(installed), false)
  assert.deepEqual(installRuntime(authorized, installed, expected), result)
  assert.equal(existsSync(join(installed, 'ignored')), false)
  const restored = installedRuntime(installed, lock)
  assert.ok(!('probe' in restored))
  assert.deepEqual(runtimeLock(id, restored), lock)
  assert.throws(() => installRuntime(authorized, installed, expected), /尚不存在/)
  const retry = join(root, 'retry')
  for (const file of ['manifest.json', 'LICENSE.txt', 'deps/stocklist', 'payload/bin/query.py']) {
    const path = join(authorized, file)
    chmodSync(path, 0o600)
    const original = readFileSync(path)
    writeFileSync(path, 'changed')
    assert.throws(() => installRuntime(authorized, retry, expected), RuntimeIssue)
    assert.equal(existsSync(retry), false)
    writeFileSync(path, original)
  }
  rmSync(join(authorized, 'deps/stocklist'))
  symlinkSync(config.dependencies[0].source, join(authorized, 'deps/stocklist'))
  assert.throws(() => installRuntime(authorized, retry, expected), RuntimeIssue)
  assert.equal(existsSync(retry), false)
})

test('CLI verifies and reinstalls the same tool without exposing private tests or host sources', sandbox, t => {
  const { config, root, ctx } = fixture(t)
  const cli = join(import.meta.dirname, '..', 'tools/runtime-component.ts')
  const file = join(root, 'config.json')
  const host = { ...config, probe, produce: 'result.txt' }
  writeFileSync(file, JSON.stringify(host))
  const call = (args: string[], status = 0) => {
    const run = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: root })
    assert.equal(run.status, status, run.stderr)
    for (const field of [root, probe.stdin, '93923', 'bin/query.py:']) {
      assert.ok(!run.stdout.includes(field) && !run.stderr.includes(field))
    }
    if (status) return run.stderr
    return JSON.parse(run.stdout)
  }
  assert.equal(call(['hash', config.source]).sha256, config.sha256)
  const { id } = ctx
  const lock = call(['lock', id, file])
  const verified = call(['verify', id, file])
  assert.equal(verified.status, 'pass')
  assert.deepEqual(verified.details, { probe: 'pass', lock })
  const media = join(root, 'media')
  const installed = join(root, 'installed')
  set(t, 'HG_CUSTOMIZATION_REDISTRIBUTION', JSON.stringify({ ['runtime:' + id]: {
    sha256: lock.sha256, notice: 'Synthetic example only.',
  } }))
  const { bundleSha256 } = call(['export', id, file, media, '--include'])
  assert.deepEqual(call(['install', media, installed, bundleSha256]).lock, lock)
  const config2 = installedRuntime(installed, lock)
  writeFileSync(file, JSON.stringify({ ...config2, probe }))
  assert.deepEqual(call(['verify', id, file]).details, { lock, probe: 'pass' })
  writeFileSync(file, JSON.stringify({ ...config2, probe: { ...probe, expected: 'wrong' } }))
  assert.match(call(['verify', id, file], 1), /隔离验收/)
  assert.match(call(['hash', join(root, 'missing')], 1), /来源不可用/)
})

test('required output is tied to an observed invocation of the pinned tool, separate from the self-test', sandbox, async t => {
  const { config, ctx } = fixture(t)
  const plan = runtimeProvider({ ...config, probe, produce: 'result.bin' })
  assert.deepEqual(plan.requiredOutputs, ['result.bin'])
  const output = Buffer.from(probe.expected).toString('base64')
  const submission = { ...answer, artifacts: { 'result.bin': output }, artifactEncodings: { 'result.bin': 'base64' as const } }
  const live = await plan.open(ctx)
  t.after(() => live.close())
  assert.doesNotMatch(JSON.stringify([live.tools, live.instructions]), /result\.bin|必须通过/)
  assert.equal((await live.finish(submission)).status, 'fail')
  await assert.rejects(live.invoke!('run', { args: [false] }))
  assert.deepEqual(await live.invoke!('run', { args: probe.args, stdin: probe.stdin }), { dataBase64: output })
  assert.equal((await live.finish(submission)).status, 'pass')
  assert.equal((await live.finish({ ...submission, artifacts: { 'result.bin': 'YWJj' } })).status, 'fail')
})

test('managed commands distinguish invalid input, process failure, output overflow and timeout without stderr', sandbox, async t => {
  const { ctx, root } = fixture(t)
  const source = join(root, 'command.py')
  writeFileSync(source, [
    'import sys, time',
    'print("private-stderr", file=sys.stderr)',
    'if sys.argv[1] == "wait": time.sleep(2)',
    'if sys.argv[1] == "large": print("x" * 2000)',
    'if sys.argv[1] == "bad": sys.exit(7)',
    'print("ok")',
  ].join('\n'))
  set(t, 'HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES', '256')
  set(t, 'HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS', '500')
  const plan = runtimeProvider({
    source, runtime: 'python', version: '1', sha256: runtimeTree(source).sha256, produce: 'out.txt',
  })
  const live = await plan.open(ctx)
  t.after(() => live.close())
  for (const [input, reason] of [
    [{}, 'invalid_input'], [{ args: ['bad'] }, 'command_failed'], [{ args: ['large'] }, 'command_output_limit'],
    [{ args: ['wait'] }, 'command_timeout'],
  ] as const) {
    await assert.rejects(live.invoke!('run', input), error => {
      assert.ok(error instanceof ComponentInputError)
      assert.equal(error.facts?.reason, reason)
      assert.deepEqual(error.facts?.recovery, ['run'])
      if (reason === 'command_failed') assert.match(error.message, /7/)
      assert.doesNotMatch(error.message + JSON.stringify(error.facts), /private|command\.py|hg-rt-/)
      return true
    })
  }
  const result = await live.invoke!('run', { args: ['good'] })
  assert.deepEqual(live.facts?.('run', result), { effect: 'none', outputBytes: Buffer.byteLength('ok\n') })
  assert.deepEqual(result, { dataBase64: Buffer.from('ok\n').toString('base64') })
})
