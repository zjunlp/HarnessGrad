import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { planEnvironment } from '../src/environments/catalog.ts'
import type { ComponentContext } from '../src/environments/component.ts'
import { repositoryProvider } from '../src/environments/repository-component.ts'
import {
  applyChanges, committedTree, repositoryLimits, treeDigest, withTree, type RepositoryChange,
} from '../src/environments/repository-tree.ts'
import { sha256 } from '../src/environments/store.ts'
import { runTask } from '../src/environments/workspace.ts'

const answer = { output: 'all tests passed', durationMs: 1, skillRead: null }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-repository-component-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'private-repository')
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd: source, encoding: 'utf8', env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
  mkdirSync(join(source, 'src'), { recursive: true })
  writeFileSync(join(source, 'src/main.py'), 'print("todo")\n')
  writeFileSync(join(source, 'src/old'), 'old')
  writeFileSync(join(source, 'index.html'), '<script src="app.js"></script>')
  writeFileSync(join(source, 'app.js'), 'console.log("todo")')
  git('init', '-q')
  git('add', '.')
  const commit = () => {
    git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  const config = { source, commit: commit(), paths: ['src'] }
  writeFileSync(join(source, 'src/main.py'), 'uncommitted')
  writeFileSync(join(source, 'untracked'), 'private')
  const context: ComponentContext = {
    root, signal: t.signal, projectId: 'demo', operationId: 'op', attemptId: 'a', version: '1', id: 'repo', mounts: [],
  }
  const open = async (options: Record<string, unknown> = {}) => {
    const plan = repositoryProvider({ ...config, ...options })
    const live = await plan.open(context)
    t.after(() => live.close())
    const [mount] = live.mounts!
    assert.equal(mount.target, '/repo')
    assert.equal(mount.writable, true)
    return { live, dir: mount.source, plan }
  }
  return { config, context, git, commit, open }
}

test('a pinned private copy yields reusable binary and mode changes and runs isolated Python and Node CLIs', async t => {
  const { config, open } = fixture(t)
  const prior = process.env.HG_REPO_CANARY
  process.env.HG_REPO_CANARY = 'private-env'
  t.after(() => {
    if (prior === undefined) delete process.env.HG_REPO_CANARY
    else process.env.HG_REPO_CANARY = prior
  })
  const bytes = Buffer.from([0, 255, 42])
  const { live, dir, plan } = await open({
    files: [
      { path: 'src/bytes', sha256: sha256(bytes) },
      { path: 'src/main.py', executable: true, contains: ['upper'], excludes: ['todo'] },
    ],
    tests: [
      { id: 'private-one', entry: 'src/main.py', stdin: 'sample one\n', stdout: 'SAMPLE ONE\n' },
      { id: 'private-two', entry: 'src/count.mjs', stdin: 'sample two', stdout: '10\n' },
    ],
  })
  assert.notEqual(dir, config.source)
  assert.equal(existsSync(join(dir, '.git')), false)
  assert.equal(existsSync(join(dir, 'untracked')), false)
  assert.equal(readFileSync(join(dir, 'src/main.py'), 'utf8'), 'print("todo")\n')
  writeFileSync(join(dir, 'src/main.py'), 'import os\nassert "HG_REPO_CANARY" not in os.environ\nprint(input().upper())\n')
  chmodSync(join(dir, 'src/main.py'), 0o755)
  writeFileSync(join(dir, 'src/bytes'), bytes)
  rmSync(join(dir, 'src/old'))
  writeFileSync(join(dir, 'src/lib.cjs'), 'module.exports = s => s.length')
  writeFileSync(join(dir, 'src/count.mjs'), [
    "import fs from 'node:fs'",
    "import assert from 'node:assert/strict'",
    "import count from './lib.cjs'",
    "import { spawnSync } from 'node:child_process'",
    "assert.equal(process.env.HG_REPO_CANARY, undefined)",
    "assert.equal(process.permission.has('net'), false)",
    "assert.throws(() => fs.writeFileSync('/work/src/side-effect', 'x'))",
    "assert.throws(() => spawnSync(process.execPath, ['--version']))",
    "assert.equal(fs.existsSync('/work/.git'), false)",
    "console.log(count(fs.readFileSync(0, 'utf8')))",
  ].join('\n'))
  const report = await live.finish(answer)
  assert.equal(report.status, 'pass', JSON.stringify(report.details?.checks))
  assert.deepEqual(report.details!.checks, { total: 4, executed: 4, failed: 0 })
  assert.deepEqual(report.details!.programs, { total: 2, executed: 2, failed: 0, changedEntryRuns: 2 })
  assert.equal(report.details!.commit, config.commit)
  assert.doesNotMatch(JSON.stringify([live.instructions, plan.identity, report]),
    /private-repository|private-env|private-one|private-two|sample one|SAMPLE ONE|sample two|hg-repository-/)
  await live.close()
  assert.equal(existsSync(dir), false)
  assert.equal(readFileSync(join(config.source, 'src/main.py'), 'utf8'), 'uncommitted')
  const limits = repositoryLimits()
  const base = committedTree(config.source, config.commit, limits)
  const changes = report.details!.changes as RepositoryChange[]
  assert.equal(report.details!.baseDigest, treeDigest(base))
  const restored = applyChanges(base, config.paths, changes)
  assert.equal(report.details!.finalDigest, treeDigest(restored))
  await withTree(restored, limits, async directory => {
    assert.deepEqual(readFileSync(join(directory, 'src/bytes')), bytes)
    assert.equal(existsSync(join(directory, 'src/old')), false)
    assert.equal(restored.get('src/main.py')?.mode, '100755')
  })
})

test('a later component reads the live mounted page and the final changes survive close', async t => {
  const { open } = fixture(t)
  const files = [{ path: 'app.js', contains: ['updated'] }]
  const { live, dir } = await open({ paths: ['index.html', 'app.js'], files })
  files[0].contains[0] = 'mutated-later'
  writeFileSync(join(dir, 'app.js'), 'console.log("updated")')
  const source = live.mounts!.find(m => m.target === '/repo')!.source
  assert.match(readFileSync(join(source, 'app.js'), 'utf8'), /updated/)
  const report = await live.finish(answer)
  assert.equal(report.status, 'pass')
  assert.equal(await live.finish(answer), report)
  await live.close()
  assert.equal(existsSync(source), false)
  assert.equal((report.details!.changes as RepositoryChange[])[0].path, 'app.js')
})

test('a registered web component checks the modified repository in Chromium and recovers both sealed verdicts', {
  skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for offline Chromium',
}, async t => {
  const { config, context } = fixture(t)
  const catalog = join(context.root, 'profiles.json')
  const original = process.env
  process.env = { ...original, HG_CUSTOMIZATION_ENVIRONMENTS: catalog }
  t.after(() => { process.env = original })
  writeFileSync(catalog, JSON.stringify({
    environments: [{ id: 'site', title: 'Edit a static app', components: [
      { id: 'code', type: 'repository', config: { ...config, paths: ['index.html', 'app.js'] } },
      { id: 'preview', type: 'web', needs: ['code'], config: {
        staticRoot: '.', start: '/index.html',
        checks: [{ name: 'ready', selector: '#done', text: 'Ready', expect: 'required' }],
      } },
    ] }],
  }))
  const attempt = { ...context, root: join(context.root, 'state'), prompt: 'Fix the page', plan: planEnvironment('site') }
  let copy = ''
  const result = await runTask(attempt, async ({ files }) => {
    copy = files!.mounts!.find(m => m.target === '/repo')!.source
    assert.doesNotMatch(JSON.stringify(files!.components), /private-repository|#done|Ready/)
    writeFileSync(join(copy, 'index.html'), '<p id="done">Waiting</p><script src="app.js"></script>')
    writeFileSync(join(copy, 'app.js'), 'document.querySelector("#done").textContent = "Ready"')
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      request({ socketPath: files!.componentSocket, method: 'POST', path: '/preview/navigate', agent: false }, resolve)
        .on('error', reject).end(JSON.stringify({ path: '/index.html' }))
    })
    assert.equal(response.statusCode, 200)
    assert.match((JSON.parse(await text(response)) as { text: string }).text, /Ready/)
    return { output: 'done', skillRead: null }
  })
  assert.equal(existsSync(copy), false)
  const [code, web] = result.answer.environment!.components
  assert.deepEqual([code.status, web.status], ['pass', 'pass'])
  assert.deepEqual((code.details!.changes as RepositoryChange[]).map(c => c.path), ['app.js', 'index.html'])
  assert.deepEqual(web.calls.map(c => c.tool), ['navigate'])
  assert.doesNotMatch(JSON.stringify(result), /private-repository|hg-repository-/)
  assert.deepEqual(await runTask(attempt, () => assert.fail('unexpected second dispatch')), result)
})

test('out-of-scope edits, links and sensitive changes never export file bytes', async t => {
  const { open, config } = fixture(t)
  const edits = [
    (dir: string) => writeFileSync(join(dir, 'app.js'), 'outside'),
    (dir: string) => symlinkSync('/etc/passwd', join(dir, 'src/new')),
    (dir: string) => linkSync(join(dir, 'index.html'), join(dir, 'src/new')),
    (dir: string) => writeFileSync(join(dir, 'src/token.js'), 'api_key = "sk-fixture-credential"'),
    (dir: string) => writeFileSync(join(dir, 'src/new'), config.source),
  ]
  for (const edit of edits) {
    const { live, dir } = await open()
    edit(dir)
    const report = await live.finish(answer)
    assert.equal(report.status, 'fail')
    assert.equal(report.details, undefined)
    assert.doesNotMatch(JSON.stringify(report), /outside|fixture-credential|private-repository/)
    await live.close()
  }
})

test('the actor cannot certify an unchecked claim and timed-out checks remain unmeasured', async t => {
  const { open } = fixture(t)
  const unchanged = await open()
  assert.equal((await unchanged.live.finish(answer)).status, 'fail')
  const checked = await open({
    requireChanges: false,
    files: [{ path: 'absent' }, { path: 'src/main.py', excludes: ['todo'] }],
    tests: [{ id: 'wrong', entry: 'src/main.py', stdout: 'todo' }],
  })
  const fail = await checked.live.finish(answer)
  assert.equal(fail.status, 'fail')
  assert.deepEqual(fail.details!.checks, { total: 3, executed: 3, failed: 3 })
  assert.deepEqual(fail.details!.programs, { total: 1, executed: 1, failed: 1, changedEntryRuns: 0 })
  const slow = await open({
    tests: [{ id: 'timeout', entry: 'src/loop.js', stdout: '' }], limits: { timeoutMs: 250 },
  })
  writeFileSync(join(slow.dir, 'src/loop.js'), 'while(true) {}')
  const incomplete = await slow.live.finish(answer)
  assert.equal(incomplete.status, 'uncertain')
  assert.deepEqual(incomplete.details!.checks, { total: 1, executed: 0, failed: 0 })
  assert.deepEqual(incomplete.details!.programs, { total: 1, executed: 0, failed: 0, changedEntryRuns: 0 })
})

test('private checks affect identity and invalid plans fail before mounting', async t => {
  const { config, context, git, commit } = fixture(t)
  const test = { id: 'one', entry: 'src/main.py', stdout: 'expected' }
  const plan = repositoryProvider({ ...config, tests: [test] })
  const other = repositoryProvider({ ...config, tests: [{ ...test, stdout: 'changed' }] })
  assert.notDeepEqual(plan.identity, other.identity)
  assert.doesNotMatch(JSON.stringify(plan.identity), /expected|private-repository/)
  assert.throws(() => repositoryProvider({ ...config, commit: 'HEAD' }))
  assert.throws(() => repositoryProvider({ ...config, paths: ['../'] }))
  assert.throws(() => repositoryProvider({ ...config, tests: [test, test] }))
  assert.throws(() => repositoryProvider({ ...config, tests: [{ ...test, entry: '/tmp/entry' }] }))
  assert.throws(() => repositoryProvider({ ...config, files: [{ path: 'app.js', typo: true }] }))
  assert.throws(() => repositoryProvider({ ...config, limits: { maxBytes: 1 } }))
  await assert.rejects(plan.open({ ...context, mounts: [{ source: config.source, target: '/repo' }] }), /冲突/)
  writeFileSync(join(config.source, '.env'), 'hidden')
  git('add', '.env')
  assert.throws(() => repositoryProvider({ ...config, commit: commit() }), /凭据/)
})

test('a repository verifier reads only explicitly authorized, staged runtimes in Python and Node', async t => {
  const { config, context } = fixture(t)
  const registry = join(context.root, 'profiles.json')
  const original = process.env
  process.env = { ...original, HG_CUSTOMIZATION_ENVIRONMENTS: registry }
  t.after(() => { process.env = original })
  const { runtimeTree } = await import('../src/environments/runtime-files.ts')
  const data = (id: string) => {
    const source = join(context.root, id)
    writeFileSync(source, id)
    return { id, type: 'runtime', config: { source, runtime: 'data', version: '1', sha256: runtimeTree(source).sha256 } }
  }
  const rates = data('rates'), other = data('other')
  const tests = [
    { id: 'py', entry: 'src/main.py', stdout: 'rates\n' },
    { id: 'js', entry: 'src/main.cjs', stdout: 'rates\n' },
  ]
  const register = (needs: string[], verifyWith: string[]) => {
    writeFileSync(registry, JSON.stringify({ environments: [{ id: 'suite', title: 'rates', components: [
      rates, other, { id: 'code', type: 'repository', needs, config: { ...config, tests, verifyWith } },
    ] }] }))
    return planEnvironment('suite')
  }
  assert.throws(() => register([], ['rates']), /配置/)
  assert.throws(() => register(['rates'], ['other']), /配置/)
  assert.throws(() => register(['rates'], ['rates', 'rates']))
  const plan = register(['rates', 'other'], ['rates'])
  const attempt = { ...context, root: join(context.root, 'state'), prompt: 'read rates', plan }
  const result = await runTask(attempt, async ({ files }) => {
    const actor = files!.mounts!
    assert.ok(actor.find(m => m.target === '/tools/other'))
    const dir = actor.find(m => m.target === '/repo')!.source
    writeFileSync(join(dir, 'src/main.py'), [
      'import os', 'assert not os.path.exists("/tools/other")',
      'path = "/tools/rates/payload"', 'print(open(path).read())',
      'try: open(path, "w")', 'except OSError: pass', 'else: raise AssertionError()',
    ].join('\n'))
    writeFileSync(join(dir, 'src/main.cjs'), [
      'const fs = require("node:fs"), assert = require("node:assert/strict")',
      'assert.throws(() => fs.readFileSync("/tools/other/payload"))',
      'console.log(fs.readFileSync("/tools/rates/payload", "utf8"))',
      'assert.throws(() => fs.writeFileSync("/tools/rates/payload", "edited"))',
    ].join('\n'))
    return { output: 'done', skillRead: null }
  })
  const repo = result.answer.environment!.components.at(-1)!
  assert.equal(repo.status, 'pass', JSON.stringify(repo.details?.programs))
  assert.deepEqual(repo.details?.programs, { total: 2, executed: 2, failed: 0, changedEntryRuns: 2 })
  assert.equal(readFileSync(rates.config.source, 'utf8'), 'rates')
})

test('an unauthorized or changed runtime cannot supply verifier data', async t => {
  const { config, context } = fixture(t)
  const { runtimeTree } = await import('../src/environments/runtime-files.ts')
  const source = join(context.root, 'staged')
  mkdirSync(source)
  writeFileSync(join(source, 'payload'), 'original')
  const plan = repositoryProvider({
    ...config, verifyWith: ['rates'], tests: [{ id: 'test', entry: 'src/main.py', stdout: 'todo\n' }],
  })
  const mount = { source, target: '/tools/rates', runtimeDigest: runtimeTree(source).sha256 }
  for (const mounts of [[], [{ ...mount, writable: true }], [{ source, target: mount.target }]])
    await assert.rejects(plan.open({ ...context, mounts }), /只读运行时/)
  const live = await plan.open({ ...context, mounts: [mount] })
  t.after(() => live.close())
  writeFileSync(join(source, 'payload'), 'tampered')
  assert.equal((await live.finish(answer)).status, 'uncertain')
})

test('restored Python entries see script argv and unittest.main loads the intended module', async t => {
  const { open } = fixture(t)
  const { live, dir } = await open({ tests: [
    { id: 'direct', entry: 'src/main.py', stdout: 'script\n' },
    { id: 'suite', entry: 'src/check.py', stdout: 'ran\n' },
  ] })
  writeFileSync(join(dir, 'src/main.py'), [
    'import sys',
    'assert sys.argv == [__file__]',
    'print("script")',
  ].join('\n'))
  writeFileSync(join(dir, 'src/check.py'), [
    'import unittest',
    'class Entry(unittest.TestCase):',
    '    def test_main(self): print("ran")',
    'if __name__ == "__main__": unittest.main()',
  ].join('\n'))
  const report = await live.finish(answer)
  assert.deepEqual(report.details?.programs, { total: 2, executed: 2, failed: 0, changedEntryRuns: 2 })
  assert.equal(report.status, 'pass')
})

test('public repository verification and a restored check with verifyWith can distinguish their runtime inputs', async t => {
  const { config, context } = fixture(t)
  const { runtimeTree } = await import('../src/environments/runtime-files.ts')
  const source = join(context.root, 'rates')
  mkdirSync(source)
  writeFileSync(join(source, 'payload'), 'fixture')
  const plan = repositoryProvider({
    ...config, publicChecks: true, verifyWith: ['rates'],
    tests: [{ id: 'read', entry: 'src/main.py', stdout: 'fixture\n' }],
  })
  const mount = { source, target: '/tools/rates', runtimeDigest: runtimeTree(source).sha256 }
  const live = await plan.open({ ...context, mounts: [mount] })
  t.after(() => live.close())
  writeFileSync(join(live.mounts![0].source, 'src/main.py'), 'print(open("/tools/rates/payload").read())\n')
  const observed = await live.invoke!('verify', { entry: 'src/main.py' })
  assert.deepEqual(observed, { runner: 'python', originalEntry: false, state: 'nonzero' })
  const result = await live.finish(answer)
  assert.equal(result.status, 'pass')
  assert.deepEqual(result.details?.actorChecks,
    [{ runner: 'python', originalEntry: false, state: 'nonzero', sameSubmission: true }])
  assert.deepEqual(result.details?.programs, { total: 1, executed: 1, failed: 0, changedEntryRuns: 1 })
})
