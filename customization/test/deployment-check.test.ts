import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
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
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { HARNESSES } from '../src/harness.ts'
import { piVersion } from '../src/planner-sdk.ts'
import type { DeploymentCheck } from '../src/deployment-check.ts'

const command = resolve(import.meta.dirname, '../src/deployment-check.ts')

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-offline-deployment-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'state')
  const sdk = join(root, 'planner')
  const cli = join(sdk, 'dist/bundle/cli.js')
  mkdirSync(join(sdk, 'dist/bundle'), { recursive: true })
  writeFileSync(cli, `throw new Error('Should never execute the SDK')`, { mode: 0o700 })
  writeFileSync(join(sdk, 'dist/index.js'), `throw new Error('Should never load the SDK')`)
  function version(value: string) {
    writeFileSync(
      join(sdk, 'package.json'),
      JSON.stringify({
        name: '@earendil-works/pi-coding-agent',
        version: value,
        bin: { pi: 'dist/bundle/cli.js' },
      }),
    )
  }
  version(piVersion)
  function run(options: NodeJS.ProcessEnv = {}, headless = true) {
    const result = spawnSync(process.execPath, [command, '--json', ...(headless ? ['--headless'] : [])], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        TMPDIR: root,
        HG_CUSTOMIZATION_DIR: home,
        HG_CUSTOMIZATION_PI_BIN: cli,
        HG_BWRAP_BIN: join(root, 'missing'),
        ...options,
      },
    })
    assert.ok(result.status === 0 || result.status === 1, result.stderr)
    assert(!result.stdout.includes(root))
    const report = JSON.parse(result.stdout) as { ok: boolean; checks: DeploymentCheck[] }
    assert.equal(result.status, report.ok ? 0 : 1)
    function check(id: string) {
      const entry = report.checks.find((row) => row.id === id)
      assert(entry, 'missing result ' + id)
      if (entry.status === 'fail') assert(entry.fix)
      return entry
    }
    return { check, report, text: result.stdout + result.stderr }
  }
  return { root, home, run, version }
}

test('offline JSON identifies an SDK from metadata, isolates failures and never prints credentials', (t) => {
  const { root, home, run, version } = fixture(t)
  const { check, report, text } = run(
    {
      HG_CUSTOMIZATION_API_KEY: 'private-credential',
      HG_CUSTOMIZATION_ACTOR_API_KEY: 'another-private-credential',
      HG_CUSTOMIZATION_BASE_URL: 'https://private.example.invalid',
      HG_CUSTOMIZATION_TIMEOUT_SECONDS: '-1',
      HG_CUSTOMIZATION_PYTHON: '/missing/console/python',
    },
    false,
  )
  assert.equal(report.ok, false)
  for (const id of ['planner', 'storage', 'sqlite', 'dependencies']) assert.equal(check(id).status, 'pass')
  for (const id of ['console', 'harness', 'sandbox', 'limits']) assert.equal(check(id).status, 'fail')
  assert.equal(check('models').status, 'warning')
  assert.doesNotMatch(text, /private-credential|private\.example\.invalid|Should never/)
  assert.equal(existsSync(home), false)
  assert.deepEqual(readdirSync(root), ['planner'])
  version('1.9.0')
  const retry = run()
  assert.equal(retry.check('console').status, 'skip')
  assert.equal(retry.check('planner').status, 'fail')
  assert.match(retry.check('planner').fix!, /HG_CUSTOMIZATION_PI_BIN/)
})

test('state directory checks use metadata and never open or replace the real database', (t) => {
  const { root, home, run } = fixture(t)
  mkdirSync(home, { mode: 0o700 })
  const db = join(home, 'customization.sqlite')
  writeFileSync(db, 'not even SQLite', { mode: 0o600 })
  writeFileSync(join(home, 'service.json'), 'invalid descriptor')
  const report = run()
  assert.equal(report.check('storage').status, 'pass')
  assert.match(report.check('storage').message, /未检查数据库格式/)
  assert.equal(report.check('sqlite').status, 'pass')
  assert.equal(readFileSync(db, 'utf8'), 'not even SQLite')
  assert.deepEqual(readdirSync(home).sort(), ['customization.sqlite', 'service.json'])
  chmodSync(db, 0o640)
  assert.equal(run().check('storage').status, 'fail')
  chmodSync(db, 0o600)
  chmodSync(home, 0o755)
  assert.equal(run().check('storage').status, 'fail')
  chmodSync(home, 0o700)
  symlinkSync(home, join(root, 'alias'))
  assert.equal(run({ HG_CUSTOMIZATION_DIR: join(root, 'alias') }).check('storage').status, 'fail')
  assert.equal(run({ TMPDIR: home }).check('sqlite').status, 'fail')
  assert.deepEqual(readdirSync(home).sort(), ['customization.sqlite', 'service.json'])
})

test(
  'configured native probes exercise the same offline paths as the answering and analysis tools',
  {
    skip:
      process.env.HG_CODEX_BIN || (process.env.HG_BWRAP_BIN &&
        (process.env.HG_HARNESS_INSTALL_ROOT || process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT))
        ? false
        : 'Set HG_CODEX_BIN or HG_BWRAP_BIN and HG_HARNESS_INSTALL_ROOT for native isolation checks',
  },
  (t) => {
    const { root, run } = fixture(t)
    const packages = join(root, 'dependencies')
    mkdirSync(packages)
    writeFileSync(join(packages, 'sitecustomize.py'), 'raise RuntimeError("Do not load packages")')
    const host = {
      HG_CODEX_BIN: process.env.HG_CODEX_BIN,
      HG_HARNESS_INSTALL_ROOT: process.env.HG_HARNESS_INSTALL_ROOT,
      HG_CONSOLE_HARNESS_INSTALL_ROOT: process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT,
      HG_BWRAP_BIN: process.env.HG_BWRAP_BIN,
      HG_CUSTOMIZATION_ANALYSIS_PYTHON: '/usr/bin/python3',
      HG_CUSTOMIZATION_ANALYSIS_PACKAGES: packages,
    }
    const { report, check } = run(host)
    assert.equal(report.ok, true, JSON.stringify(report))
    assert.equal(check('sandbox').status, 'pass')
    assert.equal(check('analysis').status, 'pass')
    assert(HARNESSES.some((id) => check(id).status === 'pass'))
    const broken = run({ ...host, HG_CUSTOMIZATION_ANALYSIS_PACKAGES: 'relative' })
    assert.equal(broken.check('sandbox').status, 'pass')
    assert.equal(broken.check('analysis').status, 'fail')
    assert.deepEqual(readdirSync(packages), ['sitecustomize.py'])
  },
)

test('deployment check catches an incompatible thinking level without a model request', (t) => {
  const { run } = fixture(t)
  const env = {
    HG_CUSTOMIZATION_MODEL: 'gpt-6.2-sol',
    HG_CUSTOMIZATION_API_KEY: 'offline-test-key',
    HG_CUSTOMIZATION_BASE_URL: 'https://example.invalid',
    HG_CUSTOMIZATION_ACTOR_MODEL: 'glm-5.3-flash',
    HG_CUSTOMIZATION_ACTOR_API_KEY: 'offline-test-key',
    HG_CUSTOMIZATION_ACTOR_BASE_URL: 'https://example.invalid',
  }
  const invalid = run({ ...env, HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL: 'off' })
  assert.equal(invalid.check('models').status, 'fail')
  assert.match(invalid.check('models').message, /思考强度/)
  assert.equal(run({ ...env, HG_CUSTOMIZATION_THINKING_LEVEL: 'medium' }).check('models').status, 'pass')
  const grader = { ...env, HG_CUSTOMIZATION_GRADER_MODEL: 'glm-5.3-flash',
    HG_CUSTOMIZATION_GRADER_BASE_URL: 'https://judge.example.invalid', HG_CUSTOMIZATION_GRADER_THINKING_LEVEL: 'low' }
  assert.equal(run(grader).check('models').status, 'fail')
  const separate = { ...grader, HG_CUSTOMIZATION_GRADER_API_KEY: 'private-grading-key' }
  const checked = run(separate)
  assert.equal(checked.check('models').status, 'pass')
  assert.doesNotMatch(checked.text, /private-grading-key|judge\.example/)
  assert.equal(run({ ...separate, HG_CUSTOMIZATION_GRADER_WIRE_API: 'responses' }).check('models').status, 'fail')
  const low = { ...env, HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL: 'low' }
  for (const [key, value, expected] of [
    ['HG_CUSTOMIZATION_ACTOR_PI_WIRE_API', 'openai-responses', 'fail'],
    ['HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API', 'openai-responses', 'fail'],
    ['HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API', 'openai-completions', 'pass'],
  ]) assert.equal(run({ ...low, [key]: value }).check('models').status, expected)
})

test('the offline check distinguishes local estimates and declared planner limits without loading Pi', (t) => {
  const { run } = fixture(t)
  const env = {
    HG_CUSTOMIZATION_MODEL: 'unknown',
    HG_CUSTOMIZATION_API_KEY: 'private-credential',
    HG_CUSTOMIZATION_BASE_URL: 'https://private.example.invalid/v1',
    HG_CUSTOMIZATION_ACTOR_MODEL: 'fixture',
    HG_CUSTOMIZATION_ACTOR_API_KEY: 'private-credential',
    HG_CUSTOMIZATION_ACTOR_BASE_URL: 'https://private.example.invalid/v1',
  }
  assert.match(run(env).check('models').message, /本地默认，服务端未确认/)
  const settings = { ...env, HG_CUSTOMIZATION_PI_CONTEXT_WINDOW: '65536', HG_CUSTOMIZATION_PI_MAX_TOKENS: '4096' }
  const valid = run(settings)
  assert.match(valid.check('models').message, /65536（显式设置）.*4096（显式设置）/)
  const invalid = run({ ...settings, HG_CUSTOMIZATION_PI_MAX_TOKENS: '65537' })
  assert.equal(invalid.check('models').status, 'fail')
  assert.equal(invalid.check('limits').status, 'fail')
  assert.doesNotMatch(invalid.text + valid.text, /private-credential|private\.example|Should never/)
})
