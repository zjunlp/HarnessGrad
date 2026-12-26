import assert from 'node:assert/strict'
import { nativeFixture } from './native-fixture.ts'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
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
import {
  inspectPackages,
  matchesVersion,
  skillPackages,
  skillPackageMounts,
} from '../src/dependency-runtime.ts'

const requirement = 'toy-dist>=1.9,<2'
const script = 'scripts/run.py'
const command = 'python3 .agents/skills/package-check/' + script
const code = `import os, shutil, sys
from pathlib import Path
import toy_dist
assert all(shutil.which(name) for name in ${JSON.stringify(answerCommands)})
assert toy_dist.__file__ == '/opt/skill-packages/toy_dist.py'
assert not os.getenv('HG_CUSTOMIZATION_SKILL_PACKAGES')
assert not os.getenv('PACKAGE_FIXTURE_SENTINEL')
assert not hasattr(sys, 'ran_pth')
import socket
try:
    with socket.socket(socket.AF_UNIX) as client:
        client.connect('/run/model.sock')
except OSError:
    pass
else:
    raise AssertionError('bridge accessible to a script')
assert not Path('/opt/packages').exists()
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
  const dir = join(root, 'prepared')
  const meta = join(dir, 'toy_dist-1.10.dist-info', 'METADATA')
  await mkdir(join(dir, 'toy_dist-1.10.dist-info'), { recursive: true })
  await writeFile(meta, 'Metadata-Version: 2.2\nName: Toy_Dist\nVersion: 1.10\n\nDescription\n')
  const source = 'def answer(n): return n * 3\n'
  await writeFile(join(dir, 'toy_dist.py'), source)
  await writeFile(join(dir, 'bad.pth'), 'import sys; sys.ran_pth = True\n')
  for (const [key, value] of Object.entries({
    HG_CUSTOMIZATION_SKILL_PACKAGES: dir,
    PACKAGE_FIXTURE_SENTINEL: 'hidden-package-fixture',
  })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  return { root, dir, meta, source }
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

test('numeric release ranges use normalized distribution names and reject unsupported specifiers', async (t) => {
  const f = await setup(t)
  await writeFile(join(f.dir, 'toy_dist.py'), 'import sys\nraise RuntimeError("must not execute")\n')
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
  const invalid = [
    'toy-dist @ https://example.invalid',
    '../toy-dist',
    'toy-dist[extra]',
    'toy-dist;echo',
    'toy-dist>=2rc1',
  ]
  const missing = ['missing', 'toy-dist>1.10', 'toy-dist==1.9.*']
  const available = [requirement, 'Toy.dist', 'toy_dist ~= 1.10', 'TOY_DIST==1.10.0']
  assert.deepEqual(inspectPackages([...available, ...missing, ...invalid]), {
    configured: true,
    available,
    matched: available.map((requirement) => ({ requirement, version: '1.10' })),
    missing: [...missing, ...invalid],
    invalid,
    issues: [
      { requirement: 'missing', reason: 'missing', versions: [] },
      { requirement: 'toy-dist>1.10', reason: 'mismatch', versions: ['1.10'] },
      { requirement: 'toy-dist==1.9.*', reason: 'mismatch', versions: ['1.10'] },
    ],
  })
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
  await mkdir(join(f.dir, 'other.dist-info'))
  await writeFile(join(f.dir, 'other.dist-info', 'METADATA'), 'Name: toy-dist\nVersion: 1.9\n')
  assert.deepEqual(inspectPackages([requirement]).missing, [requirement])
})

test('no implicit mounts, host lookup, startup hooks or symlinked metadata', async (t) => {
  const f = await setup(t)
  const baseline = await skillPackageMounts(f.root, [])
  assert.ok(!baseline.includes(f.dir))
  await assert.rejects(skillPackageMounts(f.root, [{ ...skill, kind: 'mcp' }]), /MCP/)
  const direct = join(f.root, 'linked')
  await symlink(f.dir, direct)
  for (const path of [
    '/',
    '/usr/lib',
    '/proc/self',
    'relative',
    process.cwd(),
    direct,
    join(f.root, 'absent'),
  ]) {
    process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = path
    const result = inspectPackages([requirement])
    assert.equal(result.configured, false)
    assert.deepEqual(result.missing, [requirement])
    assert.ok(!JSON.stringify(result).includes(f.root))
  }
  process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = f.dir
  const hook = join(f.dir, 'sitecustomize.py')
  await writeFile(hook, 'raise RuntimeError("startup hook")')
  assert.equal(inspectPackages([requirement]).configured, false)
  await unlink(hook)
  await unlink(f.meta)
  await symlink(join(f.dir, 'toy_dist.py'), f.meta)
  assert.equal(inspectPackages([requirement]).configured, false)
  await assert.rejects(skillPackageMounts(f.root, [skill]), /HG_CUSTOMIZATION_SKILL_PACKAGES/)
  delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
  assert.deepEqual(inspectPackages([requirement]).missing, [requirement])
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
      const f = await setup(t)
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
        assert.ok(!requests.join('').includes(f.dir))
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
      await check(shell ? declared : skill, /isolated-result 21/)
      const standard = [
        'from pathlib import Path',
        'from importlib.util import find_spec',
        'assert find_spec("toy_dist") is None',
        'assert not Path("/opt/skill-packages/toy_dist.py").exists()',
        'print("standard-only")',
      ].join('\n')
      await check({ ...plain, files: { [script]: standard } }, /standard-only/)
      assert.equal(await readFile(join(f.dir, 'toy_dist.py'), 'utf8'), f.source)
    },
  )
}
