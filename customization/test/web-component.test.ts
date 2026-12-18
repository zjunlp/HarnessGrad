import assert from 'node:assert/strict'
import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { ComponentInputError, type ComponentContext, type LiveComponent } from '../src/environments/component.ts'
import { webProvider } from '../src/environments/web-component.ts'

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

type View = { title: string; text: string; controls: { id: number; tag: string; label: string }[] }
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
    { origin: origin + '/landing', allow },
    { origin, allow: [{ method: 'POST', path: '/' }] },
    { origin, allow, checks: [sent] },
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
    assert.deepEqual(hits.slice(0, 3), ['GET /login', 'POST /session', 'GET /orders'])
    const first = await run(web, 'observe')
    assert.equal(first.title, '新订单')
    assert.match(first.text, /回显/)
    assert.match(first.text, /可以填写/)
    assert.doesNotMatch(first.text, /隐藏说明/)
    const filled = await run(web, 'fill', { id: id(first, 'input'), text: note })
    await assert.rejects(web.invoke!('click', { id: id(first, 'button') }), ComponentInputError)
    const chosen = await run(web, 'select', { id: id(filled, 'select'), value: 'rail' })
    const last = await run(web, 'click', { id: id(chosen, 'button') })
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
