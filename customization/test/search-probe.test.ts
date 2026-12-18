import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'node:test'
import type { SearchConfig } from '../src/search-config.ts'
import { probeSearch } from '../src/search-probe.ts'

test('search probe exercises the selected adapter directly and returns only static diagnostic messages', async (t) => {
  const marker = 'fixture-value-not-for-display'
  const calls: string[] = []
  let mode = 'normal'
  const service = http.createServer((req, res) => {
    calls.push(req.url!)
    assert.equal(req.headers.authorization, 'Bearer ' + marker)
    assert.equal(req.method, 'GET')
    if (mode === 'pending') return
    if (mode === 'redirect') return res.writeHead(302, { Location: '/do-not-visit' }).end()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify(
        mode === 'error'
          ? { error: { message: marker } }
          : {
              results:
                mode === 'empty'
                  ? []
                  : [{ url: 'https://example.org/' + marker, title: marker, content: marker }],
            },
      ),
    )
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  const old = { ...process.env }
  t.after(() => {
    service.closeAllConnections()
    service.close()
    process.env = old
  })
  process.env.HG_CUSTOMIZATION_WEB_PROXY = 'http://127.0.0.1:1'
  delete process.env.HG_CUSTOMIZATION_RESEARCH_BLOCKLIST
  const address = service.address()
  assert.ok(address && typeof address !== 'string')
  const config: SearchConfig = {
    provider: 'searxng',
    url: 'http://127.0.0.1:' + address.port + '/' + marker,
    engine: '',
    key: marker,
    workspace: '',
    label: marker,
  }
  assert.equal(await probeSearch(config, t.signal), '搜索服务已返回可解析的结果。')
  mode = 'empty'
  assert.equal(await probeSearch(config, t.signal), '搜索服务连接正常，本次查询无结果。')
  const diagnostic = { message: '搜索测试未完成，请检查服务配置、访问权限和网络连接。' }
  for (mode of ['redirect', 'error']) {
    await assert.rejects(probeSearch(config, t.signal), (error: Error) => {
      assert.match(error.message, mode === 'redirect' ? /重定向.*HTTP 302/ : /接口格式.*HTTP 200/)
      assert.ok(!error.message.includes(marker))
      return true
    })
  }
  await assert.rejects(probeSearch(config, AbortSignal.abort(marker)), diagnostic)
  mode = 'pending'
  const controller = new AbortController()
  const ready = once(service, 'request')
  const result = probeSearch(config, controller.signal)
  await ready
  controller.abort(new Error(marker))
  await assert.rejects(result, diagnostic)
  assert.equal(calls.length, 5)
  for (const path of calls) {
    const url = new URL(path, 'http://localhost')
    assert.equal(url.pathname, '/' + marker + '/search')
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      q: 'Unicode Consortium',
      format: 'json',
      pageno: '1',
    })
  }
})
