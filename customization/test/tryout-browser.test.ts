import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { browserInstallation } from '../src/environments/browser.ts'
import { nativeFixture } from './native-fixture.ts'
import { tryoutApp } from './tryout-live.ts'
import { chatReply } from './workbench-live.ts'

// Exercise both browsers. The user operates Console over the ordinary
// Python proxy. The delivered plugin can access only the simulated page.
test('a Console user runs a delivered Skill against a private page, downloads both outputs and interrupts a retry', {
  skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT && process.env.HG_CUSTOMIZATION_PYTHON
    ? nativeFixture('pi').skip : 'Set HG_CUSTOMIZATION_PLAYWRIGHT and HG_CUSTOMIZATION_PYTHON for Console',
  timeout: 90_000,
}, async t => {
  const answer = '拣货单已生成 <img src="untrusted">。'
  const observe = '/bin/node /run/task-client.mjs browser observe'
  const click = '/bin/node /run/task-client.mjs browser click 1'
  // The first click removes this button. A second attempt must be
  // reported separately even though it never becomes a service call.
  const command = click + ' > snapshot.json && ./.agents/skills/binary-receipt/scripts/picks.py && (' + click + ' || true)'
  const started = Promise.withResolvers<void>()
  const bench = await tryoutApp(t, (res, n) => {
    if (n === 5) return started.resolve()
    const action = n === 1 ? observe : n === 2 ? command : n === 4 ? observe + ' && ' + click : undefined
    chatReply(res, n, action ? { name: 'bash', args: { command: action } } : undefined, answer)
  })
  const { home } = bench
  const socket = join(home, 'console.sock')
  await bench.app.listen({ path: socket })
  const runs = join(home, 'runs')
  await mkdir(runs)
  const server = spawn(process.env.HG_CUSTOMIZATION_PYTHON!, ['console/server.py', '--port', '0'], {
    cwd: new URL('../../', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', TMPDIR: home, PYTHONDONTWRITEBYTECODE: '1',
      HG_CONSOLE_RUNS: runs, HG_CONSOLE_STATE_ROOT: join(home, 'console'), HG_CUSTOMIZATION_SOCKET: socket,
      HG_CUSTOMIZATION_BODY_BYTES: String(bench.app.initialConfig.bodyLimit) },
  })
  const closed = once(server, 'close')
  try {
    const lines = createInterface({ input: server.stdout })
    const { value: banner } = await lines[Symbol.asyncIterator]().next()
    const origin = banner?.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    assert.ok(origin)
    const { chromium, executable } = browserInstallation()
    const browser = await chromium.launch({
      executablePath: executable, headless: true, chromiumSandbox: true,
      env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    })
    try {
      const page = await browser.newPage({
        serviceWorkers: 'block', acceptDownloads: true, locale: 'zh-CN', viewport: { width: 960, height: 600 },
      })
      const locator = (selector: string) => page.locator(selector) as ReturnType<typeof page.locator> & {
        fill(value: string): Promise<void>
        waitFor(): Promise<void>
        setInputFiles(file: { name: string; buffer: Buffer; mimeType: string }): Promise<void>
      }
      const downloads = page as typeof page & {
        waitForEvent(event: 'download'): Promise<{ suggestedFilename(): string; path(): Promise<string> }>
      }
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      assert.ok((await page.goto(origin + '/domain.html?run=' + bench.id))?.ok())
      await locator('text="交付" >> nth=-1').click()
      await locator('#tryout-open').click()
      await locator('#tryout-prompt').fill('请在模拟页面查看备货状态，并根据 orders.json 生成拣货单。')
      await locator('#tryout-upload').setInputFiles({ name: 'orders.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify([{ order: '0012', ready: true }, { order: '0044', ready: false }])) })
      await locator('#tryout-outputs').fill('picks.json\nsnapshot.json')
      await locator('#tryout-import > summary').click()
      await locator('#tryout-json').fill(JSON.stringify({
        browser: { title: '备货进度', intro: '查看仓库' },
        initial: '待查询',
        routes: [{ method: 'GET', path: '/lookup', label: '查看今日库存', response: '仓库已备齐', from: '待查询', to: '已查询' }],
      }))
      await locator('#tryout-apply').click()
      await locator('#tryout-start:enabled').waitFor()
      assert.match((await locator('#tryout-notice').allTextContents()).join(''), /可能转发/)
      // Simulate a settings edit in another tab, keeping the test endpoint
      // on loopback. The first submit must preserve the form and stop here.
      bench.runtime.actor = { ...bench.runtime.actor, apiKey: 'rotated-synthetic-loopback-key' }
      await locator('#tryout-start').click()
      await locator('#tryout-error:has-text("答题配置已更改")').waitFor()
      assert.equal(bench.requests.length, 0)
      await locator('#tryout-start').click()
      await locator('#tryout-result[data-state=completed]').waitFor()
      assert.deepEqual(await locator('#tryout-output').allTextContents(), [answer])
      assert.deepEqual(await locator('#tryout-output img').allTextContents(), [])
      await locator('#tryout-audit[data-coverage=complete]').waitFor()
      await locator('#tryout-audit-details:not([open]) > summary').click()
      const outcomes = async (outcome: string) => locator('#tryout-operations li[data-outcome=' + outcome + ']').allTextContents()
      assert.equal((await outcomes('observed')).length, 1)
      assert.match((await outcomes('written')).join(''), /查看今日库存/)
      assert.match((await outcomes('rejected')).join(''), /409/)
      assert.equal((await locator('#tryout-operations li').allTextContents()).length, 3)
      assert.match((await locator('#tryout-final-state').allTextContents()).join(''), /已查询/)
      assert.match((await locator('#tryout-observations').allTextContents()).join(''), /1/)
      assert.doesNotMatch(bench.requests[0].payload, /private-validation-case|old-attachment|old-service|查看今日库存|仓库已备齐/)
      assert.match(bench.requests[1].payload, /查看今日库存/)
      for (const output of ['picks.json', 'snapshot.json']) {
        const download = downloads.waitForEvent('download')
        await locator('#tryout-files a[download]:has-text("' + output + '")').click()
        const saved = await download
        assert.equal(saved.suggestedFilename(), output)
        const bytes = await readFile(await saved.path(), 'utf8')
        if (output === 'picks.json') assert.deepEqual(JSON.parse(bytes), ['0012'])
        else assert.match(bytes, /仓库已备齐/)
      }
      await locator('#tryout-result:has-text("取回文件清单仅用于收集文件")').waitFor()
      assert.doesNotMatch(bench.requests[0].payload, /snapshot\.json/)
      await locator('#tryout-task-tab').click()
      await locator('#tryout-start').click()
      await Promise.race([started.promise, locator('#tryout-result[data-state=failed]').waitFor()])
      assert.equal(bench.requests.length, 5)
      await locator('#tryout-cancel').click()
      await locator('#tryout-result[data-state=interrupted]').waitFor()
      await locator('#tryout-audit[data-coverage=partial]').waitFor()
      assert.equal((await outcomes('written')).length, 1)
      assert.equal((await outcomes('rejected')).length, 0)
      assert.doesNotMatch((await locator('#tryout-audit').allTextContents()).join(''), /仓库已备齐|查看今日库存/)
      assert.deepEqual(await locator('#tryout-files a').allTextContents(), [])

      // A new visit does not inherit simulation settings from history.
      await page.goto(origin + '/domain.html?run=' + bench.id)
      await locator('text="交付" >> nth=-1').click()
      await locator('#tryout-open').click()
      await locator('#tryout-task-tab').click()
      await locator('#tryout-prompt').fill('请按约好的格式提交。')
      await locator('#tryout-outputs').fill('assist-name.json')
      await locator('#tryout-share-paths').click()
      await locator('#tryout-start').click()
      await locator('#tryout-result[data-state=completed]:has-text("独立任务")').waitFor()
      assert.match(bench.requests[5].payload, /assist-name\.json/)
      assert.doesNotMatch(bench.requests[5].payload, /备货进度|查看今日库存|snapshot\.json/)
      assert.deepEqual(await locator('#tryout-audit').allTextContents(), [])
      await locator('#tryout-result:has-text("已将取回文件清单附在请求中")').waitFor()
    } finally {
      await browser.close()
    }
  } finally {
    server.kill()
    await closed
  }
})
