import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ComponentInputError, type ComponentContext, type LiveComponent, type WebExchange, type WebObserverBoundary,
} from '../src/environments/component.ts'
import { webProvider } from '../src/environments/web-component.ts'

const installed = { skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for offline Chromium' }
const answer = { output: 'done', durationMs: 1, skillRead: null }
const start = { method: 'GET', path: '/' }
const send = { method: 'POST', path: '/send' }

function observer(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-web-events-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const history: (WebExchange | WebObserverBoundary)[] = []
  const context: ComponentContext = {
    root, signal: t.signal, id: 'web', projectId: 'test', attemptId: 'attempt', operationId: 'op', version: 'v1',
    mounts: [], observeWeb(event) { history.push(event) },
  }
  const events = () => history.filter(event => 'request' in event)
  return { context, history, events }
}

async function site(t: TestContext, handler: RequestListener) {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.method + ' ' + req.url)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { origin: 'http://127.0.0.1:' + address.port, hits }
}

async function click(web: LiveComponent) {
  const view = await web.invoke!('observe', {}) as { controls: { id: number }[] }
  return web.invoke!('click', { id: view.controls[0].id })
}

test('one click retains every request and separates a policy block, site rejection and HTTP acknowledgement',
  installed, async t => {
    const original = process.env
    process.env = { ...original, TEST_WEB_USER: 'private-user', TEST_WEB_PASSWORD: 'private-password' }
    t.after(() => { process.env = original })
    const { context, events, history } = observer(t)
    const { origin, hits } = await site(t, (req, res) => {
      if (req.url === '/login') return res.end('<form method=post action="/session"><input name=u>' +
        '<input name=p type=password><button>Login</button></form>')
      if (req.url === '/session') {
        res.setHeader('Set-Cookie', 'sid=private-cookie; HttpOnly; Path=/')
        return res.end(`<button onclick="run()">private-caption</button>
          <script>
            function run() {
              function call(method, path) {
                const x = new XMLHttpRequest()
                x.open(method, path, false)
                x.send('private-body')
              }
              call('POST', '/private-blocked')
              call('PRIVATE-METHOD', '/send')
              call('GET', '/private-cookie')
              call('POST', '/send?key=private-query')
              call('POST', '/items/private-id')
            }
          </script>`)
      }
      if (req.url?.startsWith('/send')) return res.writeHead(422).end('private-rejection')
      res.writeHead(req.method === 'POST' ? 202 : 200).end('private-response')
    })
    const web = await webProvider({
      origin, start: '/login',
      allow: [
        { method: 'GET', path: '/login' }, { method: 'POST', path: '/session' }, send,
        { method: 'GET', path: '/private-cookie' }, { method: 'POST', prefix: '/items/' },
      ],
      login: { usernameEnv: 'TEST_WEB_USER', passwordEnv: 'TEST_WEB_PASSWORD', username: '[name=u]',
        password: '[name=p]', submit: 'button', success: 'button' },
    }).open(context)
    t.after(() => web.close())
    assert.deepEqual(history, [{ stage: 'opened' }])
    const result = await click(web)
    assert.equal(web.facts!('click', result)?.effect, 'unknown')
    await web.finish(answer)
    assert.deepEqual(history.at(-1), { stage: 'closed' })
    assert.deepEqual(hits, ['GET /login', 'POST /session', 'GET /private-cookie',
      'POST /send?key=private-query', 'POST /items/private-id'])
    assert.equal(events().every(e => e.phase === 'acting'), true)
    assert.deepEqual(events().map(e => [e.request, e.method, e.stage]), [
      [1, 'POST', 'attempted'], [1, 'POST', 'rejected'],
      [2, 'OTHER', 'attempted'], [2, 'OTHER', 'rejected'],
      [3, 'GET', 'attempted'], [3, 'GET', 'dispatched'], [3, 'GET', 'accepted'],
      [4, 'POST', 'attempted'], [4, 'POST', 'dispatched'], [4, 'POST', 'rejected'],
      [5, 'POST', 'attempted'], [5, 'POST', 'dispatched'], [5, 'POST', 'accepted'],
    ])
    assert.deepEqual(events().filter(e => e.reason).map(e => [e.path, e.status, e.reason]), [
      [undefined, undefined, 'policy_denied'], [undefined, undefined, 'policy_denied'],
      [undefined, 200, 'http_response'], ['/send', 422, 'http_rejected'], [undefined, 202, 'http_response'],
    ])
    assert.doesNotMatch(JSON.stringify(history), /private|session|login|TEST_WEB|127\.0\.0\.1/i)
    assert.doesNotMatch(JSON.stringify(result), /attempted|dispatched|http_response|http_rejected/)
  })

test('a blocked redirect cannot erase the original HTTP response or count as rejection by the site', installed, async t => {
  const { context, events, history } = observer(t)
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/send') return res.writeHead(303, { Location: '/private-target?private-data' }).end()
    if (req.url === '/download') return res.writeHead(200, { 'Content-Disposition': 'attachment' }).end('private-file')
    res.end('<form method=post action="/send"><button>Send</button></form>')
  })
  const web = await webProvider({
    origin, start: '/', allow: [start, send, { method: 'GET', path: '/download' }],
  }).open(context)
  t.after(() => web.close())
  const result = await click(web)
  assert.equal(web.facts!('click', result)?.effect, 'unknown')
  await web.invoke!('navigate', { path: '/download' })
  await web.finish(answer)
  assert.deepEqual(hits, ['GET /', 'POST /send', 'GET /download'])
  assert.deepEqual(events().filter(e => e.reason).map(e => [e.request, e.phase, e.stage, e.reason, e.status]), [
    [1, 'opening', 'accepted', 'http_response', 200],
    [2, 'acting', 'unknown', 'redirect', 303], [2, 'acting', 'unknown', 'response_denied', 303],
    [3, 'acting', 'accepted', 'http_response', 200], [3, 'acting', 'unknown', 'response_denied', 200],
  ])
  assert.doesNotMatch(JSON.stringify(history), /private/)
})

test('transport failures keep their statuses distinct from synthetic browser responses and blocked retries',
  installed, async t => {
    const { context, events } = observer(t)
    const { origin, hits } = await site(t, (req, res) => {
      if (req.url === '/send') return req.socket.destroy()
      if (req.url !== '/') return res.writeHead(Number(req.url?.slice(1))).end()
      res.end('<form method=post action="/send"><button>Send</button></form>')
    })
    const web = await webProvider({
      origin, start: '/', allow: [start, send, { method: 'GET', path: '/408' }, { method: 'GET', path: '/503' }],
    }).open(context)
    t.after(() => web.close())
    for (const path of ['/408', '/503', '/']) await web.invoke!('navigate', { path })
    await click(web)
    await web.invoke!('navigate', { path: '/' })
    await click(web)
    await web.finish(answer)
    assert.equal(hits.filter(hit => hit === 'POST /send').length, 1)
    assert.deepEqual(events().filter(e => ['unknown', 'rejected'].includes(e.stage)).map(e => [e.path, e.status, e.reason]), [
      ['/408', 408, 'http_error'], ['/503', 503, 'http_error'],
      ['/send', undefined, 'response_lost'], ['/send', undefined, 'policy_denied'],
    ])
  })

test('local assets record success and failure without claiming a network dispatch', installed, async t => {
  const { context, events } = observer(t)
  writeFileSync(join(context.root, 'index.html'), '<p>private-content</p>')
  const web = await webProvider({ staticRoot: '.', start: '/index.html' })
    .open({ ...context, mounts: [{ source: context.root, target: '/repo' }] })
  t.after(() => web.close())
  await assert.rejects(web.invoke!('navigate', { path: '/private-id' }), ComponentInputError)
  await web.finish(answer)
  assert.deepEqual(events().map(e => [e.stage, e.reason, e.status]), [
    ['attempted', undefined, undefined], ['accepted', 'local_asset', 200],
    ['attempted', undefined, undefined], ['rejected', 'local_asset', 404],
  ])
  assert.doesNotMatch(JSON.stringify(events()), /private/)
})

test('failure to record the attempt stops the request and leaves the observer incomplete', installed, async t => {
  const { context, history } = observer(t)
  const { origin, hits } = await site(t, (_, res) => res.end('<form method=post action="/send"><button>Send</button></form>'))
  const web = await webProvider({ origin, start: '/', allow: [start, send] }).open({
    ...context, observeWeb(event) {
      if ('method' in event && event.method === 'POST') throw new Error('log failed')
      context.observeWeb!(event)
    },
  })
  t.after(() => web.close())
  await assert.rejects(click(web))
  assert.equal((await web.finish(answer)).status, 'uncertain')
  assert.deepEqual(hits, ['GET /'])
  assert.equal(history.some(event => event.stage === 'closed'), false)
})

test('cancellation after dispatch retains the attempt with neither an HTTP status nor a clean close', installed, async t => {
  const { context, events, history } = observer(t)
  const controller = new AbortController()
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/send') return controller.abort()
    res.end('<form method=post action="/send"><button>Send</button></form>')
  })
  const web = await webProvider({ origin, start: '/', allow: [start, send] })
    .open({ ...context, signal: controller.signal })
  t.after(() => web.close())
  await assert.rejects(click(web))
  await web.close()
  assert.deepEqual(hits, ['GET /', 'POST /send'])
  const sent = events().filter(e => e.method === 'POST')
  assert.deepEqual(sent.slice(0, 2).map(e => e.stage), ['attempted', 'dispatched'])
  assert.ok(sent.every(e => e.status === undefined && e.stage !== 'accepted' && e.stage !== 'rejected'))
  assert.equal(history.some(event => event.stage === 'closed'), false)
})
