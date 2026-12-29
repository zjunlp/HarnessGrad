import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { analysisTool } from '../src/analysis-tool.ts'

const native = {
  skip: process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN ? false : 'Set HG_CODEX_BIN or HG_BWRAP_BIN to use real Bubblewrap',
}

function setEnv(t: TestContext, key: string, value: string) {
  const previous = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

function analysis(signal = AbortSignal.timeout(10_000)) {
  const activities: string[] = []
  const context = {
    signal, onActivity: (text: string) => activities.push(text),
    reference: '样本,数值\n甲,8\n乙,12\n', trial: '前缀',
    acceptance: 'private-acceptance-case', apiKey: 'private-credential',
  }
  return { tool: analysisTool(context), activities }
}

test('accepts only code, stops before spawn on cancellation, and fails closed without Bubblewrap', async t => {
  setEnv(t, 'HG_BWRAP_BIN', '/missing/private-path/bwrap')
  const { tool, activities } = analysis()
  assert.equal(tool.name, 'analyze_python')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(Object.keys(tool.parameters.properties as object), ['code'])
  for (const args of [{ code: ' ' }, { code: 10 }, { code: 'print(1)', trial: 'private-override' }]) {
    assert.equal((await tool.execute(args) as { ok: boolean }).ok, false)
  }
  const denied = await tool.execute({ code: 'x="Authorization: Bearer synthetic-value"' })
  assert.partialDeepStrictEqual(denied, { ok: false, dispatched: false })
  assert.doesNotMatch(JSON.stringify(denied), /synthetic-value/)
  assert.equal(activities.length, 0)
  const args = { code: 'print("private-output")' }
  await assert.rejects(analysis(AbortSignal.abort()).tool.execute(args), { name: 'AbortError' })
  const result = await tool.execute(args) as { ok: boolean, error: string }
  assert.equal(result.ok, false)
  assert.match(result.error, /隔离/)
  assert.doesNotMatch(JSON.stringify([activities, result]), /private-/)
})

test('only public strings reach Python, each call gets fresh scratch, and activity is safe', native, async t => {
  setEnv(t, 'HG_PRIVATE_SENTINEL', 'private-host')
  const host = await mkdtemp(join(tmpdir(), 'hg-private-analysis-'))
  t.after(() => rm(host, { force: true, recursive: true }))
  const { tool, activities } = analysis()
  const code = `import csv, io, os, statistics, sys
from pathlib import Path
host = Path(${JSON.stringify(host)})
assert not any(Path(p).exists() for p in ('/home', '/proc', '/mnt', '/run', '/etc', host))
assert 'HG_PRIVATE_SENTINEL' not in os.environ
assert 'acceptance' not in globals() and 'apiKey' not in globals()
assert not any('site-packages' in p or 'dist-packages' in p for p in sys.path)
scratch = Path('/tmp') / host.name
scratch.mkdir()
(scratch / 'sandbox-only').write_text('temporary')
values = [int(row['数值']) for row in csv.DictReader(io.StringIO(reference))]
print(trial, statistics.mean(values))
`
  for (let turn = 0; turn < 2; turn++) {
    assert.deepEqual(await tool.execute({ code }), { ok: true, stdout: '前缀 10\n', stderr: '', exitCode: 0 })
  }
  assert.deepEqual(await readdir(host), [])
  assert.ok(activities.length)
  assert.doesNotMatch(activities.join(''), /private-|前缀|样本|数值|sandbox|statistics/)
})

test('kernel sandbox denies network sockets, local sockets, child processes and other executables', native, async () => {
  const { tool } = analysis()
  const code = `import os, socket
for action in (lambda: socket.socket(socket.AF_INET), lambda: socket.socket(socket.AF_UNIX),
               os.fork, lambda: os.execv('/bin/python3', ['python3', '-V'])):
    try:
        action()
    except PermissionError:
        continue
    raise RuntimeError('unexpected access')
print('isolated')`
  assert.deepEqual(await tool.execute({ code }), { ok: true, stdout: 'isolated\n', stderr: '', exitCode: 0 })
})

test('explicit memory and scratch limits cannot be raised by analysis code', native, async t => {
  setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_MEMORY_MIB', '64')
  setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_SCRATCH_MIB', '8')
  const { tool } = analysis()
  const code = `import os, resource
assert resource.getrlimit(resource.RLIMIT_AS) == (64 * 1024**2,) * 2
usage = os.statvfs('/tmp')
assert usage.f_blocks * usage.f_frsize == 8 * 1024**2
bytearray(128 * 1024**2)`
  const result = await tool.execute({ code }) as { ok: boolean, stderr: string }
  assert.equal(result.ok, false)
  assert.match(result.stderr, /MemoryError/)
})

test('combined stdout and stderr budget stops an infinite writer with an explicit truncation notice', native, async t => {
  setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES', '1024')
  const { tool, activities } = analysis()
  const code = `import sys
while True:
    print('private-stdout' * 30)
    print('private-stderr' * 30, file=sys.stderr)`
  const result = await tool.execute({ code }) as { ok: boolean, truncated: boolean, stdout: string, stderr: string, error: string }
  assert.equal(result.ok, false)
  assert.equal(result.truncated, true)
  assert.match(result.error, /截断/)
  assert.equal(Buffer.byteLength(result.stdout + result.stderr), 1024)
  assert.doesNotMatch(activities.join(''), /private-/)
})

test('Python errors go only to the tool and configured credentials stay out of results and activity', native, async t => {
  setEnv(t, 'HG_CUSTOMIZATION_TEST_API_KEY', 'private-canary-123')
  const { tool, activities } = analysis()
  const result = await tool.execute({ code: 'raise ValueError("private-diagnostic")' }) as { ok: boolean, stderr: string }
  assert.equal(result.ok, false)
  assert.match(result.stderr, /ValueError: private-diagnostic/)
  const example = await tool.execute({ code: 'print("<think>example</think>")' }) as { stdout: string }
  assert.equal(example.stdout.trim(), '<think>example</think>')
  const rejected = await tool.execute({ code: 'print("private-" + "canary-123")' }) as { ok: boolean }
  assert.equal(rejected.ok, false)
  assert.doesNotMatch(JSON.stringify([activities, rejected]), /private-/)
})

test('workflow cancellation and optional per-call timeout terminate running Python', native, async t => {
  const code = 'import time; time.sleep(60)'
  const controller = new AbortController()
  const { tool } = analysis(controller.signal)
  const pending = tool.execute({ code })
  setTimeout(() => controller.abort(), 120)
  await assert.rejects(pending, { name: 'AbortError' })
  setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS', '120')
  const result = await analysis().tool.execute({ code }) as { ok: boolean, error: string }
  assert.equal(result.ok, false)
  assert.match(result.error, /超时/)
  setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES', '-1')
  await assert.rejects(analysis().tool.execute({ code }), /HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES/)
})

test('a cut through a multibyte character keeps a readable prefix within the byte budget', native, async t => {
  setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES', '5')
  const { tool } = analysis()
  const result = await tool.execute({ code: 'print("甲乙丙")' }) as { stdout: string, truncated: boolean }
  assert.equal(result.truncated, true)
  assert.equal(result.stdout, '甲')
})

test(
  'operator-prepared imports are read-only, isolated and ignore site and .pth startup hooks',
  native,
  async (t) => {
    const packages = await mkdtemp(join(tmpdir(), 'hg-science-packages-'))
    t.after(() => rm(packages, { recursive: true, force: true }))
    await writeFile(packages + '/tide.py', 'def height(n): return n * 2\n')
    await writeFile(packages + '/activate.pth', 'import sys; sys.exit(23)\n')
    await writeFile(packages + '/sitecustomize.py', 'import sys; sys.exit(42)\n')
    setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_PACKAGES', packages)
    setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_PYTHON', '/usr/bin/python3')
    const { tool } = analysis()
    const code = `from pathlib import Path
import tide, os, socket
assert os.environ['OPENBLAS_NUM_THREADS']=='1'
assert tide.__file__=='/opt/packages/tide.py'
for action in (lambda: Path(tide.__file__).write_text('modified'), lambda: socket.socket()):
    try: action()
    except OSError: pass
    else: raise AssertionError('isolation')
print(tide.height(9))`
    assert.deepEqual(await tool.execute({ code }), { ok: true, stdout: '18\n', stderr: '', exitCode: 0 })
    const portable = analysisTool({ signal: t.signal, onActivity: () => {}, systemPython: true })
    setEnv(t, 'HG_CUSTOMIZATION_ANALYSIS_PYTHON', '/unavailable/custom')
    assert.deepEqual(
      await portable.execute({
        code: `import importlib.util
from pathlib import Path
assert not Path('/opt/packages').exists()
assert importlib.util.find_spec('tide') is None
print('portable')`,
      }),
      { ok: true, stdout: 'portable\n', stderr: '', exitCode: 0 },
    )
    const invalid = (await tool.execute({ code: 'print(1)' })) as { ok: boolean }
    assert.equal(invalid.ok, false)
    process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON = '/usr/bin/python3'
    for (const path of ['/', '/etc', '/proc/self', 'relative', '/absent/private-fixture']) {
      process.env.HG_CUSTOMIZATION_ANALYSIS_PACKAGES = path
      const answer = (await tool.execute({ code: 'print(1)' })) as { ok: boolean; error: string }
      assert.equal(answer.ok, false)
      assert.match(answer.error, /配置无效/)
      assert.doesNotMatch(answer.error, /private-fixture/)
    }
  },
)

test('a failed or protected stream leaves the other analysis stream available for correction', native, async t => {
  const tool = analysisTool({ signal: t.signal, onActivity() {}, strictOutput: true })
  const malformed = await tool.execute({ code: `import sys
sys.stdout.buffer.write(bytes([255]))
print('check encoding', file=sys.stderr)` })
  assert.partialDeepStrictEqual(malformed, { ok: false, exitCode: 0, stderr: 'check encoding\n', detailsWithheld: true })
  const protectedOutput = await tool.execute({ code: `import sys
print('verified rows: 17')
print('Author'+'ization: Bearer '+'synthetic-payload', file=sys.stderr)` })
  assert.partialDeepStrictEqual(protectedOutput, { ok: false, exitCode: 0, stdout: 'verified rows: 17\n', detailsWithheld: true })
  assert.doesNotMatch(JSON.stringify(protectedOutput), /synthetic-payload/)
})
