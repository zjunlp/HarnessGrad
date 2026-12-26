import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { nativeFixture } from './native-fixture.ts'
import { runPiActor } from '../src/pi-actor.ts'
import { planEnvironment, taskEnvironments } from '../src/environments/catalog.ts'
import { ComponentInputError } from '../src/environments/component.ts'
import { repositoryProvider } from '../src/environments/repository-component.ts'
import { runPublicEntry } from '../src/environments/repository-verifier.ts'
import { readWorkspaceRecord, runTask } from '../src/environments/workspace.ts'
import { beforeGrading, observedEnvironment, restoredChecks } from '../src/field/observed-environment.ts'

const answer = { output: 'tests passed', skillRead: null, durationMs: 1 }
const fix = 'def boxes(n,size): return (n+size-1)//size\n'
function fixture(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), 'hg-public-checks-'))
  t.after(() => rmSync(tmp, { force: true, recursive: true }))
  const source = join(tmp, 'private-source')
  mkdirSync(join(source, 'checks'), { recursive: true })
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd: source, encoding: 'utf8', env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
  git('init', '-q')
  writeFileSync(join(source, 'pack.py'), 'def boxes(n,size): return n//size\n')
  writeFileSync(join(source, 'test_pack.py'), [
    'import unittest, pack',
    'class Pack(unittest.TestCase):',
    '    def test_boxes(self): self.assertEqual(pack.boxes(3,2),2)',
    'if __name__=="__main__": unittest.main()',
  ].join('\n'))
  writeFileSync(join(source, 'checks', 'inspect.mjs'), [
    "import fs from 'node:fs'",
    "import assert from 'node:assert/strict'",
    "assert.equal(process.permission.has('net'),false)",
    "assert.throws(()=>fs.writeFileSync('pack.py','tampered'))",
    "console.log('untrusted-stdout')",
    "console.error('untrusted-stderr')",
  ].join('\n'))
  writeFileSync(join(source, 'checks', 'inspect.py'), [
    'import os, socket, sys',
    'assert sys.argv == [__file__]',
    'assert not os.getenv("HOME") and not os.path.exists("/run/component.sock")',
    'try: socket.socket()',
    'except PermissionError: pass',
    'else: raise AssertionError()',
    'try: open("pack.py","w")',
    'except OSError: pass',
    'else: raise AssertionError()',
    'print("untrusted-stdout")',
    'print("untrusted-stderr", file=sys.stderr)',
  ].join('\n'))
  git('add', '.')
  git('-c','user.email=test@example.invalid','-c','user.name=Fixture','commit','-qm','Initial')
  const config = { source, commit: git('rev-parse','HEAD'), paths: ['.'], publicChecks: true,
    tests: [{ id: 'hidden-check', entry: 'test_pack.py', stdin: 'operator-input', stdout: '' }] }
  const request = {
    root: join(tmp,'sealed'), projectId: 'fixture', operationId: 'run', attemptId: 'run',
    version: 'v1', signal: t.signal, prompt: '修复装箱问题并运行仓库测试。',
  }
  const open = async (overrides: Record<string, unknown> = {}) => {
    const plan = repositoryProvider({ ...config, ...overrides })
    const live = await plan.open({ ...request, id: 'code', mounts: [] })
    t.after(() => live.close())
    const invoke = (input: object) => live.invoke!('verify', input)
    return { live, dir: live.mounts![0].source, invoke, plan }
  }
  return { config, request, open, tmp }
}

test('activation, script selection and observed results are independent of restored checks', async t => {
  const { open, config } = fixture(t)
  const off = await open({ publicChecks: false })
  assert.equal(off.live.tools, undefined)
  assert.throws(() => repositoryProvider({ ...config, publicChecks: ['test_pack.py'] }))
  const { live, dir, invoke } = await open()
  const other = await open({ tests: [] })
  assert.deepEqual(live.tools, other.live.tools)
  assert.equal(live.instructions, other.live.instructions)
  assert.doesNotMatch(JSON.stringify([live.tools, live.instructions]), /test_pack|hidden-check|operator-input/)
  const original = { entry: 'test_pack.py', runner: 'unittest' }
  const first = { runner: 'unittest', originalEntry: true, state: 'nonzero' }
  assert.deepEqual(await invoke(original), first)
  assert.deepEqual(await other.invoke(original), first)
  writeFileSync(join(dir,'pack.py'), fix)
  assert.deepEqual(await invoke(original), { ...first, state: 'zero' })
  writeFileSync(join(dir,'test_pack.py'), 'print("untrusted-stdout")\n')
  assert.deepEqual(await invoke({ entry: 'test_pack.py' }), { runner: 'python', originalEntry: false, state: 'zero' })
  const details = (await live.finish(answer)).details!
  assert.deepEqual(details.actorChecks, [
    { ...first, sameSubmission: false },
    { ...first, state: 'zero', sameSubmission: false },
    { runner: 'python', originalEntry: false, state: 'zero', sameSubmission: true },
  ])
  assert.deepEqual(details.programs, { total: 1, executed: 1, failed: 1, changedEntryRuns: 1 })
  await assert.rejects(invoke(original), ComponentInputError)
})

test('entry selection cannot smuggle shell arguments, new scripts, custom facts or paths', async t => {
  const { open, tmp } = fixture(t)
  const { dir, invoke, live } = await open({ tests: [], requireChanges: false })
  for (const runtime of ['python','node']) {
    const entry = 'checks/inspect.' + (runtime === 'python' ? 'py' : 'mjs')
    assert.deepEqual(await invoke({ entry }), { runner: runtime, originalEntry: true, state: 'zero' })
  }
  const other = join(dir, 'new.py')
  writeFileSync(other, 'print(1)')
  for (const params of [{ entry: 'new.py' }, { entry: '../secret.py' }, { entry: '/repo/pack.py' },
    { entry: 'pack.py', argv: [] }, { entry: 'pack.py', state: 'zero' }, { entry: 'pack.py', runner: 'shell' },
    { entry: 'checks/inspect.mjs', runner: 'unittest' }, { command: 'pwd' }])
    await assert.rejects(invoke(params), ComponentInputError)
  rmSync(other)
  symlinkSync(tmp, other)
  await assert.rejects(invoke({ entry: 'pack.py' }), ComponentInputError)
  rmSync(other)
  const details = (await live.finish(answer)).details!
  assert.deepEqual(details.checks, { total: 0, executed: 0, failed: 0 })
  assert.doesNotMatch(JSON.stringify(details), /inspect|\.py|\.mjs|untrusted-|private-source|hidden-check/)
})

test('public execution pins its read-only copy before later edits, and rejects over-budget snapshots', async t => {
  const { open } = fixture(t)
  const { dir, invoke, live } = await open({ limits: { maxFiles: 4 } })
  const pending = invoke({ entry: 'test_pack.py' })
  writeFileSync(join(dir, 'pack.py'), fix)
  assert.deepEqual(await pending, { runner: 'python', originalEntry: true, state: 'nonzero' })
  writeFileSync(join(dir, 'new'), 'ignored')
  await assert.rejects(invoke({ entry: 'test_pack.py' }), ComponentInputError)
  rmSync(join(dir, 'new'))
  const report = await live.finish(answer)
  assert.deepEqual(report.details?.actorChecks, [
    { runner: 'python', originalEntry: true, state: 'nonzero', sameSubmission: false },
  ])
  assert.deepEqual(report.details?.programs, { total: 1, executed: 1, failed: 0, changedEntryRuns: 0 })
})

test('failed launch, process interruption and process exit are distinct', async t => {
  const { open } = fixture(t)
  const { invoke, dir } = await open({ limits: { timeoutMs: 400 } })
  writeFileSync(join(dir,'pack.py'), 'import time\ntime.sleep(15)\n')
  assert.deepEqual(await invoke({ entry: 'pack.py' }), { runner: 'python', originalEntry: false, state: 'unfinished' })
  const original = process.env
  t.after(() => { process.env = original })
  process.env = { ...original, HG_BWRAP_BIN: '/bin/false' }
  assert.equal(await runPublicEntry(dir, 'pack.py', 'python', { signal: t.signal }), 'unconfirmed')
})

test('native Pi on an offline relay separates a shell event from a sealed actor check', nativeFixture('pi'), async t => {
  const { tmp, request, config } = fixture(t)
  const profile = join(tmp,'profiles.json')
  writeFileSync(profile, JSON.stringify({ environments: [{ id: 'project', title: 'Project',
    components: [{ id: 'code', type: 'repository', config }] }] }))
  const original = process.env
  const network = globalThis.fetch
  t.after(() => { process.env = original; globalThis.fetch = network })
  process.env = { ...original, HG_CUSTOMIZATION_ENVIRONMENTS: profile }
  assert.ok(taskEnvironments()[0].components[0].capabilities?.tools?.verify)
  const plan = planEnvironment('project')
  const command = (command: string) => ({ name: 'bash', args: { command } })
  const verify = (input: object) => command("/bin/node /run/task-client.mjs env code verify '" + JSON.stringify(input) + "'")
  const actions = [
    verify({ entry: 'test_pack.py', state: 'zero' }),
    verify({ entry: 'test_pack.py', runner: 'unittest' }),
    { name: 'write', args: { path: '/repo/pack.py', content: fix } },
    command('cd /repo && python3 -B test_pack.py'),
    verify({ entry: 'test_pack.py' }),
  ]
  let calls = 0
  const model = { model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1:1/api/v1/', apiKey: 'offline-only' }
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), model.baseUrl + 'chat/completions')
    const requestBody = String(options?.body)
    assert.doesNotMatch(requestBody, /hidden-check|operator-input|private-source/)
    const last = JSON.stringify(JSON.parse(requestBody).messages.at(-1))
    if (!calls) assert.match(requestBody, /env code verify/)
    if (calls === 2) assert.match(last, /nonzero/)
    if (calls === 4) assert.match(last, /OK/)
    if (calls === 5) assert.match(last, /\bzero\b/)
    const action = actions[calls++]
    const delta = action ? { tool_calls: [{ index: 0, id: 'call_' + calls, type: 'function',
      function: { name: action.name, arguments: JSON.stringify(action.args) } }] } : { content: '已完成。' }
    const event = (data: object, end: string | null) => 'data: ' + JSON.stringify({
      object: 'chat.completion.chunk', created: 1, model: model.model, id: 'req_' + calls,
      choices: [{ index: 0, delta: data, finish_reason: end }],
    }) + '\n\n'
    return new Response(event({ role: 'assistant', ...delta }, null) + event({}, action ? 'tool_calls' : 'stop') +
      'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const result = await runTask({ ...request, plan }, ({ files, prompt }) =>
    runPiActor({ prompt, files, signal: t.signal, model, onActivity() {} }))
  assert.equal(calls, 6)
  const { answer, evidence } = readWorkspaceRecord(request.root, request.projectId, result.receipt)
  assert.deepEqual(answer, result.answer)
  assert.doesNotMatch(JSON.stringify([evidence.events, answer]), /test_pack|operator-input|hidden-check|task-client|python3/)
  const report = answer.environment!
  assert.deepEqual(report.components[0].calls.map(c => c.ok), [false, true, true])
  const visible = beforeGrading(observedEnvironment(report, true))
  assert.doesNotMatch(JSON.stringify(visible), /test_pack|operator-input|hidden-check|task-client|python3|programs|checks":/)
  const checks = [
    { runner: 'unittest', originalEntry: true, sameSubmission: false, state: 'nonzero' },
    { runner: 'python', originalEntry: true, sameSubmission: true, state: 'zero' },
  ]
  const repo = visible[0].repository
  assert(repo && 'actorChecks' in repo)
  assert.deepEqual(repo.actorChecks, checks)
  assert.deepEqual(restoredChecks(report).restoredChecks?.[0].programs, {
    total: 1, executed: 1, failed: 0, changedEntryRuns: 0,
  })
  assert.equal(answer.commands?.filter(c => c.command === 'shell').length, 1)
  report.components[0].details!.actorChecks = [{ ...checks[0], runner: 'sensitive' }, checks[1]]
  assert(!('actorChecks' in beforeGrading(observedEnvironment(report, true))[0].repository!))
})
