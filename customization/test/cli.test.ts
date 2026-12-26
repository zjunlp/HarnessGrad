import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { zipSync } from 'fflate'

const entry = join(import.meta.dirname, '../src/cli.ts')
const operationId = '242ff4fb-e796-43c2-8b56-efc2193ccbc9'
const archive = Buffer.from(zipSync({ 'README.md': Buffer.from('Fixture') }))
const fixture = {
  id: 'first',
  projectId: 'first',
  goal: 'Initial goal',
  title: 'Initial goal',
  trial: 'A',
  expected: 'B',
  exact: true,
  validation: { prompt: 'C', expected: 'D' },
  reference: 'Reference',
  harness: 'pi',
  harnessVersion: '1.10.0',
  stage: 'waiting',
  question: 'Which label?',
  activities: [],
}

async function client(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-cli-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  async function cli(args: string[], input = '') {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: dir,
      env: { HOME: dir, HG_CUSTOMIZATION_DIR: dir, HG_CUSTOMIZATION_API_KEY: 'secret-fixture-key' },
    })
    child.stdin.on('error', () => {}).end(input)
    const [[code], stdout, stderr] = await Promise.all([
      once(child, 'close'),
      text(child.stdout),
      text(child.stderr),
    ])
    assert.doesNotMatch(stdout + stderr, /secret-fixture-key|private-diagnostics/)
    return { code, stdout, stderr }
  }
  return { dir, cli }
}

async function localService(t: TestContext) {
  const { cli, dir } = await client(t)
  const requests: { path: string; method?: string; body?: Record<string, unknown> }[] = []
  const socket = join(dir, 'service.sock')
  const descriptor = join(dir, 'service.json')
  const server = createServer(async (req, res) => {
    const data = await text(req)
    const body = data && JSON.parse(data)
    const path = req.url!
    requests.push({ path, method: req.method, body })
    function reply(value: object, code = 200) {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (path === '/api/customization/status')
      return reply({ available: true, harnesses: [{ id: 'pi', versions: ['1.10.0'] }] })
    if (path.endsWith('/regrade'))
      return reply({
        originalVerdict: { status: 'pass', reason: 'checked' },
        revisions: [{ reason: body.reason }],
      })
    if (path.endsWith('/messages'))
      return reply({ ...fixture, stage: 'queued', conversation: { revision: 1, messages: [] } })
    if (path.endsWith('/review'))
      return reply({ ...fixture, id: 'review', replyMode: 'revision', conversation: { revision: 2, messages: [
        { state: 'applied', revision: 2, text: 'Blue', checkCriteria: true },
      ] } })
    if (path.endsWith('/chosen'))
      return reply({ ...fixture, id: 'chosen', stage: 'ready', question: undefined,
        projectSelection: { id: 'installed', harness: 'pi', harnessVersion: '1.10.0', bare: false } })
    if (path.endsWith('/scored'))
      return reply({
        ...fixture,
        id: 'scored',
        expected: undefined,
        exact: undefined,
        hasScoring: true,
        validation: { prompt: 'C', hasScoring: true },
      })
    if (path === '/api/customization/runs') {
      if (!body) return reply([fixture, { ...fixture, id: 'other', projectId: 'other' }])
      if (body.goal === 'conflict') return reply({ message: '重复操作冲突' }, 409)
      if (body.goal === 'disconnect') return res.destroy()
      return reply({ ...fixture, ...body, id: 'created', stage: 'queued' }, 202)
    }
    if (path.endsWith('/download')) {
      if (path.includes('/missing/')) return reply({ message: 'private-diagnostics' }, 500)
      const sha = createHash('sha256').update(archive).digest('hex')
      const headers: Record<string, string> = {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="../bad"',
      }
      if (!path.includes('/nodigest/')) {
        headers['X-HarnessGrad-SHA256'] = path.includes('/tampered/') ? '0'.repeat(64) : sha
      }
      res.writeHead(200, headers)
      return res.end(path.includes('/bad/') ? 'not zip' : archive)
    }
    if (path.endsWith('/events')) {
      const id = path.split('/').at(-2)
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      for (const stage of ['planning', 'ready']) {
        const event = { ...fixture, id, stage, activities: [{ role: 'service', text: '开始设计' }] }
        res.write(': keep-alive\n\ndata: ' + JSON.stringify(event) + '\n\n')
      }
      return res.end()
    }
    return reply(fixture)
  })
  server.listen(socket)
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  await writeFile(descriptor, JSON.stringify({ pid: process.pid, socket }), { mode: 0o600 })
  return { cli, dir, requests, descriptor, socket }
}

test('explicit bare activation is sent only on select', async t => {
  const { cli, requests } = await localService(t)
  assert.equal((await cli(['select', 'first', '--bare'])).code, 0)
  assert.deepEqual(requests.at(-1), {
    path: '/api/customization/runs/first/activate',
    method: 'POST',
    body: { bare: true, expectedSelection: null },
  })
  const count = requests.length
  for (const args of [['continue', 'first'], ['resume', 'first'], ['start', '--goal', 'example']])
    assert.notEqual((await cli([...args, '--bare'])).code, 0)
  assert.equal(requests.length, count)
})

test('explicit actor protocol is forwarded for the selected harness and incompatible wires are rejected locally', async (t) => {
  const { cli, requests } = await localService(t)
  const start = ['start', '--goal', 'test', '--actor-wire-api', 'openai-responses', '--harness']
  assert.notEqual((await cli([...start, 'pi'])).code, 0)
  assert.equal(requests.length, 0)
  const result = await cli([...start, 'deepseek-harness'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(requests[0].body?.actorWireApi, 'openai-responses')
  assert.equal(requests[0].body?.harness, 'deepseek-harness')
  assert.match(result.stdout, /openai-responses/)
})

test('start accepts a complete JSON request and emits a reusable operation ID before dispatch', async (t) => {
  const { cli, dir, requests } = await localService(t)
  const body = {
    goal: 'test',
    harness: 'pi',
    harnessVersion: '1.10.0',
    policy: 'specified',
    operationId,
    fileTask: { inputs: { 'source.txt': 'input' }, outputs: { 'result.txt': 'expected' } },
    trial: 'file task',
    validation: fixture.validation,
  }
  const path = join(dir, 'request.json')
  await writeFile(path, JSON.stringify(body))
  const run = await cli(['start', '--input', path, '--daily-request', 'short request', '--json'])
  assert.equal(run.code, 0)
  assert.equal(JSON.parse(run.stdout).id, 'created')
  assert.equal(run.stderr.trim(), 'operationId=' + operationId)
  await cli(['start', '--input', '-', '--operation-id', operationId], JSON.stringify(body))
  assert.deepEqual(
    requests.map((r) => r.body),
    [{ ...body, dailyRequest: 'short request' }, body],
  )
  const failure = await cli(['start', '--goal', 'disconnect'])
  assert.equal(failure.code, 1)
  assert.match(failure.stderr, /operationId=[0-9a-f-]{36}/)
  assert.ok(failure.stderr.includes(String(requests[2].body!.operationId)))
  const conflict = await cli(['start', '--goal', 'conflict', '--operation-id', operationId])
  assert.equal(conflict.code, 1)
  assert.match(conflict.stderr, /HTTP 409/)
  assert.equal(requests.length, 4)
})

test('continue pins the selected comparison unless explicitly overridden and names the actual starting version', async t => {
  const { cli, requests } = await localService(t)
  for (const [args, expected] of [
    [[], 'installed'], [['--baseline', 'prior'], 'prior'], [['--baseline', 'bare'], null],
    [['--version', '1.9.0'], undefined],
  ] as const) {
    const result = await cli(['continue', 'chosen', ...args])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(requests.at(-1)?.body?.baselineId, expected)
    assert.ok(result.stdout.includes('受测起始版 ' + (expected ?? '无组件底座')))
  }
  assert.match((await cli(['show', 'chosen'])).stdout, /项目当前选用 installed/)
  assert.notEqual((await cli(['start', '--goal', 'goal', '--baseline', 'bare'])).code, 0)
})

test('CLI resumes the current task by message and requires confirmation for explicit criteria edits', async t => {
  const { cli, requests } = await localService(t)
  const result = await cli(['continue', 'first', '--answer', 'Blue', '--operation-id', operationId])
  assert.equal(result.code, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /--confirm-criteria/)
  assert.deepEqual(requests[1], { path: '/api/customization/runs/first/messages',
    method: 'POST', body: { operationId, text: 'Blue' } })
  assert.equal(requests.length, 2)
  assert.notEqual((await cli(['continue', 'review'])).code, 0)
  assert.notEqual((await cli(['continue', 'first', '--answer', 'Blue', '--expected', 'Blue'])).code, 0)
  assert.equal(requests.filter(r => r.method === 'POST').length, 1)
  assert.equal((await cli(['continue', 'review', '--confirm-criteria', '--expected', 'Blue', '--exact'])).code, 0)
  assert.equal(requests.at(-1)?.body?.expected, 'Blue')
  assert.deepEqual(requests.at(-1)?.body?.validation, fixture.validation)
})

test('continue carries forward a clarification but never reuses old criteria on a new trial', async (t) => {
  const { cli, requests } = await localService(t)
  assert.equal((await cli(['continue', 'first', '--answer', 'Blue', '--confirm-criteria'])).code, 0)
  assert.equal(requests[1].body?.parentId, 'first')
  assert.match(String(requests[1].body?.goal), /Initial goal.*Which label.*Blue/s)
  assert.deepEqual(requests[1].body?.validation, fixture.validation)
  assert.equal(requests[1].body?.expected, fixture.expected)
  assert.equal(
    (await cli(['continue', 'first', '--trial', 'New', '--harness', 'codex', '--version', '0.177.3'])).code,
    0,
  )
  const draft = requests[3].body!
  assert.equal(draft.trial, 'New')
  assert.equal(draft.harnessVersion, '0.177.3')
  assert.equal(draft.reference, fixture.reference)
  assert.ok(!('validation' in draft || 'expected' in draft || 'exact' in draft))
})

test('CLI can submit an attachment-only trial or a named deliverable without a reference file', async (t) => {
  const { cli, requests } = await localService(t)
  for (const fileTask of [
    { inputs: { 'in.txt': 'example' }, outputs: {}, reply: 'required' },
    { inputs: {}, outputs: {}, deliverables: ['report.csv'], reply: 'forbidden' },
  ]) {
    const result = await cli(
      ['start', '--goal', 'G', '--trial', 'A', '--file-task', '-'],
      JSON.stringify(fileTask),
    )
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(requests.at(-1)?.body?.fileTask, fileTask)
  }
  assert.equal((await cli(['start', '--input', '-', '--file-task', '-'], '{}')).code, 1)
})

test('CLI submits plans, opts into a matching saved plan and requests a separate regrade', async (t) => {
  const { cli, requests } = await localService(t)
  const scoring = { criteria: [{ id: 'one', kind: 'text', expected: 'OK', requirement: 'code' }] }
  const plan = JSON.stringify(scoring)
  assert.equal((await cli(['start', '--goal', 'G', '--trial', 'A', '--scoring', '-'], plan)).code, 0)
  assert.deepEqual(requests.at(-1)?.body?.scoring, scoring)
  assert.equal((await cli(['continue', 'scored', '--answer', 'Blue', '--confirm-criteria'])).code, 0)
  assert.equal(requests.at(-1)?.body?.reuseScoring, true)
  assert.deepEqual(requests.at(-1)?.body?.validation, { prompt: 'C', reuseScoring: true })
  assert.equal((await cli(['continue', 'scored', '--trial', 'new'])).code, 0)
  assert.equal(requests.at(-1)?.body?.reuseScoring, undefined)
  const input = { comparison: 1, reason: 'changed rule', scoring }
  const result = await cli(['regrade', 'first', '--input', '-', '--json'], JSON.stringify(input))
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).revisions[0].reason, input.reason)
  const id = result.stderr.match(/operationId=([a-f0-9-]+)/)?.[1]
  assert.ok(id)
  assert.deepEqual(requests.at(-1), {
    path: '/api/customization/runs/first/regrade',
    method: 'POST',
    body: { ...input, operationId: id },
  })
  assert.equal((await cli(['regrade', 'first', '--operation-id', id])).code, 0)
  assert.equal(requests.at(-1)?.path, '/api/customization/runs/first/regrade/' + id)
  assert.equal(requests.at(-1)?.method, 'GET')
  assert.equal((await cli(['message', 'first', 'Need more detail', '--operation-id', id])).code, 0)
  assert.deepEqual(requests.at(-1), {
    path: '/api/customization/runs/first/messages',
    method: 'POST',
    body: { operationId: id, text: 'Need more detail' },
  })
  assert.equal((await cli(['regrade', 'first', '--goal', 'x'])).code, 1)
  assert.equal((await cli(['start', '--input', '-', '--scoring', '-'], plan)).code, 1)
})

test('status, listing, snapshots, controls and event following share the service socket', async (t) => {
  const { cli, requests } = await localService(t)
  assert.equal(JSON.parse((await cli(['doctor', '--json'])).stdout).running, true)
  assert.match((await cli(['status'])).stdout, /pi.*1\.10\.0/)
  assert.deepEqual(JSON.parse((await cli(['list', '--project', 'first', '--json'])).stdout), [fixture])
  assert.match((await cli(['show', 'first'])).stdout, /Which label/)
  for (const command of ['pause', 'resume', 'stop', 'select']) {
    assert.equal((await cli([command, 'first'])).code, 0)
  }
  assert.deepEqual(
    requests.filter((r) => r.method === 'POST').map((r) => r.path),
    ['pause', 'resume', 'cancel', 'activate'].map((action) => '/api/customization/runs/first/' + action),
  )
  const watch = await cli(['events', 'first'])
  assert.equal(watch.code, 0)
  assert.equal(watch.stdout.match(/开始设计/g)?.length, 1)
  const started = await cli(['start', '--goal', 'inspect', '--follow', '--json'])
  assert.equal(started.code, 0)
  assert.deepEqual(
    started.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).stage),
    ['planning', 'ready'],
  )
  assert.equal(requests.at(-1)?.path, '/api/customization/runs/created/events')
})

test('ZIP publication verifies X-HarnessGrad-SHA256 and never overwrites files or publishes non-archive responses', async (t) => {
  const { cli, dir } = await localService(t)
  const dest = join(dir, 'artifact.zip')
  const ok = await cli(['download', 'first', dest])
  assert.equal(ok.code, 0, ok.stderr)
  assert.deepEqual(await readFile(dest), archive)
  assert.equal((await stat(dest)).mode & 0o077, 0)
  await writeFile(dest, 'previous')
  for (const [id, file] of [
    ['first', dest],
    ['bad', 'corrupt'],
    ['tampered', 'tampered.zip'],
    ['nodigest', 'nodigest.zip'],
    ['missing', 'missing'],
  ])
    assert.equal((await cli(['download', id, file])).code, 1)
  assert.equal(await readFile(dest, 'utf8'), 'previous')
  assert.deepEqual((await readdir(dir)).sort(), ['artifact.zip', 'service.json', 'service.sock'])
})

test('reject insecure discovery, invalid parameters and stale processes without sending data', async (t) => {
  const { cli, descriptor, socket, requests } = await localService(t)
  assert.equal((await cli(['show', '../status'])).code, 1)
  assert.equal((await cli(['start', '--goal', 'a', '--operation-id', 'wrong'])).code, 1)
  assert.equal((await cli(['start', '--input', '-'], '{"private-diagnostics')).code, 1)
  await chmod(descriptor, 0o644)
  assert.equal((await cli(['status'])).code, 1)
  await chmod(descriptor, 0o600)
  await writeFile(descriptor, JSON.stringify({ socket, pid: 2 ** 31 }))
  assert.equal((await cli(['status'])).code, 1)
  await rm(descriptor)
  await symlink(socket, descriptor)
  assert.equal((await cli(['status'])).code, 1)
  assert.equal(requests.length, 0)
})

test('doctor can check an unconfigured local host before the service starts', async (t) => {
  const { cli, dir } = await client(t)
  const check = await cli(['doctor', '--json'])
  assert.equal(check.code, 1)
  const report = JSON.parse(check.stdout)
  assert.equal(report.running, false)
  assert.equal(report.available, false)
  assert.equal(typeof report.browser.available, 'boolean')
  assert.equal('executable' in report.browser, false)
  assert.deepEqual(await readdir(dir), [])
})

test('the CLI checks outbound grants before sending requests and distinguishes background messages', async (t) => {
  const { cli, requests } = await localService(t)
  assert.notEqual((await cli(['start', '--goal', 'Bad', '--goal-allow-outbound-search', 'maybe'])).code, 0)
  assert.equal(requests.length, 0)

  const startOn = await cli(['start', '--goal', 'Search plugin docs', '--goal-allow-outbound-search', 'on'])
  assert.equal(startOn.code, 0, startOn.stderr)
  assert.equal(requests.at(-1)?.body?.goalAllowOutboundSearch, true)
  const startOff = await cli(['start', '--goal', 'Local only', '--goal-allow-outbound-search', 'off'])
  assert.equal(startOff.code, 0, startOff.stderr)
  assert.equal(requests.at(-1)?.body?.goalAllowOutboundSearch, false)
  const contOn = await cli(['continue', 'first', '--goal-allow-outbound-search', 'on'])
  assert.equal(contOn.code, 0, contOn.stderr)
  assert.equal(requests.at(-1)?.body?.goalAllowOutboundSearch, true)

  // message --allow-outbound-search --background forwards allowOutboundSearch + resolvesClarification: false.
  const msg = await cli(['message', 'first', 'Check upstream issue', '--allow-outbound-search', '--background', '--operation-id', operationId])
  assert.equal(msg.code, 0, msg.stderr)
  assert.deepEqual(requests.at(-1), {
    path: '/api/customization/runs/first/messages',
    method: 'POST',
    body: {
      operationId,
      text: 'Check upstream issue',
      allowOutboundSearch: true,
      resolvesClarification: false,
    },
  })
})

test('CLI client verifies X-HarnessGrad-SHA256 on report downloads, retains viewSource, enforces authGeneration floor and re-fetches on source discontinuity', async (t) => {
  const { cli, dir } = await client(t)
  const socket = join(dir, 'service.sock')
  const descriptor = join(dir, 'service.json')
  const reportBody = JSON.stringify({ archiveSha256: 'a'.repeat(64), status: 'ready', decision: 'adopt' })
  const reportSha = createHash('sha256').update(reportBody, 'utf8').digest('hex')
  let authGetCalls = 0
  let sourceGetCalls = 0
  const server = createServer(async (req, res) => {
    const path = req.url!
    if (path === '/api/customization/runs/snap-run') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({
        ...fixture,
        id: 'snap-run',
        stage: 'ready',
        goalAllowOutboundSearch: true,
        restoreContinuity: {
          mode: 'snapshot',
          backupId: 'bk-1',
          backupCreatedAt: 10,
          restoredAt: 20,
          unverifiedIndependence: true,
          archived: true,
        },
        outboundPolicy: { remoteModel: true, toolNetwork: false, hostedSearch: false },
      }))
    }
    if (path.startsWith('/api/customization/runs/report-ok/download?format=report')) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-HarnessGrad-SHA256': reportSha,
        'X-HarnessGrad-Auth-Generation': '5',
      })
      return res.end(reportBody)
    }
    if (path.startsWith('/api/customization/runs/report-bad/download?format=report')) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-HarnessGrad-SHA256': 'f'.repeat(64),
      })
      return res.end(reportBody)
    }
    if (path === '/api/customization/runs/auth-run/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      // Initial snapshot on src-a gen 1 seq 5.
      res.write('data: ' + JSON.stringify({
        ...fixture, id: 'auth-run', stage: 'planning',
        viewMeta: { source: 'src-a', sequence: 5, authGeneration: 1 },
        activities: [{ role: 'service', text: 'initial-gen1' }],
      }) + '\n\n')
      // auth_changed bumps floor to gen 2 seq 10.
      res.write('data: ' + JSON.stringify({
        kind: 'auth_changed', id: 'auth-run',
        viewMeta: { source: 'src-a', sequence: 10, authGeneration: 2 },
      }) + '\n\n')
      // Delayed stale frame from gen 1 must be discarded!
      res.write('data: ' + JSON.stringify({
        ...fixture, id: 'auth-run', stage: 'ready',
        viewMeta: { source: 'src-a', sequence: 9, authGeneration: 1 },
        activities: [{ role: 'service', text: 'stale-gen1-should-drop' }],
      }) + '\n\n')
      // Authoritative gen 2 frame passes the floor.
      res.write('data: ' + JSON.stringify({
        ...fixture, id: 'auth-run', stage: 'ready',
        viewMeta: { source: 'src-a', sequence: 11, authGeneration: 2 },
        activities: [{ role: 'service', text: 'fresh-gen2' }],
      }) + '\n\n')
      return res.end()
    }
    if (path === '/api/customization/runs/auth-run') {
      authGetCalls++
      // Return a stale gen 1 HTTP refresh on auth_changed so cli-client must discard it!
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({
        ...fixture, id: 'auth-run', stage: 'planning',
        viewMeta: { source: 'src-a', sequence: 6, authGeneration: 1 },
        activities: [{ role: 'service', text: 'stale-http-gen1' }],
      }))
    }
    if (path === '/api/customization/runs/src-run/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      // Frame jumps from service.json viewSource ('src-a') to 'src-b' -> must re-fetch /runs/src-run!
      res.write('data: ' + JSON.stringify({
        ...fixture, id: 'src-run', stage: 'ready',
        viewMeta: { source: 'src-b', sequence: 1, authGeneration: 1 },
        activities: [{ role: 'service', text: 'sse-src-b' }],
      }) + '\n\n')
      return res.end()
    }
    if (path === '/api/customization/runs/src-run') {
      sourceGetCalls++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({
        ...fixture, id: 'src-run', stage: 'ready',
        viewMeta: { source: 'src-b', sequence: 2, authGeneration: 1 },
        activities: [{ role: 'service', text: 'authoritative-src-b' }],
      }))
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: 'not found' }))
  })
  server.listen(socket)
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  await writeFile(descriptor, JSON.stringify({ pid: process.pid, socket, viewSource: 'src-a' }), { mode: 0o600 })

  // Snapshot display shows 归档只读（snapshot） and goalAllowOutboundSearch without 对外发布.
  const shown = await cli(['show', 'snap-run'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.match(shown.stdout, /归档只读（snapshot）/)
  assert.match(shown.stdout, /目标联网研究\s+允许/)
  assert.doesNotMatch(shown.stdout, /对外发布|待核对/)

  // Report download verifies X-HarnessGrad-SHA256 & parses X-HarnessGrad-Auth-Generation.
  const okDest = join(dir, 'report-ok.json')
  const okDown = await cli(['download', 'report-ok', okDest, '--format', 'report', '--json'])
  assert.equal(okDown.code, 0, okDown.stderr)
  const receipt = JSON.parse(okDown.stdout)
  assert.equal(receipt.sha256, reportSha)
  assert.equal(receipt.authGeneration, 5)
  assert.equal(await readFile(okDest, 'utf8'), reportBody)
  const badDest = join(dir, 'report-bad.json')
  assert.equal((await cli(['download', 'report-bad', badDest, '--format', 'report'])).code, 1)

  // Auth-generation monotonic floor discards stale gen-1 SSE & HTTP frames.
  const authEvents = await cli(['events', 'auth-run', '--json'])
  assert.equal(authEvents.code, 0, authEvents.stderr)
  assert.ok(authGetCalls >= 1)
  const authFrames = authEvents.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.ok(authFrames.some(f => f.activities?.some((a: { text: string }) => a.text === 'fresh-gen2')))
  assert.ok(!authFrames.some(f => f.activities?.some((a: { text: string }) => a.text === 'stale-gen1-should-drop' || a.text === 'stale-http-gen1')))

  // Source discontinuity against service.json viewSource triggers authoritative /runs/:id re-fetch.
  const srcEvents = await cli(['events', 'src-run', '--json'])
  assert.equal(srcEvents.code, 0, srcEvents.stderr)
  assert.equal(sourceGetCalls, 1)
  const srcFrames = srcEvents.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.ok(srcFrames.some(f => f.activities?.some((a: { text: string }) => a.text === 'authoritative-src-b')))
})
