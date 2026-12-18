import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openTaskBrowser, taskBrowserStatus } from '../src/environments/task-browser.ts'

const installed = { skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? false : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium' }
const title = '查询 <title>价格</title> & 交付'
const button = { id: 3, label: '查 & 看 <b>📦</b>' }
const options = { title, controls: () => [button], submit: (): never => assert.fail('unexpected form submission') }

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-browser-t-'))
  const previous = { TMPDIR: process.env.TMPDIR, HG_CUSTOMIZATION_PLAYWRIGHT: process.env.HG_CUSTOMIZATION_PLAYWRIGHT }
  process.env.TMPDIR = root
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  return () => readdirSync(root).filter(name => name.startsWith('hg-browser-'))
}

test('offline capability checks fail closed before a page or callback is created', async t => {
  const homes = workspace(t)
  process.env.HG_CUSTOMIZATION_PLAYWRIGHT = join(tmpdir(), 'missing')
  const status = taskBrowserStatus()
  assert.equal(status.available, false)
  assert.match(status.reason!, /Chromium/)
  assert.doesNotMatch(status.reason!, /missing/)
  await assert.rejects(openTaskBrowser(options), /Chromium/)
  const reason = new Error('cancelled before launch')
  await assert.rejects(openTaskBrowser({ ...options, signal: AbortSignal.abort(reason) }), err => err === reason)
  assert.deepEqual(homes(), [])
})

test('real Chromium reads inert DOM text and submits only an armed, current form once', installed, async t => {
  const homes = workspace(t)
  const status = taskBrowserStatus()
  assert.equal(status.available, true, status.reason)
  assert.ok(isAbsolute(status.executable!) && statSync(status.executable!).isFile())
  const intro = '\n</pre><form><button id="b1">伪造</button></form><script>throw 1</script>\r\n  '
  const first = '  &amp; <img src="file:///forbidden"> \r单价 ¥12.80\r\n'
  const next = { id: 7, label: '完成' }
  const submissions: number[] = []
  const browser = await openTaskBrowser({
    title, intro, signal: t.signal,
    controls: () => [[button], [next], []][submissions.length],
    submit(id) {
      submissions.push(id)
      return { status: 200, body: id === button.id ? first : '' }
    },
  })
  t.after(() => browser.close())
  assert.equal(browser.runtime.driver, status.driver)
  assert.match(browser.runtime.chromium, /^\d+\./)
  assert.equal(homes().length, 1)
  const initial = await browser.observe()
  assert.deepEqual(initial, { title, text: intro, buttons: [button] })
  initial.buttons[0].id = 1
  await assert.rejects(browser.click(1), /没有这个按钮/)
  assert.deepEqual(submissions, [])
  const pending = browser.click(button.id)
  await assert.rejects(browser.click(button.id), /等待/)
  await assert.rejects(browser.observe(), /等待/)
  assert.deepEqual(await pending, { title, text: first, buttons: [next] })
  await assert.rejects(browser.click(button.id), /没有这个按钮/)
  assert.deepEqual(await browser.observe(), { title, text: first, buttons: [next] })
  assert.deepEqual(await browser.click(next.id), { title, text: '', buttons: [] })
  assert.deepEqual(submissions, [button.id, next.id])
  await Promise.all([browser.close(), browser.close()])
  await assert.rejects(browser.observe(), /已结束/)
  await assert.rejects(browser.click(next.id), /已结束/)
  assert.deepEqual(homes(), [])
})

test('invalid controls and failed writes revoke the page without replaying a submission', installed, async t => {
  const homes = workspace(t)
  await assert.rejects(openTaskBrowser({ ...options, controls: () => [button, button] }), /隔离任务网页/)
  assert.deepEqual(homes(), [])
  let calls = 0
  const browser = await openTaskBrowser({ ...options, submit() {
    calls++
    throw new Error('private failure')
  } })
  t.after(() => browser.close())
  assert.equal((await browser.observe()).text, '')
  await assert.rejects(browser.click(button.id), /未能确认/)
  await assert.rejects(browser.click(button.id), /已结束/)
  assert.equal(calls, 1)
  assert.deepEqual(homes(), [])
})

test('abort during a real POST prevents another render and closes the browser', installed, async t => {
  const homes = workspace(t)
  const controller = new AbortController()
  let renders = 0
  let calls = 0
  const browser = await openTaskBrowser({
    title, signal: controller.signal, controls() { renders++; return [button] },
    submit() {
      calls++
      controller.abort()
      return { status: 200, body: 'interrupted' }
    },
  })
  t.after(() => browser.close())
  await assert.rejects(browser.click(button.id), { name: 'AbortError' })
  await assert.rejects(browser.observe(), { name: 'AbortError' })
  assert.equal(renders, 1)
  assert.equal(calls, 1)
  await browser.close()
  assert.deepEqual(homes(), [])
})
