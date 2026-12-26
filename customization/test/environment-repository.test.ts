import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  assessRepository, EnvironmentIntegrityError, pythonRepositoryVerifier, runRepository,
} from '../src/environments/index.ts'

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'hg-environment-repo-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const source = join(parent, 'source')
  mkdirSync(join(source, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd: source, encoding: 'utf8', env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
  git('init', '--quiet')
  writeFileSync(join(source, 'src/old'), 'remove')
  writeFileSync(join(source, 'src/main.py'), "from helpers import upper\nprint(upper(input()))\n")
  writeFileSync(join(source, 'policy.txt'), 'protected')
  git('add', '.')
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'fixture')
  const commit = git('rev-parse', 'HEAD')
  writeFileSync(join(source, 'src/main.py'), 'uncommitted')
  writeFileSync(join(source, 'untracked'), 'private')
  return {
    root: join(parent, 'state'), source, commit, paths: ['src'],
    projectId: 'project', operationId: 'op', attemptId: 'attempt', version: 'v1',
  }
}

test('a pinned Git tree restores additions, removals, binary bytes and executable modes in a clean offline verifier', async t => {
  const request = fixture(t)
  let actorDir = ''
  const trial = await runRepository(request, ({ directory }) => {
    actorDir = directory
    assert.equal(existsSync(join(directory, '.git')), false)
    assert.equal(existsSync(join(directory, 'untracked')), false)
    assert.match(readFileSync(join(directory, 'src/main.py'), 'utf8'), /from helpers/)
    writeFileSync(join(directory, 'src/helpers.py'), 'def upper(s): return s.upper()\n')
    writeFileSync(join(directory, 'src/bytes'), Buffer.from([0, 255]))
    chmodSync(join(directory, 'src/main.py'), 0o755)
    rmSync(join(directory, 'src/old'))
    return 'done'
  })
  assert.equal(existsSync(actorDir), false)
  assert.equal(readFileSync(join(request.source, 'src/main.py'), 'utf8'), 'uncommitted')
  assert.equal(existsSync(join(request.source, 'src/helpers.py')), false)
  assert.deepEqual(trial.result.changes.map(c => [c.path, c.kind]), [
    ['src/bytes', 'add'], ['src/helpers.py', 'add'], ['src/main.py', 'modify'], ['src/old', 'delete'],
  ])
  assert.notEqual(trial.result.baseDigest, trial.result.finalDigest)
  const evaluate = { ...request, receipt: trial.receipt, tests: ['upper'] }
  const missing = await assessRepository(evaluate, ({ directory }) => {
    assert.notEqual(actorDir, directory)
    assert.equal(existsSync(join(directory, 'src/old')), false)
    assert.equal(statSync(join(directory, 'src/main.py')).mode & 0o777, 0o755)
    assert.deepEqual([...readFileSync(join(directory, 'src/bytes'))], [0, 255])
    return { exitCode: 0, executed: [], failed: [] }
  })
  assert.equal(missing.status, 'uncertain')
  assert.deepEqual(missing.missing, ['upper'])
  const report = await assessRepository(evaluate, pythonRepositoryVerifier([
    { id: 'upper', entry: 'src/main.py', stdin: 'apple\n', stdout: 'APPLE\n' },
  ], { timeoutMs: 10_000 }))
  assert.equal(report.status, 'pass', JSON.stringify(report))
  const wrong = await assessRepository(evaluate, pythonRepositoryVerifier([
    { id: 'upper', entry: 'src/main.py', stdin: 'apple\n', stdout: 'incorrect\n' },
  ], { timeoutMs: 10_000 }))
  assert.equal(wrong.status, 'fail')
  assert.deepEqual(wrong.report.failed, ['upper'])
})

test('repository capture rejects unapproved changes and links before sealing an answer', async t => {
  const request = fixture(t)
  await assert.rejects(runRepository(request, ({ directory }) => {
    writeFileSync(join(directory, 'policy.txt'), 'changed')
    return 'done'
  }), /授权路径/)
  await assert.rejects(runRepository({ ...request, operationId: 'link', attemptId: 'link' }, ({ directory }) => {
    symlinkSync(join(request.source, 'untracked'), join(directory, 'src/link'))
    return 'done'
  }), EnvironmentIntegrityError)
  assert.throws(() => runRepository({ ...request, paths: ['../'] }, () => 'done'), EnvironmentIntegrityError)
  assert.throws(() => runRepository({ ...request, commit: 'HEAD' }, () => 'done'), EnvironmentIntegrityError)
  assert.throws(() => runRepository({ ...request, limits: { maxFiles: 1 } }, () => 'done'), EnvironmentIntegrityError)
  assert.throws(() => runRepository({ ...request, limits: { maxBytes: 1 } }, () => 'done'), EnvironmentIntegrityError)
  assert.throws(() => runRepository({ ...request, source: join(request.source, 'src') }, () => 'done'), EnvironmentIntegrityError)
})

test('the independent Python test cannot see the host source or write the restored project', async t => {
  const request = fixture(t)
  const trial = await runRepository(request, ({ directory }) => {
    writeFileSync(join(directory, 'src/main.py'), [
      'import os',
      'assert not os.path.exists(' + JSON.stringify(request.source) + ')',
      "assert not os.path.exists('/work/.git')",
      'try:',
      "  open('/work/policy.txt','w').write('wrong')",
      'except OSError:',
      "  print('isolated')",
    ].join('\n'))
    return 'done'
  })
  const result = await assessRepository({ ...request, receipt: trial.receipt, tests: ['isolation'] },
    pythonRepositoryVerifier([{ id: 'isolation', entry: 'src/main.py', stdin: '', stdout: 'isolated\n' }],
      { timeoutMs: 10_000 }))
  assert.equal(result.status, 'pass', JSON.stringify(result))
})
