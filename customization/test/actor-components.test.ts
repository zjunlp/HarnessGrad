import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Check } from '../contract.ts'
import { terminalCommand } from '../src/delivery-terminal.ts'
import { filePrompt, publicFiles, stageInputFiles, validateFileTask, type ActorFiles } from '../src/file-task.ts'
import { nativeFixture } from './native-fixture.ts'

const check: Check = {
  label: '修正清单', prompt: '按任务要求处理仓库。', expected: '', purpose: '检查变更', match: 'exact',
  fileTask: { environment: 'private-stock_1', inputs: {}, outputs: {} },
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hg-component-cli-'))
  const repo = join(root, 'private-repository')
  const tools = join(root, 'private-tools')
  const calls: unknown[] = []
  const components = createServer(async (req, res) => {
    const body = await json(req)
    calls.push([req.method, req.url, req.headers['content-type'], body])
    if (req.url === '/stock/reject') return res.writeHead(422).end('{"error":"货号无效"}')
    if (req.url === '/stock/lookup' && (body as { fail?: boolean })?.fail)
      return res.writeHead(503).end('private-diagnostics')
    res.end(JSON.stringify(body))
  })
  const service = createServer((req, res) => {
    calls.push([req.method, req.url])
    res.end('旧服务')
  })
  t.after(async () => {
    components.close()
    service.close()
    await rm(root, { force: true, recursive: true })
  })
  await mkdir(repo)
  await mkdir(tools)
  await writeFile(join(repo, 'input.txt'), '货号42')
  await writeFile(join(tools, 'policy'), '只读')
  const componentSocket = join(root, 'private-tools.sock')
  const serviceSocket = join(root, 'private-service.sock')
  components.listen(componentSocket)
  service.listen(serviceSocket)
  await Promise.all([once(components, 'listening'), once(service, 'listening')])
  const files: ActorFiles = {
    inputs: {}, outputs: [],
    components: [
      { id: 'stock', instructions: '查询货号', tools: { lookup: '查询库存', reject: '检查错误' } },
      { id: 'project', instructions: '在 /repo 修改清单。' },
    ],
    componentSocket, mounts: [
      { source: repo, target: '/repo', writable: true },
      { source: tools, target: '/tools/docs' },
      { source: join(tools, 'policy'), target: '/tools/policy.txt' },
    ],
  }
  return { files, repo, tools, calls, root, serviceSocket }
}

test('only the live actor receives component hints and guest paths', async t => {
  const { files, root } = await fixture(t)
  const projected = publicFiles(check)!
  assert.deepEqual(projected, { inputs: {}, outputs: [] })
  assert.doesNotMatch(filePrompt(check.prompt, projected), /private-|stock|\/repo/)
  for (const environment of ['', '/repo', 'unexpected.id', '9invalid', 'a b', 'A'])
    assert.throws(() => validateFileTask({ ...check.fileTask!, environment }), /任务环境/)
  const prompt = filePrompt(check.prompt, files)
  assert.match(prompt, /\/bin\/node \/run\/task-client\.mjs env stock lookup/)
  assert.match(prompt, /查询库存/)
  assert.match(prompt, /\/tools\/policy.txt/)
  assert.doesNotMatch(prompt, /private-|\.sock|hg-component-cli-/)
  await assert.rejects(stageInputFiles(root, { ...files, componentSocket: undefined }), /套接字/)
  const mounts = await stageInputFiles(root, files)
  assert.ok(mounts.includes('/run/component.sock'))
  assert.ok(!mounts.includes('/run/task.sock'))
  assert.deepEqual(JSON.parse(await readFile(join(root, 'task-tools.json'), 'utf8')), ['/stock/lookup', '/stock/reject'])
})

test('component mounts reject path escapes, overlaps, indirect sources and writable tool paths', async t => {
  const { files, root, repo, tools } = await fixture(t)
  const link = join(root, 'link')
  await symlink(repo, link)
  for (const target of ['/work/file', '/run/model.sock', '/repo/x', '/tools', '/tools/../tmp', '/tools//file'])
    await assert.rejects(stageInputFiles(root, { ...files, mounts: [{ source: repo, target }] }))
  for (const mounts of [
    [{ source: repo, target: '/tools/a', writable: true }],
    [{ source: repo, target: '/repo' }, { source: tools, target: '/repo' }],
    [{ source: repo, target: '/tools/x' }, { source: tools, target: '/tools/x/y' }],
  ]) await assert.rejects(stageInputFiles(root, { ...files, mounts }))
  for (const source of [link, 'relative', join(tools, 'policy')])
    await assert.rejects(stageInputFiles(root, { ...files, mounts: [{ source, target: '/repo' }] }), /挂载来源/)
})

test('the Codex relay rejects symlinks, hard links, pipes and oversized arguments before dispatch',
  nativeFixture('codex'), async t => {
    const { files, calls, root, repo } = await fixture(t)
    const signal = AbortSignal.timeout(30_000)
    const answer = await terminalCommand({ project: root, name: 'example', signal }, {
      ...files, mounts: [{ source: repo, target: '/repo' }],
    }, () => `python3 -IBS - <<'PY'
from pathlib import Path
import json, os, subprocess, time, uuid
assert not Path('/run/task.sock').exists()
assert os.statvfs('/repo').f_flag & os.ST_RDONLY
source = Path('/tmp/fixture.json')
source.write_text('{}')
for kind in ['symlink', 'hardlink', 'fifo', 'sparse']:
    marker = Path('/tmp/hg-task-' + str(uuid.uuid4()) + '-c0')
    arg = marker.with_suffix('.input')
    if kind == 'symlink': arg.symlink_to(source)
    if kind == 'hardlink': os.link(source, arg)
    if kind == 'fifo': os.mkfifo(arg)
    if kind == 'sparse':
        with arg.open('wb') as f: f.truncate(1 << 30)
    marker.mkdir()
    reply = marker.with_suffix('.reply')
    while not reply.exists(): time.sleep(0.01)
    assert json.loads(reply.read_text())['status'] == 400
assert json.loads(subprocess.check_output(['/bin/node', '/run/task-client.mjs', 'env', 'stock', 'lookup'])) == {}
PY`, { harness: 'codex', version: 'fixture', platform: process.platform, arch: process.arch })
    assert.equal(answer.commands?.[0].exitCode, 0)
    assert.deepEqual(calls, [['POST', '/stock/lookup', 'application/json', {}]])
  })

const script = `python3 -IBS - <<'PY'
from pathlib import Path
import json, os, subprocess
cli = ['/bin/node', '/run/task-client.mjs']
def invoke(*args, status=0):
    result = subprocess.run(cli + list(args), capture_output=True)
    assert result.returncode == status, result.stderr
    return result.stdout.decode()
for path in ['/tools/docs/policy', '/tools/policy.txt']:
    assert os.statvfs(path).f_flag & os.ST_RDONLY and Path(path).read_text() == '只读'
item = Path('/repo/input.txt').read_text()
arg = {'name': item, 'payload': '多字节' * 1000}
assert json.loads(invoke('env', 'stock', 'lookup', json.dumps(arg, ensure_ascii=False))) == arg
assert json.loads(invoke('env', 'stock', 'lookup')) == {}
assert invoke('env', 'stock', 'lookup', '{"dataBase64":"cmF3"}', '--bytes') == 'raw'
assert json.loads(invoke('env', 'stock', 'reject', '[]', status=1))['error'] == '货号无效'
invoke('env', 'stock', 'lookup', '{', status=2)
def rejected(*args, status=1):
    result = subprocess.run(cli + ['env', 'stock', *args], capture_output=True)
    assert result.returncode == status and not result.stdout, result
    return result.stderr.decode()
assert 'lookup' in rejected('missing', status=2)
assert '货号无效' in rejected('reject', '--bytes')
assert 'dataBase64' in rejected('lookup', '{"dataBase64":"??"}', '--bytes')
failure = rejected('lookup', '{"fail":true}')
assert '503' in failure and '避免重复提交' in failure and 'private' not in failure
Path('/repo/changed.txt').write_text(item)
Path('result.txt').write_text(item + invoke('GET', '/items'))
PY`

for (const harness of ['codex', 'pi', 'opencode', 'deepseek-harness'] as const) {
  test(harness + ' uses JSON tools alongside the service, modifies /repo and reads /tools', nativeFixture(harness), async t => {
    const { files, calls, repo, root, serviceSocket } = await fixture(t)
    const signal = AbortSignal.timeout(60_000)
    const answer = await terminalCommand({ project: root, name: 'example', signal }, {
      ...files, outputs: ['result.txt'], service: [{ method: 'GET', path: '/items' }], serviceSocket,
    }, () => script, { harness, version: 'fixture', platform: process.platform, arch: process.arch })
    assert.deepEqual(answer.artifacts, { 'result.txt': '货号42旧服务' })
    assert.equal(await readFile(join(repo, 'changed.txt'), 'utf8'), '货号42')
    assert.equal(answer.extraArtifactCount ?? 0, 0)
    assert.deepEqual(calls, [
      ['POST', '/stock/lookup', 'application/json', { name: '货号42', payload: '多字节'.repeat(1000) }],
      ['POST', '/stock/lookup', 'application/json', {}],
      ['POST', '/stock/lookup', 'application/json', { dataBase64: 'cmF3' }],
      ['POST', '/stock/reject', 'application/json', []],
      ['POST', '/stock/reject', 'application/json', {}],
      ['POST', '/stock/lookup', 'application/json', { dataBase64: '??' }],
      ['POST', '/stock/lookup', 'application/json', { fail: true }],
      ['GET', '/items'],
    ])
  })
}
