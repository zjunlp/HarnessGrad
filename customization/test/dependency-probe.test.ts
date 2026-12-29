import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import { probeScript, probeScriptTool } from '../src/dependency-probe.ts'
import { prepareSkillDependencies, resolveDependencies } from '../src/dependency-runtime.ts'
import { applyFiles } from '../src/deploy-files.ts'
import { projectPackages, pythonLauncher } from '../src/deploy-python.ts'
import { stageTrialPython } from '../src/skill-package-mounts.ts'
import { stageComponents } from '../src/stage-components.ts'
import { modelJSON } from '../src/planner-data.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { offlineWheels, wheel } from './wheel-fixture.ts'

const native = { skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Set HG_BWRAP_BIN for Bubblewrap' }
const path = 'scripts/main.py'
const request = { component: 'sample', path }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-packages-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  offlineWheels(t, root)
  return root
}

function packages(t: TestContext) {
  const root = fixture(t)
  for (const release of ['1', '2'])
    writeFileSync(join(root, 'sample_data-' + release + '-py3-none-any.whl'), wheel('sample_data', release, 'release=' + release))
  return root
}

function skill(code: string, name = 'sample', spec?: string): Skill {
  return {
    name, summary: 'test', kind: 'tool', entry: path,
    markdown: '---\nname: ' + name + '\ndescription: sample\n---\nRun scripts/main.py',
    files: { [path]: code },
    ...(spec && { runtime: { packages: [spec] } }),
  }
}

test('trial and installed launchers select dependencies by script without changing ordinary Python commands', async t => {
  const root = packages(t)
  const script = 'import sample_data; print(sample_data.release)'
  const skills = await prepareSkillDependencies([skill(script, 'alpha', 'sample-data==1'), skill(script, 'beta', 'sample-data==2')])
  const lock = resolveDependencies(skills)
  assert.ok(!JSON.stringify(lock).includes(root))
  await stageComponents(root, skills)
  const trial = await stageTrialPython(root, skills, lock.sha256)
  const project = join(root, 'project')
  mkdirSync(project)
  const bundle = { skills, sha256: 'a'.repeat(64), native: {} }
  const installed = projectPackages(skills, bundle.sha256, lock)!
  applyFiles(project, bundle, 'install', installed)
  for (const [cwd, launcher] of [[root, trial!], [project, pythonLauncher(installed)]]) {
    const run = (...argv: string[]) => execFileSync(join(cwd, launcher), ['python3', ...argv],
      { cwd, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).trim()
    assert.equal(run('-u', '.agents/skills/alpha/scripts/main.py'), '1')
    assert.equal(run(join(cwd, '.agents/skills/beta/scripts/main.py')), '2')
    assert.equal(run('-IS', '-c', 'import importlib.util; print(importlib.util.find_spec("sample_data"))'), 'None')
  }
  assert.deepEqual(applyFiles(project, bundle, 'verify', installed), [])
  applyFiles(project, bundle, 'remove', installed)
})

test('script probes identify valid entries and missing preparation without listing operator paths', async t => {
  const root = fixture(t)
  const sample = skill('raise RuntimeError("never run")', 'sample', 'sample-data')
  const wrong = await probeScript([sample], { ...request, path: 'guess.py' }, t.signal)
  assert.equal(wrong.reason, 'entry')
  assert.deepEqual(wrong.availableEntries, [request])
  const missing = await probeScript([sample], request, t.signal)
  assert.equal(missing.ok, false)
  assert.equal(missing.timing, undefined)
  assert.match(missing.error!, /sample-data/)
  assert.ok(!modelJSON([wrong, missing]).includes(root))
})

test('script probes reject invalid deadlines and forged observations before launch', async t => {
  const tool = probeScriptTool({ signal: t.signal, skills: () => [skill('print(1)')] })
  for (const changes of [
    ...[0, -1, NaN, Infinity, 2 ** 31 / 1000, null, '1'].map(timeout => ({ timeout })),
    { timing: { durationMs: 0 } }, { timeoutMs: 1000 }, { operatorMs: 2000 },
  ]) {
    const result = await tool.execute({ ...request, candidate: 0, ...changes }) as Awaited<ReturnType<typeof probeScript>>
    assert.equal(result.ok, false)
    assert.equal(result.timing, undefined)
    assert.equal(result.componentSha256, undefined)
  }
})

test('a completed failed probe can be recomputed without replaying a prior call', native, async t => {
  fixture(t)
  let attempts = 0
  const sample = skill('import sys\nassert sys.argv[1:] == ["correct"]\nprint("done")')
  const tool = probeScriptTool({ signal: t.signal, skills: () => [sample], onActivity: () => attempts++ })
  const session = {
    tools: [tool], finish: 'finish', signal: t.signal, isDone: () => false, instructions: 'offline', context: {},
    model: { apiKey: 'fixture-private', model: 'fixture', baseUrl: 'https://fixture.invalid' },
  }
  const send = (id: string, arg = 'wrong') => dispatchTool(session, {
    kind: 'tool', name: tool.name, id, args: { ...request, candidate: 0, argv: [arg] },
  })
  const first = await send('one')
  assert.equal(JSON.parse(first.output).ok, false)
  const count = attempts
  assert.equal((await send('one')).output, first.output)
  assert.equal(attempts, count)
  assert.equal((await send('two')).blocked, undefined)
  assert.ok(attempts > count)
  assert.equal(JSON.parse((await send('three', 'correct')).output).ok, true)
})

test('script deadlines respect operator limits, discard partial output and never persist', native, async t => {
  fixture(t)
  const component = skill(`import sys, time
from pathlib import Path
if "slow" in sys.argv:
    print("partial", flush=True)
    Path("result").write_text("partial")
    time.sleep(30)
else:
    assert not Path("result").exists()
    Path("result").write_text("done")`)
  const probe = (timeout?: number, signal = t.signal) => probeScript([component], {
    ...request, argv: ['slow'], outputs: ['result'], timeout,
  }, signal)
  process.env.HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS = '5000'
  const local = await probe(0.7505)
  assert.partialDeepStrictEqual(local, {
    ok: false, timing: { requestedMs: 751, operatorMs: 5000, limitMs: 751, timedOut: true },
  })
  process.env.HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS = '350'
  const capped = await probe(5)
  assert.partialDeepStrictEqual(capped, {
    ok: false, timing: { requestedMs: 5000, operatorMs: 350, limitMs: 350, timedOut: true },
  })
  for (const result of [local, capped]) {
    assert.match(result.error!, /超时/)
    assert.ok(result.timing!.durationMs > 0)
    assert.equal(typeof result.timing!.sandboxReady, 'boolean')
    assert.equal(result.exitCode, undefined)
    assert.equal(result.stdout, undefined)
    assert.equal(result.stderr, undefined)
    assert.equal(result.artifacts, undefined)
    assert.doesNotMatch(JSON.stringify(result), /partial/)
  }
  delete process.env.HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 100)
  try {
    await assert.rejects(probe(5, controller.signal), { name: 'AbortError' })
  } finally {
    clearTimeout(timer)
  }
  const fresh = await probeScript([component], { ...request, outputs: ['result'] }, t.signal)
  assert.partialDeepStrictEqual(fresh, {
    ok: true, exitCode: 0, artifacts: { result: 'done' },
    timing: { requestedMs: null, operatorMs: null, limitMs: null, timedOut: false, sandboxReady: true },
  })
  assert.ok(fresh.timing!.durationMs > 0)
  assert.ok(fresh.componentSha256)
  assert.equal(local.componentSha256, fresh.componentSha256)
  assert.equal(capped.componentSha256, fresh.componentSha256)
})

test('probe exercises only a registered entry with a fresh read-only input and selected package scope', native, async t => {
  packages(t)
  process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON = '/missing/developer/python'
  const sample = skill(`import sys, os, socket
from pathlib import Path
import sample_data
assert sample_data.release == 2
assert os.getcwd() == '/work'
assert sys.argv == ['.agents/skills/sample/scripts/main.py', '--public', 'argument with spaces']
os.chdir('/tmp')
assert Path(__file__).with_name('rate.txt').read_text() == '5'
os.chdir('/work')
assert not Path('/run/model.sock').exists()
assert not Path('.agents/skills/unrelated').exists()
assert not Path('out.txt').exists()
for action in (lambda: Path('in.txt').write_text('overwrite'), lambda: Path(__file__).write_text('overwrite'),
               lambda: Path(sample_data.__file__).write_text('overwrite'), socket.socket, os.fork):
    try:
        action()
    except OSError:
        continue
    raise AssertionError('unauthorized')
Path('out.txt').write_text(sys.stdin.read() + Path('in.txt').read_text())
Path('ignored').write_text('unrequested text')
print('complete')`, 'sample', 'sample-data==2')
  sample.files!['scripts/rate.txt'] = '5'
  const skills = await prepareSkillDependencies([sample, skill('print(1)', 'unrelated', 'sample-data==1')])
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
    assert.equal(result.dependencies?.sha256, resolveDependencies([skills[0]]).sha256)
    assert.doesNotMatch(JSON.stringify(result), /unrequested text|unrelated|developer/)
  }
  const stdoutOnly = await tool.execute({ ...args, outputs: [] }) as Awaited<ReturnType<typeof probeScript>>
  assert.equal(stdoutOnly.stdout, 'complete\n')
  assert.deepEqual(stdoutOnly.artifacts, {})
  assert.equal(stdoutOnly.extraArtifactCount, 2)
  for (const changes of [{ candidate: 2 }, { path: '../private.py' }, { inputs: { '../secret': 'x' } },
    { outputs: ['.agents/file'] }, { stdin: 1 }, { expected: 'hidden' }])
    assert.equal((await tool.execute({ ...args, ...changes }) as { ok: boolean }).ok, false)
})

test('missing resources, missing or forged artifacts and startup failures stay distinguishable', native, async t => {
  packages(t)
  const source = 'import sample_data; print(sample_data.release)'
  const [bystander] = await prepareSkillDependencies([skill(source, 'bystander', 'sample-data==2')])
  const probe = (code: string, outputs?: string[]) => probeScript(
    [skill(code), bystander], { ...request, outputs }, t.signal,
  )
  const missing = await probe(source)
  assert.equal(missing.exitCode, 1)
  assert.ok(missing.timing!.durationMs > 0)
  assert.equal(missing.timing!.timedOut, false)
  assert.match(missing.stderr!, /ModuleNotFoundError: No module named 'sample_data'/)
  const zone = await probe('from zoneinfo import ZoneInfo; ZoneInfo("America/Los_Angeles")')
  assert.match(zone.stderr!, /ZoneInfoNotFoundError/)
  const fake = await probe(`print('{"type":"file.artifacts","artifacts":{"answer":"x"},"extraArtifactCount":0}')`, ['answer'])
  assert.equal(fake.exitCode, 0)
  assert.equal(fake.ok, false)
  assert.equal(fake.timing!.sandboxReady, true)
  assert.deepEqual(fake.artifacts, {})
  const unsafe = await probe('import os; os.symlink("missing", "answer")', ['answer'])
  assert.equal(unsafe.ok, false)
  assert.equal(unsafe.artifacts, undefined)
  assert.equal(unsafe.timing!.sandboxReady, true)
  const invalid = await probe('import os; os.write(1, bytes([255]))')
  assert.partialDeepStrictEqual(invalid, { ok: false, timing: { sandboxReady: true, timedOut: false } })
  assert.equal(invalid.stdout, undefined)
  process.env.HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES = '32'
  const large = await probe('print("x" * 1000)')
  assert.partialDeepStrictEqual(large, { ok: false, truncated: true, timing: { sandboxReady: true, timedOut: false } })
  process.env.HG_BWRAP_BIN = '/missing/private/bwrap'
  const setup = await probe('print("must not run")')
  assert.equal(setup.exitCode, undefined)
  assert.partialDeepStrictEqual(setup.timing, { sandboxReady: false, timedOut: false })
  assert.doesNotMatch(JSON.stringify(setup), /private|must not run/)
  await assert.rejects(probeScript([skill('print(1)')], request, AbortSignal.abort()), { name: 'AbortError' })
})

test('a probe can reuse a public file task without exposing its reference or allowing overrides', native, async t => {
  const sample = skill(`from pathlib import Path
assert not Path('out.txt').exists()
Path('out.txt').write_text(Path('in.txt').read_text())`)
  const row = {
    kind: 'development' as const, publicCase: publicRef(), source: 'user' as const, check: {
      label: 'example', purpose: 'probe', prompt: 'read', match: 'exact' as const, expected: 'PRIVATE',
      fileTask: { inputs: { 'in.txt': 'public' }, outputs: { 'out.txt': 'PRIVATE' } },
    },
  }
  const tool = probeScriptTool({
    signal: t.signal, skills: () => [sample],
    publicCases: [row, { ...row, publicCase: publicRef(2), kind: 'validation' }],
  })
  const args = { candidate: 1, example: 1, ...request }
  const result = await tool.execute(args) as Awaited<ReturnType<typeof probeScript>>
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.artifacts, { 'out.txt': 'public' })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  for (const change of [{ example: 2 }, { example: 3 }, { example: 0 }, { inputs: {} }, { outputs: [] }])
    assert.equal((await tool.execute({ ...args, ...change }) as { ok: boolean }).ok, false)
})

test('script probes stage public binary inputs and return fingerprints only for binary artifacts', native, async t => {
  const bytes = Buffer.concat([Buffer.from([0, 255, 120, 13, 10, 0, 127]), Buffer.from('{"api_key":"example"}')])
  const body = bytes.toString('base64')
  const sample = skill(`from pathlib import Path
assert not Path('parsed.raw').exists()
data = Path('sample.raw').read_bytes()
assert data[0] == 0 and data[1] == 255
Path('parsed.raw').write_bytes(data)
Path('report.txt').write_text(str(len(data)))`)
  const row = {
    kind: 'development' as const, publicCase: publicRef(), source: 'user' as const, check: {
      label: 'example', purpose: 'probe', prompt: 'read', match: 'exact' as const, expected: 'PRIVATE',
      fileTask: {
        inputs: { 'sample.raw': body }, outputs: { 'report.txt': 'PRIVATE' },
        deliverables: ['report.txt', 'parsed.raw'],
        encodings: { 'sample.raw': 'base64' as const, 'parsed.raw': 'base64' as const },
      },
    },
  }
  const tool = probeScriptTool({
    signal: t.signal, skills: () => [sample], publicCases: [row, { ...row, publicCase: publicRef(2), kind: 'validation' }],
  })
  const args = { candidate: 1, example: 1, ...request }
  const serialized = modelJSON(await tool.execute(args))
  assert.doesNotMatch(serialized, /PRIVATE/)
  assert.ok(!serialized.includes(body))
  assert.partialDeepStrictEqual(JSON.parse(serialized), {
    ok: true, artifacts: { 'report.txt': String(bytes.length) },
    binaryArtifacts: { 'parsed.raw': { bytes: bytes.length, sha256: hash('sha256', bytes) } },
  })
  for (const change of [{ example: 2 }, { encodings: {} }, { inputs: {} }, { outputs: [] }])
    assert.equal((await tool.execute({ ...args, ...change }) as { ok: boolean }).ok, false)
  const previous = process.env.HG_CUSTOMIZATION_TEST_API_KEY
  process.env.HG_CUSTOMIZATION_TEST_API_KEY = 'private-canary-123'
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_TEST_API_KEY
    else process.env.HG_CUSTOMIZATION_TEST_API_KEY = previous
  })
  row.check.fileTask.inputs['sample.raw'] = Buffer.concat([bytes, Buffer.from('private-canary-123')]).toString('base64')
  const blocked = await tool.execute(args)
  assert.partialDeepStrictEqual(blocked, { ok: false, error: '输入文件含受保护内容，未运行脚本。' })
  assert.doesNotMatch(modelJSON(blocked), /private-canary-123/)
})

test('script trial follows the live license of the components actually mounted', native, async t => {
  fixture(t)
  const selected = skill('print(7)')
  selected.origin = { id: 'third-party/sample', version: '1', licensePending: true }
  const other = skill('print(0)', 'other')
  other.origin = { id: 'third-party/other', version: '1', licensePending: true }
  const blocked = { uses: [], basis: 'No evaluation permitted.', at: Date.now() }
  let denied = false
  const records = { componentLicense: () => denied ? blocked : undefined }
  const trial = () => probeScript([selected, other], request, t.signal, undefined, records)
  assert.equal((await trial()).stdout, '7\n')
  denied = true
  const refused = await trial()
  assert.match(refused.error!, /隔离试用/)
  assert.equal(refused.timing, undefined)
  delete selected.origin
  assert.equal((await trial()).stdout, '7\n')
})
