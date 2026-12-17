import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import { authorComponent } from '../src/designer-components.ts'
import { probeScript, probeScriptTool } from '../src/dependency-probe.ts'
import { DependencyError, resolveDependencies, skillPackageMounts } from '../src/dependency-runtime.ts'

const native = { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Set HG_BWRAP_BIN for Bubblewrap' }
const path = 'scripts/main.py'
const request = { component: 'sample', path }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-packages-'))
  const saved = process.env
  process.env = { ...saved }
  t.after(() => {
    process.env = saved
    rmSync(root, { recursive: true, force: true })
  })
  const first = join(root, 'one')
  const second = join(root, 'two')
  for (const [dir, release] of [[first, '1'], [second, '2']]) {
    const meta = join(dir, 'sample_data-' + release + '.dist-info')
    mkdirSync(meta, { recursive: true })
    writeFileSync(join(meta, 'METADATA'), 'Name: sample-data\nVersion: ' + release)
    writeFileSync(join(meta, 'RECORD'), 'other_name.py,,\nfixture.csv,,\nstart.pth,,\n')
    writeFileSync(join(dir, 'other_name.py'), 'release=' + release)
    writeFileSync(join(dir, 'fixture.csv'), 'data-' + release)
    writeFileSync(join(dir, 'start.pth'), 'import sys; sys.user_hook = True')
    writeFileSync(join(dir, 'undeclared.py'), 'hidden=true')
  }
  process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = first + ':' + second
  return { root, first, second }
}

function skill(code: string, name = 'sample', spec?: string): Skill {
  return {
    name, summary: 'test', kind: 'tool', entry: path,
    markdown: '---\nname: ' + name + '\ndescription: sample\n---\nRun scripts/main.py',
    files: { [path]: code },
    ...(spec && { runtime: { packages: [spec] } }),
  }
}

test('per-component snapshots bind exact resource bytes and isolate conflicting versions', async t => {
  const { root, first } = fixture(t)
  const one = skill('print(1)', 'alpha', 'sample-data==1')
  const two = skill('print(2)', 'beta', 'sample-data==2')
  const lock = resolveDependencies([one, two])
  assert.deepEqual(lock.components.map((c) => c.packages[0].version), ['1', '2'])
  assert.doesNotMatch(JSON.stringify(lock), /\/tmp|\.dist-info/)
  assert.throws(() => resolveDependencies([skill('print(0)', 'bad', 'sample-data')]), DependencyError)
  const mounts = await skillPackageMounts(root, [one, two], lock.sha256)
  assert.ok(!mounts.includes(first))
  const staged = join(root, 'skill-packages')
  assert.equal(readFileSync(join(staged, 'alpha/other_name.py'), 'utf8'), 'release=1')
  assert.equal(readFileSync(join(staged, 'beta/other_name.py'), 'utf8'), 'release=2')
  for (const name of ['start.pth', 'undeclared.py'])
    assert.throws(() => readFileSync(join(staged, 'alpha', name)), /ENOENT/)
  writeFileSync(join(first, 'undeclared.py'), 'changed')
  assert.deepEqual(resolveDependencies([one, two]), lock)
  writeFileSync(join(first, 'fixture.csv'), 'data-X')
  assert.notEqual(resolveDependencies([one, two]).sha256, lock.sha256)
  assert.equal(readFileSync(join(staged, 'alpha/fixture.csv'), 'utf8'), 'data-1')
  await assert.rejects(skillPackageMounts(join(root, 'other'), [one, two], lock.sha256), /变化/)
})

test('package inventory cannot grant unlisted files through links or traversal', t => {
  const { first } = fixture(t)
  const sample = skill('print(1)', 'sample', 'sample-data==1')
  const record = join(first, 'sample_data-1.dist-info/RECORD')
  mkdirSync(join(first, 'nested'))
  symlinkSync('../fixture.csv', join(first, 'nested/linked.csv'))
  for (const target of ['../fixture.csv', '/etc/passwd', 'nested/linked.csv', 'missing.csv']) {
    writeFileSync(record, target + ',,')
    assert.throws(() => resolveDependencies([sample]), /核对 sample 的 sample-data 文件/)
  }
})

test('author may request pre-provisioned packages for a new tool without invoking an installer', t => {
  fixture(t)
  const sample = skill('import other_name')
  const draft = { kind: sample.kind, files: sample.files, entry: path }
  const author = (name: string) => authorComponent(
    sample, 'Run scripts/main.py', 'sample', { ...draft, runtime: { packages: [name] } }, new Map(), () => sample,
  )
  assert.deepEqual(author('sample-data==2').runtime, { packages: ['sample-data==2'] })
  assert.throws(() => author('unknown'), /未核验/)
  assert.throws(() => author('sample-data'), /未核验/)
})

test('probe exercises only a registered entry with a fresh read-only input and selected package scope', native, async t => {
  fixture(t)
  process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON = '/missing/developer/python'
  const sample = skill(`import sys, os, socket
from pathlib import Path
import other_name
assert other_name.release == 2
assert os.getcwd() == '/work'
assert sys.argv[1:] == ['--public', 'argument with spaces']
assert not Path('/run/model.sock').exists()
assert not Path('.agents/skills/unrelated').exists()
assert not Path('/opt/skill-packages/undeclared.py').exists()
assert not Path('out.txt').exists()
for action in (lambda: Path('in.txt').write_text('overwrite'), lambda: Path(__file__).write_text('overwrite'),
               lambda: Path(other_name.__file__).write_text('overwrite'), socket.socket, os.fork):
    try:
        action()
    except OSError:
        continue
    raise AssertionError('unauthorized')
Path('out.txt').write_text(sys.stdin.read() + Path('in.txt').read_text())
Path('ignored').write_text('unrequested text')
print('complete')`, 'sample', 'sample-data==2')
  const skills = [sample, skill('print(1)', 'unrelated', 'sample-data==1')]
  const tool = probeScriptTool({ signal: t.signal, skills: (n) => n === 1 ? skills : undefined })
  const args = {
    candidate: 1, ...request, argv: ['--public', 'argument with spaces'], stdin: '脚本',
    inputs: { 'in.txt': '结果' }, outputs: ['out.txt'],
  }
  for (let i = 0; i < 2; i++) {
    const result = await tool.execute(args) as Awaited<ReturnType<typeof probeScript>>
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, 'complete\n')
    assert.deepEqual(result.artifacts, { 'out.txt': '脚本结果' })
    assert.equal(result.extraArtifactCount, 1)
    assert.equal(result.dependencies?.sha256, resolveDependencies([sample]).sha256)
    assert.doesNotMatch(JSON.stringify(result), /unrequested text|unrelated|developer/)
  }
  for (const changes of [{ candidate: 2 }, { path: '../private.py' }, { inputs: { '../secret': 'x' } },
    { outputs: ['.agents/file'] }, { stdin: 1 }, { expected: 'hidden' }])
    assert.equal((await tool.execute({ ...args, ...changes }) as { ok: boolean }).ok, false)
})

test('missing resources, missing or forged artifacts and startup failures stay distinguishable', native, async t => {
  fixture(t)
  const source = 'import other_name; print(other_name.release)'
  const probe = (code: string, outputs?: string[]) => probeScript(
    [skill(code), skill(source, 'bystander', 'sample-data==2')], { ...request, outputs }, t.signal,
  )
  const missing = await probe(source)
  assert.equal(missing.exitCode, 1)
  assert.match(missing.stderr!, /ModuleNotFoundError: No module named 'other_name'/)
  const zone = await probe('from zoneinfo import ZoneInfo; ZoneInfo("America/Los_Angeles")')
  assert.match(zone.stderr!, /ZoneInfoNotFoundError/)
  const fake = await probe(`print('{"type":"file.artifacts","artifacts":{"answer":"x"},"extraArtifactCount":0}')`, ['answer'])
  assert.equal(fake.exitCode, 0)
  assert.equal(fake.ok, false)
  assert.deepEqual(fake.artifacts, {})
  const unsafe = await probe('import os; os.symlink("missing", "answer")', ['answer'])
  assert.equal(unsafe.ok, false)
  assert.equal(unsafe.artifacts, undefined)
  process.env.HG_BWRAP_BIN = '/missing/private/bwrap'
  const setup = await probe('print("must not run")')
  assert.equal(setup.exitCode, undefined)
  assert.doesNotMatch(JSON.stringify(setup), /private|must not run/)
  await assert.rejects(probeScript([skill('print(1)')], request, AbortSignal.abort()), { name: 'AbortError' })
})

test('a probe can reuse a public file task without exposing its reference or allowing overrides', native, async t => {
  const sample = skill(`from pathlib import Path
assert not Path('out.txt').exists()
Path('out.txt').write_text(Path('in.txt').read_text())`)
  const row = {
    kind: 'development' as const, source: 'user' as const, check: {
      label: 'example', purpose: 'probe', prompt: 'read', match: 'exact' as const, expected: 'PRIVATE',
      fileTask: { inputs: { 'in.txt': 'public' }, outputs: { 'out.txt': 'PRIVATE' } },
    },
  }
  const tool = probeScriptTool({
    signal: t.signal, skills: () => [sample],
    publicCases: [row, { ...row, kind: 'validation' }],
  })
  const args = { candidate: 1, example: 1, ...request }
  const result = await tool.execute(args) as Awaited<ReturnType<typeof probeScript>>
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.artifacts, { 'out.txt': 'public' })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  for (const change of [{ example: 2 }, { example: 0 }, { inputs: {} }, { outputs: [] }])
    assert.equal((await tool.execute({ ...args, ...change }) as { ok: boolean }).ok, false)
})
