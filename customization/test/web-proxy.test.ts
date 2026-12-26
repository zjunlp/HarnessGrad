import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import tls from 'node:tls'
import type { Source } from '../contract.ts'
import { researchTools } from '../src/research.ts'
import { parseWebProxy } from '../src/web-proxy.ts'

const target = 'https://library.example.org'
const redirect = 'https://records.example.org'
const marker = 'do-not-echo-this-fixture-value'

test('proxy settings accept HTTP(S) origins only and never reflect rejected values', () => {
  assert.equal(parseWebProxy('  '), undefined)
  assert.equal(parseWebProxy(' http://localhost:8800 ')?.href, 'http://localhost:8800/')
  assert.equal(parseWebProxy('https://proxy.example.org:443/')?.href, 'https://proxy.example.org/')
  assert.equal(parseWebProxy('http://[::1]:3128')?.hostname, '[::1]')
  for (const invalid of [
    'ftp://proxy',
    'socks5://proxy',
    'https:/proxy',
    'http://',
    'http:///internal',
    '//proxy',
    'https://user:' + marker + '@proxy',
    'https://@proxy',
    'http://b%40host',
    'http://host:0',
    'http://host:',
    'http://host:70000',
    'http://host/other',
    'http://host/path/..',
    'http://host//',
    'http://host/#',
    'http://host/?token=' + marker,
    'http://host:80\\secret',
    'http://host\r\nAuthorization: ' + marker,
  ]) {
    assert.throws(() => parseWebProxy(invalid), {
      message: '请填写不含凭据、路径、查询参数或片段的 HTTP 或 HTTPS 代理地址。',
    })
  }
})

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-web-proxy-'))
  const old = { ...process.env }
  t.after(() => {
    process.env = old
    rmSync(dir, { recursive: true, force: true })
  })
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  delete process.env.HG_CUSTOMIZATION_WEB_PROXY
  process.env.HG_CUSTOMIZATION_DIR = dir
  process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'brave'
  process.env.HG_CUSTOMIZATION_SEARCH_API_KEY = marker
  const sources: Source[] = []
  const activity: string[] = []
  let outboundAllowed = true
  const tools = () =>
    researchTools({
      runId: 'local',
      signal: t.signal,
      sources,
      checkOutbound: () =>
        outboundAllowed ? { allowed: true } : { allowed: false, reason: '已停用外发下载' },
      onActivity: (message) => activity.push(message),
      onSource: (source) => sources.push(source),
    })
  const download = () => tools().find((tool) => tool.name === 'download_source')!
  return { dir, sources, activity, tools, download, setOutbound: (v: boolean) => { outboundAllowed = v } }
}

test('proxy consent is per download and never configures default downloads, literature or search APIs', async (t) => {
  const fixture = setup(t)
  const url = target + '/first.txt'
  assert.doesNotMatch(JSON.stringify(fixture.download().parameters), /useProxy/)
  assert.match(JSON.stringify(await fixture.download().execute({ url, useProxy: true })), /未配置/)
  process.env.HG_CUSTOMIZATION_WEB_PROXY = 'http://user:' + marker + '@127.0.0.1:9999'
  assert.doesNotMatch(JSON.stringify(fixture.download().parameters), /useProxy/)
  const invalid = await fixture.download().execute({ url, useProxy: true })
  assert.doesNotMatch(JSON.stringify(invalid), new RegExp(marker))
  assert.match(JSON.stringify(invalid), /无效/)
  process.env.HG_CUSTOMIZATION_WEB_PROXY = 'http://private-gateway.invalid:8080'
  const download = fixture.download()
  assert.match(JSON.stringify(download.parameters), /useProxy/)
  assert.doesNotMatch(JSON.stringify(download), /private-gateway/)
  for (const args of [{ useProxy: 'true' }, { useProxy: 1 }, { proxy: 'http://example.org' }])
    assert.ok('error' in ((await download.execute({ url, ...args })) as object))
  const calls: https.RequestOptions[] = []
  t.mock.method(http, 'request', () => assert.fail('unexpected CONNECT'))
  t.mock.method(https, 'get', (opts: https.RequestOptions, resolve: Function) => {
    calls.push(opts)
    const web = opts.hostname === 'api.search.brave.com'
    const academic = opts.hostname === 'api.crossref.org'
    const body = web
      ? '{"web":{"results":[]}}'
      : academic
        ? '{"status":"ok","message":{"items":[]}}'
        : 'sample'
    resolve(
      Object.assign(Readable.from([Buffer.from(body)]), {
        headers: { 'content-type': web || academic ? 'application/json' : 'text/plain' },
        statusCode: 200,
      }),
    )
    return new EventEmitter()
  })
  await download.execute({ url })
  for (const name of ['search_public_web', 'search_web'])
    await fixture
      .tools()
      .find((tool) => tool.name === name)!
      .execute({ query: 'tides' })
  assert.deepEqual(
    calls.map((c) => c.hostname),
    ['library.example.org', 'api.search.brave.com', 'api.crossref.org'],
  )
  assert.equal(fixture.sources.length, 1)
  assert.doesNotMatch(JSON.stringify([fixture.activity, fixture.sources]), /private-gateway/)
})

async function listen(t: TestContext, server: http.Server | https.Server) {
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return address.port
}

// A disposable, locally trusted certificate lets both TLS layers validate
// real names without disabling verification or reaching the public network.
function certificate(t: TestContext, dir: string) {
  const key = join(dir, 'tls.key')
  const cert = join(dir, 'tls.crt')
  execFileSync(
    '/usr/bin/openssl',
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-x509',
      '-days',
      '1',
      '-subj',
      '/CN=library.example.org',
      '-addext',
      'subjectAltName=DNS:library.example.org,DNS:records.example.org,IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore', env: { HOME: dir } },
  )
  const previous = tls.getCACertificates()
  const pem = { key: readFileSync(key), cert: readFileSync(cert) }
  tls.setDefaultCACertificates([pem.cert])
  t.after(() => tls.setDefaultCACertificates(previous))
  return pem
}

for (const protocol of ['http', 'https'])
  test(
    protocol + ' CONNECT pins a public IP on every hop, verifies target identity and separates headers',
    { timeout: 10000 },
    async (t) => {
      const fixture = setup(t)
      const pem = certificate(t, fixture.dir)
      const received: { path?: string; host?: string; sni?: string | false | null; headers: object }[] = []
      const origin = https.createServer(pem, (req, res) => {
        received.push({
          path: req.url,
          host: req.headers.host,
          sni: (req.socket as tls.TLSSocket).servername,
          headers: req.headers,
        })
        const location = new Map([
          ['/start', redirect + '/tide.txt?year=2026'],
          ['/private', 'https://mixed.example.org/data'],
          ['/unsafe', 'https://records.example.org/' + marker],
          ['/downgrade', 'http://records.example.org/data'],
        ]).get(req.url!)
        if (location) return res.writeHead(302, { Location: location, 'Set-Cookie': 'id=do-not-share' }).end()
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Station data')
      })
      const originPort = await listen(t, origin)
      const proxy = protocol === 'http' ? http.createServer() : https.createServer(pem)
      const requests: { path?: string; headers: object }[] = []
      let mode = 'ok'
      const handshake = new EventEmitter()
      proxy.on('connect', (req, socket) => {
        requests.push({ path: req.url, headers: req.headers })
        if (mode === 'hang') return
        if (mode === 'delay-tls') {
          socket.once('data', () => handshake.emit('started'))
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          return
        }
        if (mode === 'blocked') return socket.end('HTTP/1.1 407 Proxy Auth Required\r\n\r\n' + marker)
        const peer = connect(originPort, '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          socket.pipe(peer).pipe(socket)
        })
        peer.on('error', () => socket.destroy())
        socket.on('error', () => peer.destroy())
        socket.on('close', () => peer.destroy())
      })
      const port = await listen(t, proxy)
      process.env.HG_CUSTOMIZATION_WEB_PROXY = protocol + '://127.0.0.1:' + port
      const names: string[] = []
      t.mock.method(dns, 'lookup', (host: string, _options: object, done: Function) => {
        names.push(host)
        if (host === 'pending.example.org') return
        const ip = host === 'records.example.org' ? '93.184.216.35' : '93.184.216.34'
        done(null, [{ address: ip }, ...(host === 'mixed.example.org' ? [{ address: '10.0.0.5' }] : [])])
      })
      const get = https.get
      t.mock.method(
        https,
        'get',
        (opts: https.RequestOptions, receive: (message: http.IncomingMessage) => void) => {
          assert.ok(opts.createConnection, 'disallow any direct network requests')
          return get(opts, receive)
        },
      )
      const tool = fixture.download()
      const fetch = (url: string, signal?: AbortSignal) => tool.execute({ url, useProxy: true }, signal)
      if (protocol === 'https') {
        tls.setDefaultCACertificates([])
        assert.match(JSON.stringify(await fetch(target + '/untrusted')), /error/)
        assert.equal(requests.length, 0)
        tls.setDefaultCACertificates([pem.cert])
        names.length = 0
      }
      const saved = (await fetch(target + '/start')) as Source
      assert.equal(saved.url, redirect + '/tide.txt?year=2026', JSON.stringify(saved))
      assert.equal(saved.excerpt, 'Station data')
      assert.equal(((await fetch(saved.url)) as Source).id, saved.id)
      assert.deepEqual(names, ['library.example.org', 'records.example.org'])
      assert.deepEqual(
        requests.map((r) => r.path),
        ['93.184.216.34:443', '93.184.216.35:443'],
      )
      assert.deepEqual(
        received.map(({ path, host, sni }) => [path, host, sni]),
        [
          ['/start', 'library.example.org', 'library.example.org'],
          ['/tide.txt?year=2026', 'records.example.org', 'records.example.org'],
        ],
      )
      assert.doesNotMatch(JSON.stringify(requests), /library|records|year|tide|cookie|authorization|token/i)
      assert.doesNotMatch(JSON.stringify(received), /cookie|authorization|token|do-not-share/i)
      assert.doesNotMatch(
        JSON.stringify([fixture.sources, fixture.activity, tool.parameters]),
        /127\.0\.0\.1|do-not-echo/,
      )
      for (const path of ['/private', '/unsafe', '/downgrade']) {
        const prior = requests.length
        assert.match(JSON.stringify(await fetch(target + path)), /error/)
        assert.equal(requests.length, prior + 1)
      }
      assert.match(JSON.stringify(await fetch('https://mismatch.example.org/doc')), /error/)
      assert.equal(received.length, 5)
      const prior = requests.length
      assert.match(JSON.stringify(await fetch('https://127.0.0.1/private')), /error/)
      assert.match(JSON.stringify(await fetch(target + '/?token=secret-value')), /error/)
      assert.equal(requests.length, prior)
      mode = 'blocked'
      const denied = JSON.stringify(await tool.execute({ url: saved.url, useProxy: true, refresh: true }))
      assert.match(denied, /error/)
      assert.doesNotMatch(denied, /127\.0\.0\.1|do-not-echo/)
      assert.equal(requests.length, prior + 1)
      for (mode of ['hang', 'delay-tls']) {
        const pending = mode === 'hang' ? once(proxy, 'connect') : once(handshake, 'started')
        const controller = new AbortController()
        const running = fetch(target + '/hang', controller.signal)
        await pending
        controller.abort()
        await assert.rejects(running, { name: 'AbortError' })
      }
      const halt = new AbortController()
      const lookup = fetch('https://pending.example.org/lookup', halt.signal)
      halt.abort()
      await assert.rejects(lookup, { name: 'AbortError' })
      assert.equal(fixture.sources.length, 1)
    },
  )
