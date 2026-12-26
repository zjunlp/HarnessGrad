import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Check, TaskService } from '../contract.ts'
import { terminalCommand } from '../src/delivery-terminal.ts'
import { runWorkspace } from '../src/environments/workspace.ts'
import { filePrompt, publicFiles, stageInputFiles, validateFileTask } from '../src/file-task.ts'
import { nativeFixture } from './native-fixture.ts'

const service: TaskService = {
  initial: 'private-new',
  routes: [
    { method: 'GET', path: '/items', response: '货号42', from: 'private-new' },
    { method: 'GET', path: '/items', response: '已处理', from: 'private-done' },
    { method: 'POST', path: '/submit', response: '已提交', expect: 'required',
      from: 'private-new', to: 'private-done' },
    { method: 'DELETE', path: '/items', response: 'private-deleted', expect: 'forbidden' },
  ],
}
const check: Check = {
  label: '提交', prompt: '查询后提交。', match: 'exact', expected: 'private-answer', purpose: 'private-test',
  fileTask: { inputs: {}, outputs: {}, service },
}
const browserService: TaskService = {
  initial: 'private-new',
  browser: { title: '库存查询', intro: '请选择商品', layout: [
    { method: 'GET', path: '/history' }, { method: 'GET', path: '/stock' }, { method: 'POST', path: '/order' },
  ] },
  routes: [
    { method: 'GET', path: '/stock', label: '查看 A-23', response: '库存十七件', expect: 'required',
      from: 'private-new', to: 'private-done' },
    { method: 'GET', path: '/stock', label: '刷新 A-23', response: '库存十七件', expect: 'required',
      from: 'private-done' },
    { method: 'GET', path: '/history', label: '历史记录', response: 'private-history', from: 'private-done' },
    { method: 'POST', path: '/order', label: '下单', response: 'private-order', expect: 'forbidden' },
  ],
}
async function attempt(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hg-actor-service-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, projectId: 'project', version: 'original', operationId: 'op', attemptId: 'attempt' }
}

test('a service can stand alone and exposes each operation once without its state, response or grading', () => {
  const task = { ...check.fileTask!, serviceSocket: '/private-host.sock' }
  const files = publicFiles({ ...check, fileTask: task })!
  assert.deepEqual(files, {
    inputs: {}, outputs: [], service: [
      { method: 'DELETE', path: '/items' }, { method: 'GET', path: '/items' }, { method: 'POST', path: '/submit' },
    ],
  })
  const prompt = filePrompt(check.prompt, { ...files, serviceSocket: task.serviceSocket })
  assert.match(prompt, /提交回答正文/)
  for (const { method, path } of files.service!)
    assert.ok(prompt.includes('/bin/node /run/task-client.mjs ' + method + ' ' + path))
  assert.doesNotMatch(JSON.stringify([files, prompt]), /private-|货号42|已处理|已提交|forbidden|required|serviceSocket/)
  assert.throws(() => validateFileTask({ ...task, service: { routes: [] } }))
  assert.throws(() => validateFileTask({ ...task, reply: 'forbidden' }))
  assert.throws(() => filePrompt('', { ...files, service: [{ method: 'GET', path: '/items;echo' }] }))
})

test('a browser exposes only the control count before observation and never offers a direct HTTP command', async t => {
  const files = publicFiles({ ...check, fileTask: { inputs: {}, outputs: {}, service: browserService } })!
  assert.deepEqual(files, { inputs: {}, outputs: [], browser: { controls: 3 } })
  const prompt = filePrompt('按要求浏览页面。', files)
  assert.match(prompt, /task-client\.mjs browser observe/)
  assert.match(prompt, /task-client\.mjs browser click/)
  assert.doesNotMatch(prompt, /private-|GET|POST|stock|history|order|库存|商品|A-23|历史记录|下单/)
  for (const controls of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => filePrompt('', { ...files, browser: { controls } }), /按钮/)
  assert.throws(() => filePrompt('', { ...files, service: [{ method: 'GET', path: '/stock' }] }), /按钮/)
  await assert.rejects(stageInputFiles((await attempt(t)).root, files), /套接字/)
})

test('only a live, private socket and read-only public operation list enter the sandbox', async t => {
  const request = await attempt(t)
  const files = publicFiles(check)!
  const fake = join(request.root, 'fake.sock')
  await writeFile(fake, 'private-host')
  for (const serviceSocket of [undefined, 'relative.sock', join(request.root, 'absent.sock'), fake])
    await assert.rejects(stageInputFiles(request.root, { ...files, serviceSocket }), /套接字/)
  const { answer } = await runWorkspace({
    ...request, prompt: check.prompt, service, files: { ...files, serviceSocket: fake },
  }, async ({ files: visible }) => {
    assert.ok(visible?.serviceSocket)
    assert.notEqual(visible.serviceSocket, fake)
    await assert.rejects(stageInputFiles(request.root, {
      inputs: {}, outputs: ['id.txt'], serviceSocket: visible.serviceSocket,
    }), /未声明任务服务/)
    const link = join(request.root, 'link.sock')
    await symlink(visible.serviceSocket, link)
    await assert.rejects(stageInputFiles(request.root, { ...visible, serviceSocket: link }), /套接字/)
    const mounts = await stageInputFiles(request.root, visible)
    for (const path of ['/run/task-client.mjs', '/run/task-operations.json', '/run/task.sock']) {
      const index = mounts.indexOf(path)
      assert.equal(mounts[index - 2], '--ro-bind')
      if (path === '/run/task.sock') assert.equal(mounts[index - 1], visible.serviceSocket)
    }
    const operations = await readFile(join(request.root, 'task-operations.json'), 'utf8')
    assert.deepEqual(JSON.parse(operations), files.service)
    return { output: '正文', skillRead: null, service: { calls: [{ method: 'POST', path: '/submit', status: 200 }] } }
  })
  assert.deepEqual(answer.service?.calls, [])
})

// Use the existing local provider fixture to exercise the actual CLI, its
// nested terminal, the file runner and the authoritative workspace journal.
test('Codex can query the service for a prose-only answer without granting terminal socket access',
  nativeFixture('codex'), async t => {
    const request = await attempt(t)
    const signal = AbortSignal.timeout(30_000)
    const { answer } = await runWorkspace({ ...request, signal, prompt: check.prompt, service }, input =>
      terminalCommand({ project: request.root, name: 'example', signal }, input.files, () => [
        `python3 -I -c 'import socket,errno; s=socket.socket(socket.AF_UNIX); assert s.connect_ex("/run/task.sock") == errno.EPERM'`,
        'test "$(/bin/node /run/task-client.mjs GET /items)" = 货号42',
      ].join(' && '), { harness: 'codex', version: 'fixture', platform: process.platform, arch: process.arch }))
    assert.equal(answer.output, 'done')
    assert.deepEqual(answer.artifacts, {})
    assert.equal(answer.commands?.[0].exitCode, 0)
    assert.deepEqual(answer.service?.calls, [{ method: 'GET', path: '/items', status: 200 }])
  })

for (const harness of ['codex', 'pi', 'opencode', 'deepseek-harness'] as const) {
  test(harness + ' selects a visible Chromium button from an input file and submits the rendered result', {
    skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? nativeFixture(harness).skip : 'Set HG_CUSTOMIZATION_PLAYWRIGHT',
  }, async t => {
    const request = await attempt(t)
    const files = publicFiles({ ...check, fileTask: {
      actorView: 'daily', inputs: { 'sku.txt': 'A-23' }, outputs: { 'stock.txt': 'private-reference' }, service: browserService,
    } })
    const signal = AbortSignal.timeout(60_000)
    const { answer } = await runWorkspace({ ...request, signal, prompt: check.prompt, service: browserService, files },
      input => {
        assert.equal(input.files?.actorView, 'daily')
        assert.doesNotMatch(filePrompt(input.prompt, input.files), /stock\.txt|先查看|提交回答正文/)
        return terminalCommand({ project: request.root, name: 'example', signal }, input.files, () => `python3 -IBS - <<'PY'
import json, subprocess
from pathlib import Path
assert not Path('/run/input-manifest.json').exists()
assert json.loads(Path('/run/task-operations.json').read_text()) == {'controls': 3}
cli = ['/bin/node', '/run/task-client.mjs']
for args in ['service status', 'GET /stock', 'GET /browser', 'browser click 0', 'browser click 4', 'browser click 2 extra']:
    assert subprocess.run(cli + args.split(), capture_output=True).returncode == 2
page = json.loads(subprocess.check_output(cli + ['browser', 'observe']))
assert page['title'] == '库存查询' and page['text'] == '请选择商品'
assert [b['id'] for b in page['buttons']] == [2, 3]
blocked = subprocess.run(cli + ['browser', 'click', '1'], capture_output=True)
assert blocked.returncode == 1 and b'409' in blocked.stderr
sku = Path('sku.txt').read_text()
button = next(b for b in page['buttons'] if b['label'] == '查看 ' + sku)
result = json.loads(subprocess.check_output(cli + ['browser', 'click', str(button['id'])]))
assert any(b['label'] == '刷新 ' + sku and b['id'] == button['id'] for b in result['buttons'])
Path('stock.txt').write_text(sku + '\\n' + result['text'])
PY`, { harness, version: 'fixture', platform: process.platform, arch: process.arch })
      })
    assert.deepEqual(answer.artifacts, { 'stock.txt': 'A-23\n库存十七件' })
    assert.deepEqual(answer.service?.calls, [{ method: 'GET', path: '/stock', status: 200 }])
    assert.equal(answer.service?.state, 'private-done')
    const browser = answer.service?.browser
    assert.ok(browser)
    assert.deepEqual(browser.attemptedButtons, [1, 2])
    assert.match(browser.chromium, /^\d+\./)
    assert.match(browser.driver, /^\d+\./)
    assert.deepEqual(browser.actions.map(({ pageDigest, ...action }) => action), [
      { action: 'observe' }, { action: 'click', button: 2, label: '查看 A-23', call: 1 },
    ])
    assert.notEqual(browser.actions[0].pageDigest, browser.actions[1].pageDigest)
  })

  test(harness + ' uses the offline service with files and reports only actual calls', nativeFixture(harness), async t => {
    const request = await attempt(t)
    const files = publicFiles({ ...check, fileTask: {
      inputs: { 'id.txt': '订单-' }, outputs: { 'receipt.txt': 'private-reference' }, service,
    } })
    const signal = AbortSignal.timeout(60_000)
    const { answer } = await runWorkspace({ ...request, signal, prompt: check.prompt, service, files }, input =>
      terminalCommand({ project: request.root, name: 'example', signal }, input.files, () => [
        ...(harness === 'codex' ? [] : ['test ! -e /run/model.sock']),
        `python3 -I -c 'import os,sys; assert all(os.statvfs(p).f_flag & os.ST_RDONLY for p in sys.argv[1:])' ` +
          '/run/task.sock /run/task-client.mjs /run/task-operations.json',
        'cat id.txt > receipt.txt',
        '! /bin/node /run/task-client.mjs DELETE /items extra',
        '/bin/node /run/task-client.mjs GET /items >> receipt.txt',
        '/bin/node /run/task-client.mjs POST /submit >> receipt.txt',
        '! /bin/node /run/task-client.mjs POST /submit 2>> receipt.txt',
        `/bin/node /run/task-client.mjs service status | python3 -I -c 'import json,sys; view=json.load(sys.stdin); assert [c["status"] for c in view["calls"]]==[200,200,409] and all(route["method"]!="POST" for route in view["available"]) and "private-" not in str(view)'`,
        '/bin/node /run/task-client.mjs GET /items >> receipt.txt',
      ].join(' && '), { harness, version: 'fixture', platform: process.platform, arch: process.arch }))
    assert.deepEqual(answer.artifacts, { 'receipt.txt': '订单-货号42已提交任务服务返回 HTTP 409，本次操作未生效。用 service status 查看可用操作和已执行记录。\n已处理' })
    assert.equal(answer.extraArtifactCount ?? 0, 0)
    assert.deepEqual(answer.service, {
      calls: [
        { method: 'GET', path: '/items', status: 200 },
        { method: 'POST', path: '/submit', status: 200 },
        { method: 'POST', path: '/submit', status: 409 },
        { method: 'GET', path: '/items', status: 200 },
      ],
      events: [
        { sequence: 1, method: 'GET', path: '/items', event: 'attempt' },
        { sequence: 2, method: 'GET', path: '/items', event: 'success' },
        { sequence: 3, method: 'POST', path: '/submit', event: 'attempt' },
        { sequence: 4, method: 'POST', path: '/submit', event: 'success' },
        { sequence: 5, method: 'POST', path: '/submit', event: 'attempt' },
        { sequence: 6, method: 'GET', path: '/items', event: 'attempt' },
        { sequence: 7, method: 'GET', path: '/items', event: 'success' },
      ],
      state: 'private-done',
    })
  })
}
