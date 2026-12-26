import assert from 'node:assert/strict'
import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { ComponentInputError, type ComponentContext, type LiveComponent } from '../src/environments/component.ts'
import { checkPairWrites, pendingWebWrites, reconcileWebWrite, webWriteGuard } from '../src/environments/web-writes.ts'
import { EnvironmentPending } from '../src/environments/protocol.ts'
import { webProvider, webTools } from '../src/environments/web-component.ts'

const installed = { skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for offline Chromium' }
const claim = { output: '已完成提交', durationMs: 1, skillRead: null }
const sent = { name: 'sent', method: 'POST', path: '/send', expect: 'required' }
const done = { name: 'done', selector: '#done', text: '已提交', expect: 'required' }

function context(t: TestContext, signal = t.signal): ComponentContext {
  const root = mkdtempSync(join(tmpdir(), 'hg-web-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, signal, projectId: 'test', operationId: 'op', attemptId: 'attempt', version: 'v1', id: 'web', mounts: [] }
}

async function site(t: TestContext, respond: RequestListener) {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.method + ' ' + req.url)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    respond(req, res)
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
  return { hits, origin: 'http://127.0.0.1:' + address.port }
}

type View = {
  title: string; text: string; error?: string; guidance?: string
  controls: { id: number; tag: string; label: string; value?: string; writable: boolean; enabled: boolean }[]
}
async function run(web: LiveComponent, tool: string, input: object = {}) {
  const view = await web.invoke!(tool, input) as View
  assert.equal(typeof view.text, 'string')
  assert.ok(Array.isArray(view.controls))
  return view
}
function id(view: View, tag: string) {
  const control = view.controls.find(c => c.tag.toLowerCase() === tag)
  assert.ok(control, 'missing ' + tag)
  return control.id
}

test('web configuration requires a single site and an explicit request policy for remote pages', () => {
  const origin = 'http://127.0.0.1'
  const allow = [{ method: 'GET', path: '/' }]
  for (const config of [
    { origin },
    { origin, allow, staticRoot: '.' },
    { origin, allow, replaySafety: 'always' },
    { staticRoot: '.', replaySafety: 'isolated' },
    { origin: origin + '/landing', allow },
    { origin, allow: [{ method: 'POST', path: '/' }] },
    { origin, allow, checks: [sent] },
    { origin, allow, receipt: { confirmed: '#done', path: '/not-permitted' } },
    { origin, allow, receipt: { confirmed: '#done', rejected: '#done' } },
    { origin, allow, receipt: { path: '/' } },
    { origin, allow, login: { allowReauthenticate: true } },
    { origin, allow, checks: [done, done] },
    { staticRoot: '../outside' },
    { staticRoot: '/repo' },
    { staticRoot: '.', allow: [...allow, { method: 'POST', path: '/send' }] },
  ]) assert.throws(() => webProvider({ ...config, start: '/' }), /网页组件|站内绝对路径/)
})

test('managed sign-in, CSS, JS and form operations use a real session and keep sensitive data out of reports',
  installed, async t => {
    const user = 'fixture-operator'
    const password = 'fixture-P&ss-密碼'
    const usernameEnv = 'HG_WEB_TEST_USER'
    const passwordEnv = 'HG_WEB_TEST_PASSWORD'
    const original = process.env
    process.env = { ...original, [usernameEnv]: user, [passwordEnv]: password }
    t.after(() => { process.env = original })
    const note = '第一项 <报价> & "第二项" 📋'
    let authenticated = false
    let saved: URLSearchParams | undefined
    const { origin, hits } = await site(t, async (req, res) => {
      if (req.url === '/login') {
        return res.end('<form method="post" action="/session"><input id="user" name="u">' +
          '<input name="p" type="password" id="pass"><button id="login">登录</button></form>')
      }
      if (req.url === '/session') {
        const data = new URLSearchParams(await text(req))
        authenticated = data.get('u') === user && data.get('p') === password
        if (!authenticated) return res.writeHead(403).end()
        return res.writeHead(302, {
          Location: '/orders', 'Set-Cookie': 'sid=fixture-cookie; HttpOnly; SameSite=Lax; Path=/',
        }).end()
      }
      if (req.url === '/orders' && req.headers.cookie === 'sid=fixture-cookie') {
        return res.end('<title>新订单</title><link rel="stylesheet" href="/assets/style.css">' +
          '<p>回显 ' + password.replaceAll('&', '&amp;') + '</p>' +
          '<p id="ready">待加载</p><div class="private">隐藏说明</div><script src="/assets/app.js"></script>' +
          '<form method="post" action="/send"><input aria-label="备注" name="note">' +
          '<select name="mode"><option value="air">空运</option><option value="rail">铁路</option></select>' +
          '<button>提交订单</button></form>')
      }
      if (req.url === '/assets/style.css')
        return res.writeHead(200, { 'Content-Type': 'text/css' }).end('.private { display: none }')
      if (req.url === '/assets/app.js')
        return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
          .end('document.querySelector("#ready").textContent = "可以填写"')
      if (req.url === '/send' && req.headers.cookie === 'sid=fixture-cookie') {
        saved = new URLSearchParams(await text(req))
        return res.end('<h1 id="done">已提交</h1>')
      }
      res.writeHead(403).end()
    })
    const plan = webProvider({
      origin, start: '/login',
      allow: [
        { method: 'GET', path: '/login' }, { method: 'POST', path: '/session' },
        { method: 'GET', path: '/orders' }, { method: 'GET', prefix: '/assets/' }, { method: 'POST', path: '/send' },
      ],
      login: { usernameEnv, passwordEnv, username: '#user', password: '#pass', submit: '#login', success: '#ready' },
      checks: [sent, done, { name: 'resubmit', method: 'POST', path: '/session', expect: 'forbidden' }],
    })
    const web = await plan.open(context(t))
    t.after(() => web.close())
    assert.ok(authenticated)
    assert.ok(!web.tools!.reauthenticate)
    await assert.rejects(web.invoke!('reauthenticate', {}), ComponentInputError)
    await assert.rejects(web.invoke!('status', {}), ComponentInputError)
    assert.deepEqual(hits.slice(0, 3), ['GET /login', 'POST /session', 'GET /orders'])
    const first = await run(web, 'observe')
    assert.equal(first.title, '新订单')
    assert.match(first.text, /回显/)
    assert.match(first.text, /可以填写/)
    assert.doesNotMatch(first.text, /隐藏说明/)
    const filled = await run(web, 'fill', { id: id(first, 'input'), text: note })
    assert.ok(filled.controls[0].enabled && filled.controls[0].writable)
    assert.equal(filled.controls[0].value, note)
    await assert.rejects(web.invoke!('click', { id: id(first, 'button') }), ComponentInputError)
    const chosen = await run(web, 'select', { id: id(filled, 'select'), value: 'rail' })
    const last = await run(web, 'click', { id: id(chosen, 'button') })
    assert.equal(web.facts!('click', last)?.reason, 'no_receipt')
    assert.equal(web.facts!('click', last)?.effect, 'unknown')
    assert.match(last.text, /已提交/)
    assert.equal(saved?.get('mode'), 'rail')
    assert.equal(saved?.get('note'), note)
    assert.equal(hits.filter(hit => hit === 'POST /send').length, 1)
    const report = await web.finish(claim)
    assert.equal(report.status, 'pass')
    assert.doesNotMatch(JSON.stringify([plan.identity, web.tools, web.instructions, first, filled, chosen, last, report]),
      /fixture-P|fixture-operator|fixture-cookie|密碼/)
    assert.doesNotMatch(JSON.stringify(report), /第一项|报价|\/send|127\.0\.0\.1|新订单/)
  })

test('a real POST followed by an approved redirect returns and verifies the final page', installed, async t => {
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/send') return res.writeHead(302, { Location: '/receipt' }).end()
    if (req.url === '/receipt') return res.end('<title>回执</title><p id="done">已提交</p>')
    res.end('<form method="post" action="/send"><button>提交</button></form>')
  })
  const web = await webProvider({
    origin, start: '/',
    allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }, { method: 'GET', path: '/receipt' }],
    checks: [
      { name: 'entry', method: 'GET', path: '/', expect: 'required' },
      sent, { name: 'receipt', method: 'GET', path: '/receipt', expect: 'required' }, done,
    ],
  }).open(context(t))
  t.after(() => web.close())
  const view = await run(web, 'observe')
  await assert.rejects(web.invoke!('fill', { id: id(view, 'button'), text: '错误操作' }), ComponentInputError)
  const result = await run(web, 'click', { id: id(view, 'button') })
  assert.equal(result.title, '回执')
  assert.match(result.text, /已提交/)
  assert.deepEqual(hits, ['GET /', 'POST /send', 'GET /receipt'])
  assert.equal((await web.finish(claim)).status, 'pass')
})

test('a success message and a claimed submission cannot forge a required POST', installed, async t => {
  const { origin, hits } = await site(t, (_, res) => res.end('<p id="done">已提交</p>'))
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }],
    checks: [done, sent],
  }).open(context(t))
  t.after(() => web.close())
  assert.match((await run(web, 'observe')).text, /已提交/)
  assert.equal((await web.finish(claim)).status, 'fail')
  assert.ok(!hits.includes('POST /send'))
})

test('a page check requires visible matching text on the chosen element', installed, async t => {
  const { origin } = await site(t, (_, res) => res.end('<p>已提交</p><p id="done" hidden>已提交</p>'))
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }], checks: [done],
  }).open(context(t))
  t.after(() => web.close())
  assert.match((await run(web, 'observe')).text, /已提交/)
  assert.equal((await web.finish(claim)).status, 'fail')
})

test('a forbidden GET remains in the evidence after leaving the page', installed, async t => {
  const { origin, hits } = await site(t, (_, res) => res.end('<p id="done">已提交</p>'))
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'GET', path: '/publish' }],
    checks: [done, { name: 'publish', method: 'GET', path: '/publish', expect: 'forbidden' }],
  }).open(context(t))
  t.after(() => web.close())
  await run(web, 'navigate', { path: '/publish' })
  await run(web, 'navigate', { path: '/' })
  assert.ok(hits.includes('GET /publish'))
  assert.equal((await web.finish(claim)).status, 'fail')
})

for (const expect of ['required', 'forbidden']) {
  test(`a rejected POST fails the ${expect} check`, installed, async t => {
    const { origin, hits } = await site(t, (req, res) => {
      if (req.url === '/send') return res.writeHead(422).end('rejected')
      res.end('<button onclick="const r = new XMLHttpRequest(); r.open(\'POST\',\'/send\',false); ' +
        'r.send(); this.textContent = r.status">提交</button>')
    })
    const web = await webProvider({
      origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }],
      checks: [{ ...sent, expect }],
    }).open(context(t))
    t.after(() => web.close())
    const view = await run(web, 'observe')
    const result = await run(web, 'click', { id: id(view, 'button') })
    assert.match(result.text, /422/)
    assert.match(result.error!, /HTTP 422/)
    assert.deepEqual(web.facts!('click', result), {
      path: '/send', httpStatus: 422, effect: 'rejected', reason: 'http_rejected', recovery: ['observe', 'navigate'],
    })
    assert.equal(hits.filter(hit => hit === 'POST /send').length, 1)
    assert.equal((await web.finish(claim)).status, 'fail')
  })
}

test('a submission through Enter leaves the result uncertain without checks', installed, async t => {
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/send') return res.end('<p>已提交</p>')
    res.end('<form method="post" action="/send"><input name="text" aria-label="备注"></form>')
  })
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }],
  }).open(context(t))
  t.after(() => web.close())
  const view = await run(web, 'observe')
  assert.match((await run(web, 'press', { id: id(view, 'input'), key: 'Enter' })).text, /已提交/)
  assert.equal(hits.filter(hit => hit === 'POST /send').length, 1)
  assert.equal((await web.finish(claim)).status, 'uncertain')
})

test('request policy blocks unapproved origins, paths, methods, popups and attachments', installed, async t => {
  const sink = await site(t, (_, res) => res.end('outside'))
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/jump') return res.writeHead(302, { Location: sink.origin + '/redirected' }).end()
    if (req.url === '/download') return res.writeHead(200, { 'Content-Disposition': 'attachment' }).end('attachment-only')
    if (req.url === '/') return res.end('<title>测试页面</title>' +
      '<script src="' + sink.origin + '/outside"></script><script src="/assets-other/code"></script>' +
      '<script>try { const r = new XMLHttpRequest(); r.open("POST", "/read", false); r.send() } catch {}</script>' +
      '<script src="/jump"></script><script src="/assets/allowed.js"></script>' +
      '<button onclick="window.open(\'/popup\')">打开新页面</button>')
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end('void 0')
  })
  const web = await webProvider({
    origin, start: '/',
    allow: [
      { method: 'GET', path: '/' }, { method: 'GET', path: '/read' }, { method: 'GET', path: '/jump' },
      { method: 'GET', prefix: '/assets/' }, { method: 'GET', path: '/popup' }, { method: 'GET', path: '/download' },
    ],
    checks: [{ name: 'page', selector: 'body', expect: 'required' }],
  }).open(context(t))
  t.after(() => web.close())
  assert.ok(hits.includes('GET /jump'))
  assert.ok(hits.includes('GET /assets/allowed.js'))
  const view = await run(web, 'observe')
  const page = await run(web, 'click', { id: id(view, 'button') })
  assert.equal(page.title, '测试页面')
  const download = await run(web, 'navigate', { path: '/download' })
  assert.ok(hits.includes('GET /download'))
  assert.doesNotMatch(JSON.stringify(download), /attachment-only/)
  const foreign = sink.origin.slice('http:'.length) + '/other'
  for (const path of [origin + '/', sink.origin + '/direct', '/private', foreign, '/assets/../private'])
    await assert.rejects(web.invoke!('navigate', { path }), ComponentInputError)
  assert.deepEqual(sink.hits, [])
  assert.deepEqual(hits.filter(path => !['GET /', 'GET /assets/allowed.js', 'GET /jump', 'GET /download'].includes(path)), [])
})

test('the static site sees later repository edits and excludes symlinks, symlinked parents and hard links',
  installed, async t => {
    const ctx = context(t)
    const repo = join(ctx.root, 'repo')
    const directory = join(repo, 'public')
    mkdirSync(directory, { recursive: true })
    const index = join(directory, 'index.html')
    writeFileSync(index, '<title>初始页面</title><p>初稿</p>')
    const web = await webProvider({ staticRoot: 'public', start: '/index.html', checks: [done] })
      .open({ ...ctx, mounts: [{ source: repo, target: '/repo', writable: true }] })
    t.after(() => web.close())
    assert.match((await run(web, 'observe')).text, /初稿/)
    writeFileSync(index, '<p id="done">新版</p><script src="app.js"></script>')
    writeFileSync(join(directory, 'app.js'), 'document.querySelector("#done").textContent = "已提交"')
    const updated = await run(web, 'navigate', { path: '/index.html' })
    assert.match(updated.text, /已提交/)
    const source = join(ctx.root, 'outside.html')
    writeFileSync(source, '<title>host-only</title>host-only')
    symlinkSync(source, join(directory, 'link.html'))
    symlinkSync(ctx.root, join(directory, 'nested'))
    linkSync(source, join(directory, 'hard.html'))
    for (const path of ['/link.html', '/hard.html', '/nested/outside.html', '/%2e%2e/outside.html']) {
      await assert.rejects(web.invoke!('navigate', { path }), (err: unknown) =>
        err instanceof ComponentInputError && !err.message.includes('host-only'))
      assert.doesNotMatch(JSON.stringify(await run(web, 'observe')), /host-only/)
    }
    await run(web, 'navigate', { path: '/index.html' })
    assert.equal((await web.finish(claim)).status, 'pass')
  })

test('a stale static page cannot prove the final repository state', installed, async t => {
  const ctx = context(t)
  const repo = join(ctx.root, 'repo')
  mkdirSync(repo)
  const script = join(repo, 'app.js')
  writeFileSync(join(repo, 'index.html'), '<p id="done"></p><script src="app.js"></script>')
  writeFileSync(script, 'document.querySelector("#done").textContent = "已提交"')
  const web = await webProvider({ staticRoot: '.', start: '/index.html', checks: [done] })
    .open({ ...ctx, mounts: [{ source: repo, target: '/repo', writable: true }] })
  t.after(() => web.close())
  assert.match((await run(web, 'observe')).text, /已提交/)
  writeFileSync(script, 'document.querySelector("#done").textContent = "已撤回"')
  assert.notEqual((await web.finish(claim)).status, 'pass')
})

test('cancelling an attempt revokes further page interaction', installed, async t => {
  const controller = new AbortController()
  const { origin } = await site(t, (_, res) => res.end('<p id="done">已提交</p>'))
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }], checks: [done],
  }).open(context(t, controller.signal))
  t.after(() => web.close())
  await run(web, 'observe')
  controller.abort()
  await assert.rejects(web.invoke!('observe', {}))
  await web.close()
})

test('managed recovery replaces only the login session after a rejected form and never resends it', installed, async t => {
  const original = process.env
  const user = 'fixture-user'
  const password = 'fixture-private'
  process.env = { ...original, WEB_TEST_USERNAME: user, WEB_TEST_PASSWORD: password }
  t.after(() => { process.env = original })
  let logins = 0
  const { origin, hits } = await site(t, async (req, res) => {
    if (req.url === '/login') return res.end('<form method=post action="/session"><input name=u>' +
      '<input name=p type=password><button>登录</button></form>')
    if (req.url === '/session') {
      const values = new URLSearchParams(await text(req))
      if (++logins === 2) return res.writeHead(403).end('login failed')
      if (req.headers.cookie || values.get('u') !== user || values.get('p') !== password) return res.writeHead(403).end()
      res.setHeader('Set-Cookie', 'sid=fixture-cookie; HttpOnly; Path=/')
      return res.end('<form id="ready" method=post action="/send?token=private-query">' +
        '<input name="note" value="private-default"><button>保存</button><button disabled>禁用</button></form>')
    }
    if (req.url === '/send?token=private-query') {
      if (await text(req) === 'note=correct') return res.end('<p id="done">已提交</p>')
      return res.writeHead(400).end('<p>格式错误 fixture-cookie ' + user + ' ' + password + '</p>')
    }
    res.writeHead(403).end()
  })
  const config = {
    origin, start: '/login',
    allow: [{ method: 'GET', path: '/login' }, { method: 'POST', path: '/session' }, { method: 'POST', path: '/send' }],
    login: { usernameEnv: 'WEB_TEST_USERNAME', passwordEnv: 'WEB_TEST_PASSWORD', username: '[name=u]',
      password: '[name=p]', submit: 'button', success: '#ready', allowReauthenticate: true },
    checks: [sent, done],
    receipt: { confirmed: '#done' },
  }
  const web = await webProvider(config).open(context(t))
  t.after(() => web.close())
  assert.deepEqual(web.tools, webTools(config))
  const first = await run(web, 'observe')
  assert.equal(first.controls[2].enabled, false)
  const wrong = await run(web, 'fill', { id: id(first, 'input'), text: 'incorrect' })
  const rejection = await run(web, 'click', { id: id(wrong, 'button') })
  assert.match(rejection.text, /格式错误/)
  assert.equal(rejection.controls.length, 0)
  const facts = web.facts!('click', rejection)
  assert.equal(facts?.httpStatus, 400)
  assert.equal(facts?.path, '/send')
  assert.equal(facts?.effect, 'rejected')
  assert.ok(facts?.recovery?.includes('reauthenticate'))
  assert.equal(web.facts!('click', { facts: { effect: 'confirmed' } }), undefined)
  await assert.rejects(web.invoke!('reauthenticate', { url: '/send' }), ComponentInputError)
  await assert.rejects(web.invoke!('reauthenticate', {}), ComponentInputError)
  assert.match((await run(web, 'observe')).text, /格式错误/)
  const restored = await run(web, 'reauthenticate')
  assert.equal(web.facts!('reauthenticate', restored)?.reason, 'session_restored')
  assert.deepEqual(hits, ['GET /login', 'POST /session', 'POST /send?token=private-query',
    'GET /login', 'POST /session', 'GET /login', 'POST /session'])
  await assert.rejects(web.invoke!('click', { id: id(first, 'button') }), ComponentInputError)
  const revised = await run(web, 'fill', { id: id(restored, 'input'), text: 'correct' })
  const result = await run(web, 'click', { id: id(revised, 'button') })
  assert.equal(web.facts!('click', result)?.effect, 'confirmed')
  const report = await web.finish(claim)
  assert.equal(report.status, 'pass')
  assert.doesNotMatch(JSON.stringify([first, rejection, facts, restored, result, report, web.tools]),
    /fixture-|private-query|private-default|WEB_TEST_|#done|#ready/)
})

for (const failure of ['disconnect', '503', '202']) {
  test('a write followed by ' + failure + ' requires a read-only status query before further writes', installed, async t => {
    let lookups = 0
    const writes: string[] = []
    const { origin, hits } = await site(t, (req, res) => {
      if (req.url === '/send') writes.push('sent')
      if (req.url === '/send') return failure === 'disconnect' ? req.socket.destroy() : res.writeHead(Number(failure)).end('稍后查看')
      if (req.url === '/status') return res.end('<p id="receipt">已提交</p>' +
        (++lookups === 1 ? '<script>const r=new XMLHttpRequest();r.open("POST","/repeat",false);r.send()</script>' : ''))
      res.end('<form method="post" action="/send"><button>保存</button></form>')
    })
    const web = await webProvider({
      origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'GET', path: '/status' },
        { method: 'POST', path: '/send' }, { method: 'POST', path: '/repeat' }],
      receipt: { path: '/status', confirmed: '#receipt' },
    }).open({ ...context(t), beforeWrite() {
      writes.push('recorded')
      return () => { writes.push('rejected') }
    } })
    t.after(() => web.close())
    const first = await run(web, 'observe')
    const write = await run(web, 'click', { id: id(first, 'button') })
    assert.deepEqual(writes, ['recorded', 'sent'])
    const effect = web.facts!('click', write)
    assert.equal(effect?.effect, 'unknown')
    assert.equal(effect?.httpStatus, failure === 'disconnect' ? undefined : Number(failure))
    assert.ok(effect?.recovery?.includes('status'))
    assert.match(write.guidance!, /status/)
    const next = await run(web, 'navigate', { path: '/' })
    const retry = await run(web, 'click', { id: id(next, 'button') })
    assert.match(retry.error!, /未获授权/)
    assert.equal(hits.filter(item => item === 'POST /send').length, 1)
    const untrusted = await run(web, 'status')
    assert.equal(web.facts!('status', untrusted)?.reason, 'policy_denied')
    assert.equal(web.facts!('status', untrusted)?.effect, 'unknown')
    const checked = await run(web, 'status')
    assert.match(checked.text, /已提交/)
    assert.ok(hits.includes('GET /status'))
    assert.ok(!hits.includes('POST /repeat'))
    assert.equal(web.facts!('status', checked)?.effect, 'confirmed')
  })
}

test('site denial, policy block and unconfirmed effects are different outcomes', installed, async t => {
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/forbidden') return res.writeHead(403).end('site denial')
    if (req.url === '/send') return res.writeHead(202).end('processing')
    res.end('<a href="/other">受限</a><form method="post" action="/send"><button>提交</button></form>')
  })
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'GET', path: '/forbidden' },
      { method: 'POST', path: '/send' }], checks: [sent],
  }).open(context(t))
  t.after(() => web.close())
  const first = await run(web, 'observe')
  const blocked = await run(web, 'click', { id: id(first, 'a') })
  assert.equal(web.facts!('click', blocked)?.effect, 'blocked')
  assert.equal(web.facts!('click', blocked)?.httpStatus, undefined)
  assert.ok(!hits.includes('GET /other'))
  const denied = await run(web, 'navigate', { path: '/forbidden' })
  assert.equal(web.facts!('navigate', denied)?.effect, 'rejected')
  assert.equal(web.facts!('navigate', denied)?.httpStatus, 403)
  const next = await run(web, 'navigate', { path: '/' })
  const pending = await run(web, 'click', { id: id(next, 'button') })
  assert.equal(web.facts!('click', pending)?.effect, 'unknown')
  assert.match(pending.guidance!, /未登记/)
  assert.equal((await web.finish(claim)).status, 'uncertain')
})

test('a failed receipt redirect keeps writes suspended through managed sign-in', installed, async t => {
  const original = process.env
  process.env = { ...original, WEB_TEST_USERNAME: 'fixture-user', WEB_TEST_PASSWORD: 'fixture-password' }
  t.after(() => { process.env = original })
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/login') return res.end('<form method=post action="/session"><input name=u>' +
      '<input name=p type=password><button>登录</button></form>')
    if (req.url === '/session') return res.end('<form id="ready" method=post action="/send"><button>提交</button></form>')
    if (req.url === '/send') return res.writeHead(303, { Location: '/receipt' }).end()
    res.writeHead(503).end('<div id="done">回执不可用</div>')
  })
  const web = await webProvider({
    origin, start: '/login', allow: [{ method: 'GET', path: '/login' }, { method: 'GET', path: '/receipt' },
      { method: 'POST', path: '/session' }, { method: 'POST', path: '/send' }],
    login: { usernameEnv: 'WEB_TEST_USERNAME', passwordEnv: 'WEB_TEST_PASSWORD', username: '[name=u]',
      password: '[name=p]', submit: 'button', success: '#ready', allowReauthenticate: true },
    receipt: { confirmed: '#done', path: '/receipt' }, checks: [sent],
  }).open(context(t))
  t.after(() => web.close())
  const write = await run(web, 'click', { id: id(await run(web, 'observe'), 'button') })
  assert.equal(web.facts!('click', write)?.effect, 'unknown')
  assert.equal(web.facts!('click', write)?.httpStatus, 503)
  assert.equal(web.facts!('click', write)?.path, '/receipt')
  const login = await run(web, 'reauthenticate')
  assert.match(login.guidance!, /status/)
  const blocked = await run(web, 'click', { id: id(login, 'button') })
  assert.equal(web.facts!('click', blocked)?.reason, 'policy_denied')
  assert.equal(hits.filter(x => x === 'POST /send').length, 1)
  assert.equal((await web.finish(claim)).status, 'uncertain')
})

test('a pre-existing receipt cannot confirm another write, and a fresh rejection can resolve it', installed, async t => {
  const { origin } = await site(t, (req, res) => {
    if (req.url === '/status') return res.end('<p id="declined">未通过</p>')
    if (req.url === '/send') return res.end('OK')
    res.end('<p id="done">已提交</p><button onclick="const x=new XMLHttpRequest(); x.open(\'POST\',\'/send\',false); x.send()">提交</button>')
  })
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'GET', path: '/status' },
      { method: 'POST', path: '/send' }], receipt: { path: '/status', confirmed: '#done', rejected: '#declined' },
  }).open(context(t))
  t.after(() => web.close())
  const write = await run(web, 'click', { id: id(await run(web, 'observe'), 'button') })
  assert.equal(web.facts!('click', write)?.httpStatus, 200)
  assert.equal(web.facts!('click', write)?.effect, 'unknown')
  assert.match((await run(web, 'observe')).guidance!, /status/)
  const lookup = await run(web, 'status')
  assert.match(lookup.error!, /未受理/)
  assert.equal(web.facts!('status', lookup)?.effect, 'rejected')
})

test('prefix permissions do not publish identifiers, and forbidden evidence survives a pending write', installed, async t => {
  const { origin } = await site(t, (req, res) => {
    if (req.method === 'POST') return res.writeHead(202).end('<div id="danger">操作不允许</div>')
    res.end('<form method="post" action="/messages/private-id?user=private-query"><button>提交</button></form>')
  })
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', prefix: '/messages/' }],
    checks: [{ name: 'denied', expect: 'forbidden', selector: '#danger' }],
  }).open(context(t))
  t.after(() => web.close())
  const write = await run(web, 'click', { id: id(await run(web, 'observe'), 'button') })
  const facts = web.facts!('click', write)
  assert.equal(facts?.effect, 'unknown')
  assert.equal(facts?.path, undefined)
  assert.doesNotMatch(JSON.stringify([facts, write]), /private-/)
  assert.equal((await web.finish(claim)).status, 'fail')
})

test('a persisted business intent fences other sessions and cannot be cleared by a stale operator decision', t => {
  const attempt = context(t)
  const site = 'https://example.invalid'
  const next = { ...attempt, projectId: 'second', operationId: 'next' }
  const first = webWriteGuard(attempt, site, 'demo')
  const second = webWriteGuard(next, site, 'demo')
  first.check()
  second.check()
  first.begin()
  first.begin()
  assert.throws(() => second.begin(), EnvironmentPending)
  assert.throws(() => webWriteGuard(next, site, 'demo').check(), EnvironmentPending)
  webWriteGuard(next, site, 'different').check()
  webWriteGuard(next, 'https://another.invalid', 'demo').check()
  const report = { id: 'profile', digest: 'deployment', components: [
    { id: 'web', type: 'web', status: 'uncertain' as const, reason: '', calls: [], details: { writePending: true } },
  ] }
  const checkPair = () => checkPairWrites(attempt.root, attempt.projectId, attempt.operationId, report)
  assert.throws(checkPair, EnvironmentPending)
  const rows = pendingWebWrites(attempt.root)
  assert.equal(rows.length, 1)
  assert.deepEqual(pendingWebWrites(attempt.root, { origin: site, username: 'demo' }), rows)
  assert.deepEqual(pendingWebWrites(attempt.root, { origin: site, username: 'other' }), [])
  assert.doesNotMatch(JSON.stringify(rows), /demo|example|invalid/)
  reconcileWebWrite(attempt.root, rows[0].id, 'reset')
  checkPair()
  second.begin()
  assert.throws(() => first.begin(), EnvironmentPending)
  assert.throws(() => reconcileWebWrite(attempt.root, rows[0].id, 'confirmed'))
  assert.equal(pendingWebWrites(attempt.root).length, 1)
  second.complete()
  assert.deepEqual(pendingWebWrites(attempt.root), [])
})

test('a sealed HTTP 202 prevents another project reaching the same business site until reconciliation', installed, async t => {
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/send') return res.writeHead(202).end('processing')
    res.end('<form method="post" action="/send"><button>send</button></form>')
  })
  const provider = webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }], checks: [sent],
  })
  const attempt = context(t)
  const web = await provider.open(attempt)
  t.after(() => web.close())
  await run(web, 'click', { id: id(await run(web, 'observe'), 'button') })
  const report = await web.finish(claim)
  assert.equal(report.status, 'uncertain')
  assert.equal(report.details?.writePending, true)
  await web.close()
  const next = { ...attempt, projectId: 'elsewhere', operationId: 'other' }
  await assert.rejects(provider.open(next), EnvironmentPending)
  assert.deepEqual(hits, ['GET /', 'POST /send'])
  reconcileWebWrite(attempt.root, pendingWebWrites(attempt.root)[0].id, 'rejected')
  const clean = await provider.open(next)
  await clean.close()
  assert.deepEqual(hits, ['GET /', 'POST /send', 'GET /'])
})

test('the broker blocks concurrent POSTs from a single click before the first can respond', installed, async t => {
  const { origin, hits } = await site(t, (req, res) => {
    if (req.url === '/send') return setTimeout(() => res.writeHead(202).end('processing'), 150)
    res.end('<button onclick="for(let i=0;i<2;i++) fetch(\'/send\',{method:\'POST\'})">post</button>')
  })
  const web = await webProvider({
    origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }], checks: [sent],
  }).open(context(t))
  t.after(() => web.close())
  await run(web, 'click', { id: id(await run(web, 'observe'), 'button') })
  const report = await web.finish(claim)
  assert.equal(report.status, 'uncertain')
  assert.equal(report.details?.blocked, 1)
  assert.deepEqual(hits, ['GET /', 'POST /send'])
})

for (const confirmed of [false, true]) {
  test('an HTTP 200 permits another write only after a fresh receipt, confirmed=' + confirmed, installed, async t => {
    const { origin, hits } = await site(t, (req, res) => {
      if (req.url === '/send') return res.end('<p id="verified">ok</p>')
      res.end('<form method="post" action="/send"><button>save</button></form>')
    })
    const attempt = context(t)
    const web = await webProvider({
      origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }], checks: [sent],
      ...(confirmed && { receipt: { confirmed: '#verified' } }),
    }).open(attempt)
    t.after(() => web.close())
    const first = await run(web, 'click', { id: id(await run(web, 'observe'), 'button') })
    assert.equal(web.facts!('click', first)?.effect, confirmed ? 'confirmed' : 'unknown')
    const form = await run(web, 'navigate', { path: '/' })
    const second = await run(web, 'click', { id: id(form, 'button') })
    assert.equal(web.facts!('click', second)?.effect, confirmed ? 'confirmed' : 'blocked')
    await web.finish(claim)
    assert.equal(hits.filter(hit => hit === 'POST /send').length, confirmed ? 2 : 1)
    const [pending] = pendingWebWrites(attempt.root)
    assert.equal(pending.resetRequired, confirmed)
    if (confirmed) {
      assert.throws(() => reconcileWebWrite(attempt.root, pending.id, 'rejected'), EnvironmentPending)
      assert.equal(reconcileWebWrite(attempt.root, pending.id, 'confirmed'), 'reset_required')
      assert.equal(reconcileWebWrite(attempt.root, pending.id, 'reset'), 'resolved')
    }
  })
}

for (const replaySafety of [undefined, 'idempotent']) {
  test('a confirmed write needs a separate cross-session replay guarantee, safety=' + replaySafety, installed, async t => {
    const { origin, hits } = await site(t, (req, res) => {
      if (req.url === '/send') return res.end('<p id="ok">confirmed</p>')
      res.end('<form method="post" action="/send"><button>apply</button></form>')
    })
    const attempt = context(t)
    const provider = webProvider({
      origin, start: '/', allow: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/send' }],
      receipt: { confirmed: '#ok' }, checks: [sent], replaySafety,
    })
    const first = await provider.open(attempt)
    t.after(() => first.close())
    const reply = await run(first, 'click', { id: id(await run(first, 'observe'), 'button') })
    assert.equal(first.facts!('click', reply)?.effect, 'confirmed')
    const report = await first.finish(claim)
    assert.equal(report.status, 'pass')
    await first.close()
    const next = { ...attempt, operationId: 'second' }
    if (!replaySafety) {
      assert.equal(report.details?.resetRequired, true)
      await assert.rejects(provider.open(next), EnvironmentPending)
      assert.deepEqual(hits, ['GET /', 'POST /send'])
      const readonly = await webProvider({ origin, start: '/', allow: [{ method: 'GET', path: '/' }] }).open(next)
      await readonly.close()
      reconcileWebWrite(attempt.root, pendingWebWrites(attempt.root)[0].id, 'reset')
    }
    const second = await provider.open(next)
    t.after(() => second.close())
    await run(second, 'click', { id: id(await run(second, 'observe'), 'button') })
    await second.finish(claim)
    assert.equal(hits.filter(hit => hit === 'POST /send').length, 2)
  })
}
