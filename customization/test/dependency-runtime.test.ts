import assert from 'node:assert/strict'
import { nativeFixture } from './native-fixture.ts'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import { runActor } from '../src/actor.ts'
import { runOpenCodeActor } from '../src/opencode-actor.ts'
import { runPiActor } from '../src/pi-actor.ts'
import { dependencyStatus } from '../src/dependency-check.ts'
import { answerCommands, answerCommandMounts } from '../src/answer-commands.ts'
import { validateComponent } from '../src/components.ts'
import { matchesVersion, prepareSkillDependencies, skillPackages } from '../src/dependency-runtime.ts'
import { offlineWheels, wheel } from './wheel-fixture.ts'

const requirement = 'toy-dist>=1.9,<2'
const script = 'scripts/run.py'
const command = 'python3 .agents/skills/package-check/' + script
const code = `import os, shutil
from pathlib import Path
import toy_dist
assert all(shutil.which(name) for name in ${JSON.stringify(answerCommands)})
assert Path(toy_dist.__file__).is_relative_to('/work/.agents')
assert not os.getenv('HG_CUSTOMIZATION_WHEELHOUSE')
assert not os.getenv('PACKAGE_FIXTURE_SENTINEL')
import socket
try:
    with socket.socket(socket.AF_UNIX) as client:
        client.connect('/run/model.sock')
except OSError:
    pass
else:
    raise AssertionError('bridge accessible to a script')
try:
    Path(toy_dist.__file__).write_text('changed')
except OSError:
    pass
else:
    raise AssertionError('writable package')
print('isolated-result',toy_dist.answer(7))
`
const skill: Skill = {
  name: 'package-check',
  summary: '检查合成模块',
  markdown: '---\nname: package-check\ndescription: test a prepared package\n---\nRun ' + command + '.\n',
  files: { [script]: code },
  runtime: { packages: [requirement] },
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hg-dependencies-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  offlineWheels(t, root)
  process.env.PACKAGE_FIXTURE_SENTINEL = 'hidden-package-fixture'
  await writeFile(join(root, 'toy_dist-1.10-py3-none-any.whl'), wheel('toy_dist', '1.10', 'def answer(n): return n * 3'))
  return root
}

test('shared answer commands match the read-only mounts and supported plugin dependencies', () => {
  const system = ['bash', 'sh', 'ls', 'cat', 'sed', 'grep', 'wc', 'head', 'tail', 'env', 'mkdir', 'python3']
  assert.deepEqual(answerCommands, [...system, 'node'])
  assert.deepEqual(answerCommandMounts('/host/node'), [
    ...['prlimit', ...system].flatMap(name => ['--ro-bind', '/usr/bin/' + name, '/bin/' + name]),
    '--ro-bind', '/host/node', '/bin/node',
  ])
  const declared = (commands: string[]) => ({
    dependencies: { python: [], commands, packages: [], services: [], notes: [], network: false },
  })
  assert.equal(dependencyStatus(declared([...answerCommands])).status, 'ready')
  for (const name of ['prlimit', 'rg', 'mv', 'rm', 'python'])
    assert.equal(dependencyStatus(declared([name])).status, 'blocked', name)
  assert.equal(dependencyStatus({ ...declared(['mkdir']), kind: 'mcp' }).status, 'blocked')
})

test('Python requirements use the isolated interpreter patch release', () => {
  const version = execFileSync('/usr/bin/python3', ['-IBS', '-c', 'import sys;print("%d.%d.%d"%sys.version_info[:3])'],
    { encoding: 'utf8' }).trim()
  const status = (python: string) => dependencyStatus({
    dependencies: { python: [python], commands: [], packages: [], services: [], notes: [], network: false },
  })
  assert.equal(status('==' + version).status, 'ready')
  assert.equal(status('>=' + version).status, 'ready')
  assert.equal(status('!=' + version).status, 'blocked')
  assert.equal(status('>' + version).status, 'blocked')
  assert.ok(status('<' + version).reasons.join(' ').includes('隔离环境为 ' + version))
  const minor = version.split('.').slice(0, 2).join('.')
  assert.equal(dependencyStatus({ runtime: { python: minor } }).status, 'ready')
  assert.equal(status('==' + minor + '.*').status, 'ready')
  assert.doesNotThrow(() => validateComponent({ ...skill, runtime: { python: '>=' + version } }))
})

test('numeric Python release ranges reject unsupported specifiers', () => {
  for (const spec of ['3', '3.10', '==3.10.*', '!=3.11.*,>=3.9,<4', '~=3.10.0', '<=3.10', '==3.10.0'])
    assert.equal(matchesVersion('3.10', spec), true, spec)
  for (const spec of [
    '3.11',
    '3.*',
    '==3.1.*',
    '~=3',
    '~=3.9.9',
    '>=3.11',
    '>3.10',
    '>=3.9,',
    '3.10rc1',
    '!=3.10',
  ])
    assert.equal(matchesVersion('3.10', spec), false, spec)
})

test('runtime declarations and imported requirements are both available for preparation', () => {
  assert.deepEqual(
    skillPackages({
      ...skill,
      dependencies: {
        python: [],
        packages: [requirement, 'toy-other'],
        network: false,
        services: [],
        commands: [],
        notes: [],
      },
    }),
    [requirement, 'toy-other'],
  )
  assert.equal(dependencyStatus({ ...skill, kind: 'mcp' }).status, 'blocked')
})

function answer(res: ServerResponse, shell: string | undefined, first: boolean) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (shell) {
    const push = (delta: object, finish_reason: string | null = null) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id: first ? 'req1' : 'req2',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    push({ role: 'assistant' })
    if (first)
      push({
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: shell, arguments: JSON.stringify({ command }) },
          },
        ],
      })
    else push({ content: 'done' })
    push({}, first ? 'tool_calls' : 'stop')
    return res.end('data: [DONE]\n\n')
  }
  const id = first ? 'resp_1' : 'resp_2'
  const item = first
    ? {
        type: 'function_call',
        name: 'exec_command',
        status: 'completed',
        id: 'fc_1',
        call_id: 'call_1',
        arguments: JSON.stringify({ cmd: command }),
      }
    : {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        id: 'msg_1',
        content: [{ type: 'output_text', text: 'done', annotations: [] }],
      }
  const event = (type: string, data: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  event('response.created', { response: { id } })
  event('response.output_item.added', { output_index: 0, item })
  if (!first) event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'done' })
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', {
    response: { id, model: 'fixture', status: 'completed', object: 'response', output: [item] },
  })
  res.end()
}

for (const [harness, run, shell] of [
  ['codex', runActor, undefined],
  ['pi', runPiActor, 'bash'],
  ['opencode', runOpenCodeActor, 'shell'],
] as const) {
  test(
    harness + ' loads only the prepared package tree read-only through its native shell',
    nativeFixture(harness),
    async (t) => {
      const root = await setup(t)
      const requests: string[] = []
      const server = createServer(async (req, res) => {
        requests.push(await text(req))
        answer(res, shell, requests.length === 1)
      })
      t.after(() => {
        server.close()
        server.closeAllConnections()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const addr = server.address()
      assert.ok(addr && typeof addr !== 'string')
      const input = {
        model: {
          model: 'fixture',
          baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
          apiKey: 'fixture-local-key',
        },
        prompt: 'Use the prepared helper.',
        signal: AbortSignal.timeout(20_000),
        onActivity() {},
      }
      async function check(component: Skill, expected: RegExp) {
        requests.length = 0
        const result = await run({ ...input, skills: [component] })
        assert.equal(requests.length, 2)
        assert.ok(!requests.join('').includes(root))
        assert.ok(!requests.join('').includes('hidden-package-fixture'))
        const payload = JSON.parse(requests[1])
        const stdout = shell ? payload.messages.at(-1).content : payload.input.at(-1).output
        assert.match(JSON.stringify(stdout), expected)
        assert.equal(result.executions?.[0].status, 'succeeded')
      }
      const { runtime, ...plain } = skill
      const declared = {
        ...plain,
        dependencies: {
          python: ['>=3'],
          packages: [requirement],
          network: false,
          services: [],
          commands: [],
          notes: [],
        },
      }
      const [prepared] = await prepareSkillDependencies([shell ? declared : skill])
      await check(prepared, /isolated-result 21/)
      const standard = [
        'from importlib.util import find_spec',
        'assert find_spec("toy_dist") is None',
        'print("standard-only")',
      ].join('\n')
      await check({ ...plain, files: { [script]: standard } }, /standard-only/)
    },
  )
}
