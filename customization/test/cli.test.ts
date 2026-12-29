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
  reference: 'Reference',
  harness: 'pi',
  harnessVersion: '1.10.0',
  stage: 'waiting',
  question: 'Which label?', questionId: 'question-1',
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
  let review: { uses: string[]; basis: string; at: number } | undefined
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
    if (path.startsWith('/api/customization/library')) return reply({
      entries: [{ key: 'fixture+1', name: 'example', version: 'local', source: 'fixture', scope: 'project', state: 'draft' }],
    })
    if (path.startsWith('/api/customization/component-license?')) {
      const target = 'a'.repeat(64)
      if (req.method === 'POST') {
        if (body.target !== target) return reply({ message: '组件或来源已变化' }, 409)
        review = { uses: body.uses, basis: body.basis, at: 1 }
        return reply({ target, review })
      }
      if (path.includes('name=changed')) return reply({ message: 'new version' }, 404)
      return reply({
        target, sha256: 'b'.repeat(64), origin: { id: 'table', version: 'local', upstreamVersion: 'upstream-v3' },
        declarations: { 'SKILL.md': 'Custom terms' }, notices: { LICENSE: '\x1b[2JFile terms' }, canReview: true,
        review, restrictedUses: ['public'], allowedUses: review?.uses.filter(use => use !== 'project') ?? ['trial'],
      })
    }
    if (path.endsWith('/results')) {
      const passed = { status: 'pass', detail: 'ok' }
      const empty = { passed: 0, failed: 0, unverified: 0, unmeasured: 0, notApplicable: 0 }
      return reply({ ...fixture, id: 'results', stage: 'ready', question: undefined,
        baselineId: 'prior', baselineLimitations: ['Previously missing call'],
        nextAction: { action: 'finish', owner: 'user', reason: 'Review the results.' },
        interpretation: {
          version: 2, at: 20, revision: 1, reason: 'Updated the count.',
          measurements: [{ quote: 'Three invoices.', scope: 'review', unit: 'inputs', side: 'selected', count: 3, repeats: 1 }],
          efficiency: [{ quote: 'At most two seconds.', scope: 'review', unit: 'inputs', role: 'objective',
            comparison: 'selected', statistic: 'mean', metric: 'durationMs', window: 'answer', normalized: { value: '2', unit: 'seconds' } }],
        },
        interpretationHistory: [{ version: 1, at: 10, revision: 1,
          requirements: [{ id: 'R1', source: 'goal', messageId: 'm1', quote: 'Invoices.', comparison: 'Check each invoice.' }],
        }],
        assessment: { fulfillment: 'notAssessed',
          observations: { selected: { first: { ...empty, passed: 1 }, repeats: { ...empty, failed: 1 } } } },
        evidenceReport: { pairedCases: [], items: [{ comparison: 1, scope: 'exploration', status: 'pass',
          readings: [{ side: 'candidate', sourceRunId: 'local', executionId: 'grade-2', status: 'pass' }] }],
          publicAttempts: [{ example: 1, caseId: 'task-a', sourceRunId: 'local', candidate: 2, side: 'candidate', status: 'failed', executionId: 'attempt-1' }] },
        diagnosticObservations: [{ candidate: 2, executionId: 'read-1', status: 'completed',
          firstAttempt: 'read-1', firstScored: 'grade-2', postHoc: [{ request: 'after', status: 'fail' }] }],
        opinions: [
          { id: 'lead', author: 'planner', purpose: 'selection', decision: 'adopt', text: 'Lead original', notices: ['Changed evidence'],
            measurements: [{ side: 'original', executionId: 'before', status: 'fail' }, { side: 'candidate', executionId: 'grade-2', status: 'pass' }] },
          { id: 'review', author: 'reviewer', purpose: 'replacement', action: 'retain', text: 'Keep the baseline' },
        ], deliveryReview: true, acceptance: { field: { report: { findings: [] } } },
        delivery: { status: 'unverified', report: { install: passed, terminal: passed, permissions: passed, remove: passed,
          entries: [{ component: 'test', entry: 'test.py', kind: 'python', required: true,
            tool: { status: 'uncertain' }, permissions: passed }], task: { status: 'not-applicable', detail: 'No test' } } },
      })
    }
    if (path.endsWith('/changing/activate')) return reply({
      message: '请核对选用内容', conflict: true, currentSelection: 'v2', targetId: 'limited',
      selectionReview: {
        targetId: 'limited', previous: 'v2', harness: 'pi', harnessVersion: '1', candidate: 2, bare: false,
        fingerprint: 'd'.repeat(64), archiveSha256: 'b'.repeat(64), limitations: ['New test failed'],
        advice: [{ runId: 'limited', opinions: [] }],
      },
      diagnostics: 'private-diagnostics',
    }, 409)
    if (path.endsWith('/missing-call')) return reply({ ...fixture, stage: 'ready', selectionReview: {
      targetId: 'missing-call', previous: null, harness: 'pi', harnessVersion: '1', candidate: 1, bare: false,
      fingerprint: 'a'.repeat(64), archiveSha256: 'b'.repeat(64), limitations: [], advice: [],
      technical: { target: {}, checks: {}, entries: [
        { component: 'draw', entry: 'main.py', required: true, invocation: 'uncertain', permissions: 'pass', tool: 'uncertain' },
        { component: 'publish', entry: 'send.py', required: false, invocation: 'pass', permissions: 'pass', tool: 'fail' },
      ] },
    } })
    if (path.endsWith('/limited') || path.endsWith('/changing')) return reply({ ...fixture, stage: 'ready', selectionReview: {
      targetId: 'limited', previous: null, harness: 'pi', harnessVersion: '1', candidate: 2, bare: false,
      fingerprint: 'c'.repeat(64), archiveSha256: 'b'.repeat(64), limitations: ['Unmeasured orders'],
      advice: [{ runId: 'limited', opinions: [
        { id: 'lead', author: 'planner', purpose: 'selection', decision: 'keep', text: 'Lead original' },
        { id: 'review', author: 'reviewer', purpose: 'replacement', action: 'replace', text: 'Review original' },
      ] }],
    } })
    if (path.endsWith('/opinions')) return reply({ revision: body, run: fixture })
    if (path.endsWith('/messages'))
      return reply({ ...fixture, stage: 'queued', conversation: { revision: 1, messages: [] } })
    if (path.endsWith('/lookup'))
      return reply({ ...fixture, id: 'lookup', replyMode: 'message',
        packageLookup: { purpose: 'analysis', packages: ['part>=1'], hosts: ['pypi.org', 'files.pythonhosted.org'] } })
    if (path.endsWith('/review'))
      return reply({ ...fixture, id: 'review', replyMode: 'revision', conversation: { revision: 2, messages: [
        { state: 'applied', revision: 2, text: 'Blue', requestedRevisionIn: 'first' },
      ] } })
    if (path.endsWith('/failed-package'))
      return reply({ ...fixture, id: 'failed-package', stage: 'failed', phase: 'packaging', delivery: { status: 'failed' } })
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
      })
    if (path === '/api/customization/runs') {
      if (!body) return reply([fixture, { ...fixture, id: 'other', projectId: 'other' }])
      if (body.goal === 'conflict') return reply({ message: '重复操作冲突' }, 409)
      if (body.goal === 'disconnect') return res.destroy()
      return reply({ ...fixture, ...body, id: 'created', stage: 'queued' }, 202)
    }
    if (path.includes('/executions/e1/file?')) {
      const bytes = Buffer.of(255, 0, 127)
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'X-HarnessGrad-Delivery-Format': 'artifact',
        'X-HarnessGrad-SHA256': path.includes('/bad/') ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
      })
      return res.end(bytes)
    }
    if (path.endsWith('/download')) {
      if (path.includes('/missing/')) return reply({ message: 'private-diagnostics' }, 500)
      const sha = createHash('sha256').update(archive).digest('hex')
      const headers: Record<string, string> = {
        'Content-Type': 'application/zip',
        'X-HarnessGrad-Delivery-Format': path.includes('/badformat/') ? 'standalone' : 'lightweight',
        'Content-Disposition': 'attachment; filename="../bad"',
      }
      if (!path.includes('/nodigest/')) {
        headers['X-HarnessGrad-SHA256'] = path.includes('/tampered/') ? '0'.repeat(64) : sha
      }
      res.writeHead(200, headers)
      return res.end(path.includes('/bad/') ? 'not zip' : archive)
    }
    if (path.endsWith('/events?files=1')) {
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

test('component license review keeps the inspected version and distinguishes recorded and effective uses', async t => {
  const { cli, requests, dir } = await localService(t)
  const command = 'component-license'
  const read = await cli([command, 'first', '--catalog-id', 'table@1+2/3?x=4'])
  assert.equal(read.code, 0, read.stderr)
  assert.equal(requests[0].path, '/api/customization/component-license?runId=first&catalogId=table%401%2B2%2F3%3Fx%3D4')
  assert.match(read.stdout, /upstream-v3[^]*Custom terms[^]*File terms[^]*明确受限用途  公开发布[^]*隔离试用/)
  assert.doesNotMatch(read.stdout, /\x1b/)
  const target = read.stdout.match(/--target (\w+)/)?.[1]!
  assert.equal(target, 'a'.repeat(64))
  const selector = [command, 'first', '--name', 'table']
  const write = ['--target', target, '--basis', 'section 3', '--uses']
  const result = await cli([...selector, ...write, 'trial,self,project', '--adaptation-uses', 'self', '--conditions', 'retain notice'])
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /登记用途  隔离试用、本人选用或下载、项目共享[^]*当前来源许可范围  隔离试用、本人选用或下载\n/)
  assert.deepEqual(requests[1].body, { target, basis: 'section 3', uses: ['trial', 'self', 'project'],
    adaptationUses: ['self'], conditions: 'retain notice' })
  assert.equal(requests[1].path, '/api/customization/component-license?runId=first&name=table')
  assert.equal(requests[2].path, requests[1].path)
  assert.equal(requests[2].method, 'GET')
  const list = await cli([command, '--project', 'first'])
  assert.match(list.stdout, /--key fixture\+1/)
  const deny = await cli([command, '--key', 'fixture+1', '--project', 'first', ...write, 'none', '--json'])
  assert.equal(deny.code, 0, deny.stderr)
  assert.deepEqual(JSON.parse(deny.stdout).allowedUses, [])
  assert.equal(requests.at(-2)?.path, '/api/customization/component-license?projectId=first&key=fixture%2B1')
  assert.deepEqual(requests.at(-2)?.body, { target, basis: 'section 3', uses: [] })
  const stale = await cli([...selector, '--target', 'c'.repeat(64), '--basis', 's3', '--uses', 'trial'])
  assert.equal(stale.code, 1)
  assert.match(stale.stderr, /409.*已变化/)
  const changed = await cli([command, 'first', '--name', 'changed', ...write, 'trial'])
  assert.equal(changed.code, 1)
  assert.match(changed.stderr, /已登记.*未能刷新/)
  const inspected = join(dir, 'viewed.json')
  await writeFile(inspected, (await cli([...selector, '--json'])).stdout)
  const saved = await cli([...selector, '--input', inspected, '--uses', 'trial,self'])
  assert.equal(saved.code, 0, saved.stderr)
  assert.deepEqual(requests.at(-2)?.body, { target, uses: ['trial', 'self'] })
  const count = requests.length
  for (const args of [[...selector, '--uses', 'none'], [...selector, ...write, ''], [...selector, '--key', 'v1'],
    [command, '--name', 'table'], [command, ...write, 'none'], ['start', '--goal', 'test', '--uses', 'trial']])
    assert.equal((await cli(args)).code, 1)
  assert.equal(requests.length, count)
})

test('internal use is opt-in and independent of the trial evaluation policy', async t => {
  const { cli, requests } = await localService(t)
  const input = ['start', '--goal', 'work']
  assert.equal((await cli([...input, '--policy', 'trial'])).code, 0)
  assert.equal(requests[0].body?.trialOnly, undefined)
  const scoped = await cli([...input, '--trial-only'])
  assert.equal(scoped.code, 0, scoped.stderr)
  assert.match(scoped.stdout, /仅限内部试验，交付包不可下载或分享/)
  assert.equal(requests[1].body?.trialOnly, true)
  assert.equal(requests[1].body?.policy, undefined)
})

test('the trial scope, recommendation and repair target travel independently on the CLI', async t => {
  const { cli, requests } = await localService(t)
  const args = ['start', '--goal', 'work', '--trial', 'preview', '--trial-mode', 'grade',
    '--trial-side', 'both', '--repair-target-case-id', 'example', '--recommendation-request', 'optional']
  const result = await cli([...args, '--trial-repeats', '2'])
  assert.equal(result.code, 0, result.stderr)
  assert.partialDeepStrictEqual(requests[0].body, { trialMode: 'grade', trialSide: 'both', trialRepeats: 2,
    repairTargetCaseId: 'example', recommendationRequest: 'optional' })
  assert.notEqual((await cli([...args, '--trial-repeats', '2.5'])).code, 0)
  assert.equal(requests.length, 1)
})

test('installation work can be scoped or declined explicitly on the CLI', async t => {
  const { cli, requests } = await localService(t)
  const args = ['start', '--goal', 'work', '--trial', 'preview', '--installation-trials', '-']
  for (const scope of [[{ samples: 2 }], []]) {
    const response = await cli(args, JSON.stringify(scope))
    assert.equal(response.code, 0, response.stderr)
    assert.deepEqual(requests.at(-1)?.body?.installationTrials, scope)
  }
  assert.notEqual((await cli(args, '{}')).code, 0)
  assert.notEqual((await cli([...args, '--input', '-'], '{}')).code, 0)
  assert.equal(requests.length, 2)
})

test('opinion citations preserve the answer, repeat and optional criterion', async t => {
  const { cli, requests } = await localService(t)
  const args = ['add-opinion', 'first', '--basis', 'Checked the terminology.', '--evidence-refs']
  const refs = [{ comparison: 1, side: 'candidate', criterion: 'terms' }, { comparison: 2, side: 'original', repeat: 1 }]
  for (const role of ['reviewer', 'planner', 'service'])
    assert.notEqual((await cli([...args, JSON.stringify(refs), '--author', role])).code, 0)
  const response = await cli([...args, JSON.stringify(refs), '--operation-id', operationId])
  assert.equal(requests.at(-1)?.body?.operationId, operationId)
  assert.equal(response.code, 0, response.stderr)
  assert.deepEqual(requests.at(-1)?.body?.evidenceRefs, refs)
  assert.notEqual((await cli([...args, '{}'])).code, 0)
  assert.equal(requests.length, 1)
})

test('user comments retain original references, independent target and plain wording', async t => {
  const { cli, requests } = await localService(t)
  const args = ['add-opinion', 'first', '--basis', '  Checked this order.  ']
  const refs = [{ comparison: 1, side: 'original' }]
  const originals = [{ kind: 'source', id: 'source-1' }]
  const result = await cli([...args, '--target', 'candidate', '--candidate', '2',
    '--original-refs', JSON.stringify(originals), '--evidence-refs', JSON.stringify(refs)])
  assert.equal(result.code, 0, result.stderr)
  assert.partialDeepStrictEqual(requests.at(-1)?.body, {
    basis: args.at(-1), target: { kind: 'candidate', candidate: 2, side: 'candidate' },
    evidenceRefs: refs, originalRefs: originals,
  })
  assert.equal((await cli(args)).code, 0)
  assert.notEqual((await cli([...args, '--candidate', '2'])).code, 0)
  assert.equal(requests.length, 2)
})

test('show separates agreed checks, experiments, later judgments, advice and installed calls', async t => {
  const { cli } = await localService(t)
  const { stdout, code } = await cli(['show', 'results'])
  assert.equal(code, 0)
  assert.match(stdout, /后续行动  finish  user  Review the results/)
  assert.match(stdout, /理解 v2.*Updated the count\.[^]*Three invoices\..*3 个不同输入.*额外复答 1/)
  assert.match(stdout, /At most two seconds\..*首答均值.*上限 2 s[^]*理解 v1[^]*m1  Invoices\.  Check each invoice\./)
  assert.match(stdout, /指定与登记检查  受测版=未评估/)
  assert.match(stdout, /受测版首答按现行判据计分  通过=1[^]*受测版复答  通过=0 未通过=1/)
  assert.match(stdout, /公开试用 #1  task-a  候选版 #2  执行失败  local\/attempt-1/)
  assert.match(stdout, /首次尝试=read-1  首次按事前判据计分=grade-2  事后补判=fail/)
  assert.match(stdout, /案例 #1  探索试验  candidate  首答  当前=pass  local\/grade-2/)
  assert.match(stdout, /planner.*adopt.*Lead original[^]*Changed evidence[^]*reviewer.*retain.*Keep the baseline/)
  assert.match(stdout, /引用的实测  未通过 original\/before、通过 candidate\/grade-2/)
  assert.doesNotMatch(stdout, /反例.*before/)
  assert.match(stdout, /终端隔离=pass  装后调用=未核实  独立输出检查=uncertain[^]*装后业务  未测/)
  assert.match(stdout, /起始版交付限制  Previously missing call/)
  const json = JSON.parse((await cli(['show', 'results', '--json'])).stdout)
  assert.equal(json.diagnosticObservations[0].postHoc[0].status, 'fail')
  assert.equal(json.assessment.observations.selected.first.failed, 0)
})

test('select shows limitations before accepting their fingerprint', async t => {
  const { cli, requests } = await localService(t)
  const missing = await cli(['select', 'missing-call'])
  assert.notEqual(missing.code, 0)
  assert.match(missing.stderr, /必需入口  draw\/main.py.*调用=uncertain/)
  assert.match(missing.stderr, /其他入口  publish\/send.py.*输出=fail/)
  assert.match(missing.stderr, /默认对照版本/)
  assert.equal(requests.at(-1)?.method, 'GET')
  const first = await cli(['select', 'limited'])
  assert.notEqual(first.code, 0)
  assert.match(first.stderr, /keep.*Lead original[^]*replace.*Review original/)
  assert.match(first.stderr, /Unmeasured orders/)
  assert.match(first.stderr, /--expected-review c{64}/)
  assert.equal(requests.at(-1)?.method, 'GET')
  const stale = await cli(['select', 'limited', '--expected-review', 'a'.repeat(64)])
  assert.notEqual(stale.code, 0)
  assert.match(stale.stderr, /已变化[^]*Unmeasured orders[^]*--expected-review c{64}/)
  assert.equal(requests.at(-1)?.method, 'GET')
  const accepted = await cli(['select', 'limited', '--expected-review', 'c'.repeat(64)])
  assert.equal(accepted.code, 0, accepted.stderr)
  assert.deepEqual(requests.at(-1)?.body, {
    expectedReview: 'c'.repeat(64), expectedSelection: null, expectedArchiveSha256: 'b'.repeat(64),
  })
})

test('select reports a concurrent change using only the latest visible details and never retries', async t => {
  const { cli, requests } = await localService(t)
  const result = await cli(['select', 'changing', '--expected-review', 'c'.repeat(64)])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /HTTP 409 请核对选用内容/)
  assert.match(result.stderr, /变化项.*当前选用.*署名意见.*选用限制/)
  assert.match(result.stderr, /v2[^]*New test failed[^]*--expected-review d{64}/)
  assert.doesNotMatch(result.stderr, /变化项.*交付包|Lead original|Review original|Unmeasured orders/)
  assert.equal(requests.filter(r => r.method === 'POST').length, 1)
})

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
    materialGroups: [{ purpose: 'development', cases: [{ prompt: 'C', expected: 'D' }] }],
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

test('continue leaves automatic baseline resolution to the service and names the tested version', async t => {
  const { cli, requests } = await localService(t)
  for (const [args, expected] of [
    [[], undefined], [['--baseline', 'prior'], 'prior'], [['--baseline', 'bare'], null],
    [['--version', '1.9.0'], undefined],
  ] as const) {
    const result = await cli(['continue', 'chosen', ...args])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(requests.at(-1)?.body?.baselineId, expected)
    assert.ok(result.stdout.includes('受测起始版 ' + (expected ?? '无组件底座')))
  }
  assert.match((await cli(['show', 'chosen'])).stdout, /项目当前选用 installed/)
  const revision = await cli(['continue', 'failed-package', '--reuse-draft'])
  assert.equal(revision.code, 0, revision.stderr)
  assert.equal(requests.at(-1)?.body?.reuseDraft, true)
  assert.equal(requests.at(-1)?.body?.baselineId, undefined)
  assert.notEqual((await cli(['start', '--goal', 'goal', '--baseline', 'bare'])).code, 0)
})

test('CLI resumes by message and accepts explicit criteria edits without a second confirmation', async t => {
  const { cli, requests } = await localService(t)
  const result = await cli(['continue', 'first', '--answer', 'Blue', '--operation-id', operationId])
  assert.equal(result.code, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /--confirm-criteria/)
  assert.deepEqual(requests[1], { path: '/api/customization/runs/first/messages',
    method: 'POST', body: { operationId, text: 'Blue', resolvesClarification: true, questionId: 'question-1' } })
  assert.equal(requests.length, 2)
  assert.notEqual((await cli(['continue', 'review'])).code, 0)
  assert.equal(requests.filter(r => r.method === 'POST').length, 1)
  assert.equal((await cli(['continue', 'first', '--answer', 'Blue', '--expected', 'Blue'])).code, 0)
  assert.equal(requests.at(-1)?.body?.answer, 'Blue')
  assert.equal((await cli(['continue', 'review', '--expected', 'Blue', '--exact'])).code, 0)
  assert.equal(requests.at(-1)?.body?.expected, 'Blue')
})

test('continue carries forward a clarification but never reuses old criteria on a new trial', async (t) => {
  const { cli, requests } = await localService(t)
  assert.equal((await cli(['continue', 'first', '--answer', 'Blue', '--confirm-criteria'])).code, 0)
  assert.equal(requests[1].body?.parentId, 'first')
  assert.deepEqual(requests[1].body, { parentId: 'first', answer: 'Blue', operationId: requests[1].body?.operationId })
  assert.equal(
    (await cli(['continue', 'first', '--trial', 'New', '--harness', 'codex', '--version', '0.177.3'])).code,
    0,
  )
  const draft = requests[3].body!
  assert.equal(draft.trial, 'New')
  assert.equal(draft.harnessVersion, '0.177.3')
  assert.equal(draft.reference, undefined)
  assert.ok(!('expected' in draft || 'exact' in draft))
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

test('CLI submits a scoring plan and leaves reuse decisions to the service on continuation', async (t) => {
  const { cli, requests } = await localService(t)
  const scoring = { criteria: [{ id: 'one', kind: 'text', expected: 'OK', requirement: 'code' }] }
  const plan = JSON.stringify(scoring)
  assert.equal((await cli(['start', '--goal', 'G', '--trial', 'A', '--scoring', '-'], plan)).code, 0)
  assert.deepEqual(requests.at(-1)?.body?.scoring, scoring)
  assert.equal((await cli(['continue', 'scored', '--answer', 'Blue', '--confirm-criteria'])).code, 0)
  assert.equal(requests.at(-1)?.body?.reuseScoring, undefined)
  assert.equal((await cli(['continue', 'scored', '--trial', 'new'])).code, 0)
  assert.equal(requests.at(-1)?.body?.reuseScoring, undefined)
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
  assert.equal(requests.at(-1)?.path, '/api/customization/runs/created/events?files=1')
})

test('download a named trial artifact as exact verified bytes without overwriting', async t => {
  const { cli, dir, requests } = await localService(t)
  const dest = join(dir, 'original')
  const path = 'artifacts/自选名字/结果 &+.bin'
  const args = ['--execution', 'e1', '--artifact', path]
  assert.equal((await cli(['download', 'first', dest, '--execution', 'e1'])).code, 1)
  assert.equal((await cli(['download', 'first', dest, ...args, '--format', 'report'])).code, 1)
  assert.equal((await cli(['download', 'bad', dest, ...args])).code, 1)
  const ok = await cli(['download', 'first', dest, ...args])
  assert.equal(ok.code, 0, ok.stderr)
  assert.equal(requests.at(-1)?.path, '/api/customization/runs/first/executions/e1/file?' + new URLSearchParams({ path }))
  assert.deepEqual(await readFile(dest), Buffer.of(255, 0, 127))
  await writeFile(dest, 'existing')
  assert.equal((await cli(['download', 'first', dest, ...args])).code, 1)
  assert.equal(await readFile(dest, 'utf8'), 'existing')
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
    ['badformat', 'badformat.zip'],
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

  assert.equal((await cli(['withdraw-message', 'first', operationId])).code, 0)
  assert.deepEqual(requests.at(-1), { path: '/api/customization/runs/first/controls', method: 'POST',
    body: { action: 'withdraw_message', messageId: operationId } })

  const plain = await cli(['message', 'first', 'Need more detail'])
  assert.equal(plain.code, 0, plain.stderr)
  const id = plain.stderr.match(/operationId=([a-f0-9-]{36})/)?.[1]
  assert.ok(id)
  assert.deepEqual(requests.at(-1), {
    path: '/api/customization/runs/first/messages',
    method: 'POST',
    body: { operationId: id, text: 'Need more detail' },
  })
  const msg = await cli(['message', 'first', 'Check upstream issue', '--allow-outbound-search', '--background', '--operation-id', operationId])
  assert.equal(msg.code, 0, msg.stderr)
  assert.match(msg.stderr, /主 Agent 与验收 Agent 可见.*仅授权本条来信/)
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
  const reportBody = JSON.stringify({ archiveSha256: 'a'.repeat(64), status: 'ready', opinions: [{ author: 'planner', decision: 'adopt' }] })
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
          archived: true,
        },
        outboundPolicy: { remoteModel: true, toolNetwork: false, hostedSearch: false },
      }))
    }
    if (path.startsWith('/api/customization/runs/report-ok/download?format=report')) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-HarnessGrad-SHA256': reportSha,
        'X-HarnessGrad-Delivery-Format': 'report',
        'X-HarnessGrad-Auth-Generation': '5',
      })
      return res.end(reportBody)
    }
    if (path.startsWith('/api/customization/runs/report-bad/download?format=report')) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-HarnessGrad-SHA256': 'f'.repeat(64),
        'X-HarnessGrad-Delivery-Format': 'report',
      })
      return res.end(reportBody)
    }
    if (path === '/api/customization/runs/auth-run/events?files=1') {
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
    if (path === '/api/customization/runs/src-run/events?files=1') {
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

test('continue sends only changed groups and preserves exact case identifiers including commas', async t => {
  const { cli, requests } = await localService(t)
  const body = {
    operationId,
    answer: '  Question\n\nAnswer  ',
    materialGroups: [
      { id: '原组', purpose: 'development', cases: [] },
      { purpose: 'development', mandatory: false, cases: [{ id: 'a,1', prompt: 'read' }] },
    ],
  }
  const result = await cli(['continue', 'first', '--confirm-criteria', '--input', '-'], JSON.stringify(body))
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(requests.at(-1)?.body, { parentId: 'first', ...body })
})

test('JSON criteria require raw JSON text and preserve numeric precision', async t => {
  const { cli, requests } = await localService(t)
  const plan = (expected: unknown) => ({ criteria: [{ id: 'a', kind: 'json', requirement: 'data', expected }],
    tests: [{ name: 'control', expected: { a: 'pass' } }] })
  const raw = '[9007199254740993, 1.00000000000000000001]'
  const args = ['start', '--goal', 'G', '--trial', 'T', '--scoring', '-']
  const result = await cli(args, JSON.stringify(plan([1])))
  assert.match(result.stderr, /JSON 原文字符串/)
  assert.equal(result.code, 1)
  const cases = [{ prompt: 'task', scoring: plan([1]) }]
  const invalid = await cli(['start', '--input', '-'], JSON.stringify({ goal: 'G', materialGroups: [{ purpose: 'development', cases }] }))
  assert.match(invalid.stderr, /JSON 原文字符串/)
  assert.equal(requests.length, 0)
  assert.equal((await cli(args, JSON.stringify(plan(raw)))).code, 0)
  assert.deepEqual(requests[0].body?.scoring, plan(raw))
})

test('start and continue share authorizations for research without changing model or package access', async t => {
  const { cli, requests } = await localService(t)
  for (const mode of ['off', 'all']) {
    const result = await cli(['start', '--goal', 'review', '--research', mode])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(requests.at(-1)?.body?.research, mode)
    assert.equal(requests.at(-1)?.body?.outboundPolicy, undefined)
  }
  const selected = await cli(['continue', 'first', '--research', 'selected', '--clue', 'goal',
    '--clue', 'reference', '--clue', 'input:chart.tsv'])
  assert.equal(selected.code, 0, selected.stderr)
  assert.partialDeepStrictEqual(requests.at(-1)?.body, {
    research: 'selected', goalAllowOutboundSearch: true,
    materialGroups: [{ id: 'development-inputs', purpose: 'development',
      searchInputs: [{ field: 'reference' }, { field: 'input', file: 'chart.tsv' }] }],
  })
  assert.equal((await cli(['start', '--goal', 'local', '--no-network'])).code, 0)
  assert.deepEqual(requests.at(-1)?.body?.outboundPolicy, { remoteModel: false, toolNetwork: false, hostedSearch: false })
  const count = requests.length
  assert.notEqual((await cli(['start', '--goal', 'review', '--research', 'off', '--clue', 'goal'])).code, 0)
  assert.equal(requests.length, count)
})

test('CLI grants package lookup only with the pending question ID', async t => {
  const { cli, requests } = await localService(t)
  const answer = ['continue', 'lookup', '--answer', 'Yes']
  assert.match((await cli(['show', 'lookup'])).stdout, /--allow-package-lookup question-1/)
  assert.notEqual((await cli([...answer, '--allow-package-lookup', 'another'])).code, 0)
  assert.ok(!requests.some(r => r.method === 'POST'))
  assert.equal((await cli(answer)).code, 0)
  assert.equal(requests.at(-1)?.body?.allowPackageLookup, undefined)
  assert.equal((await cli([...answer, '--allow-package-lookup', 'question-1'])).code, 0)
  assert.partialDeepStrictEqual(requests.at(-1)?.body, {
    questionId: 'question-1', resolvesClarification: true, allowPackageLookup: true,
  })
})
