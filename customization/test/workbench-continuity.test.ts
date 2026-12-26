import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { unzipSync } from 'fflate'
import { answerAdapters } from '../src/answer-adapters.ts'
import type { ChatInput } from '../src/chat-actor.ts'
import { browserInstallation } from '../src/environments/browser.ts'
import { nativeWorkbench } from '../src/native-workbench.ts'
import { workbenchTurn } from '../src/workbench-turn.ts'

const options = { skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium', timeout: 60_000 }
const filename = 'orders.txt'
type Message = { prompt: string; threadId?: string; operationId: string; revision: string }
type Receipt = { threadId: string; turnId: string }

// Exercise the real workbench, HTTP routes, project snapshots and conversation
// store. Only the final adapter is replaced. It records the bytes it received.
async function fixture(t: TestContext, produce?: (staging: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'hg-continuity-'))
  const project = join(dir, 'project')
  mkdirSync(project, { mode: 0o700 })
  mkdirSync(join(dir, 'files', 'initial'), { recursive: true, mode: 0o700 })
  const calls: { prompt: string; file?: string; history: string[] }[] = []
  t.mock.method(answerAdapters.pi, 'answer', async (input: ChatInput) => {
    const { inputs, staging, history } = input[workbenchTurn]!
    const path = join(inputs, filename)
    calls.push({ prompt: input.prompt, file: existsSync(path) ? readFileSync(path, 'utf8') : undefined,
      history: history.map(turn => turn.output) })
    cpSync(inputs, staging, { recursive: true })
    produce?.(staging)
    return { output: '离线回复 ' + calls.length }
  })

  const ready = Promise.withResolvers<string>()
  const stop = new AbortController()
  const running = nativeWorkbench({
    dir, project, harness: 'pi', harnessVersion: 'fixture', bin: '', launcher: '', skills: [], sha256: 'a'.repeat(64),
    model: { model: 'fixture', baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-test', wireApi: 'openai-completions' },
    recheck() {},
  }, '/' + randomUUID() + '/', stop.signal, ready.resolve)
  running.catch(ready.reject)
  let closeBrowser: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await closeBrowser?.() } finally {
      stop.abort()
      try { await running } finally { rmSync(dir, { recursive: true, force: true }) }
    }
  })
  const url = await ready.promise
  const replay = (message: Message) => fetch(url + 'api/send', {
    method: 'POST', headers: { Origin: new URL(url).origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  })
  const state = async () => (await fetch(url + 'api/state')).json()
  const { chromium, executable } = browserInstallation()
  const browser = await chromium.launch({
    executablePath: executable, headless: true, chromiumSandbox: true,
    env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })
  closeBrowser = () => browser.close()

  async function open() {
    const page = await browser.newPage({ serviceWorkers: 'block', locale: 'zh-CN' })
    // Keep Playwright optional. Only this test needs dialogs and dropped responses.
    const tab = page as typeof page & {
      setDefaultTimeout(ms: number): void
      reload(): Promise<unknown>
      evaluate(script: string): Promise<unknown>
      on(name: 'dialog', listener: (dialog: { message(): string; accept(): Promise<void>; dismiss(): Promise<void> }) => void): void
      waitForEvent(name: 'requestfailed', options: { predicate: (req: { url(): string }) => boolean }): Promise<unknown>
      waitForEvent(name: 'download'): Promise<{ suggestedFilename(): string; path(): Promise<string> }>
    }
    tab.setDefaultTimeout(12_000)
    const el = (selector: string) => tab.locator(selector) as ReturnType<typeof tab.locator> & {
      waitFor(): Promise<void>
      fill(value: string): Promise<void>
      inputValue(): Promise<string>
      setInputFiles(file: { name: string; mimeType: string; buffer: Buffer }): Promise<void>
    }
    const sends: Message[] = []
    const lookups: unknown[] = []
    const receipts: Receipt[] = []
    const dialogs: string[] = []
    const control = {
      accept: false, loseRequest: false, loseReceipt: false, loseLookup: false,
      loseSelection: false, loseState: false, loseHistory: false,
    }
    tab.on('dialog', async dialog => {
      dialogs.push(dialog.message())
      if (control.accept) await dialog.accept()
      else await dialog.dismiss()
    })
    await tab.route('**/*', async route => {
      const request = route.request() as ReturnType<typeof route.request> & { postDataJSON(): Message }
      if (!request.url().startsWith(url)) return route.abort()
      if (control.loseSelection && request.url() === url + 'api/select-files') {
        control.loseSelection = false
        return route.abort()
      }
      if (control.loseState && request.url().startsWith(url + 'api/state')) {
        control.loseState = false
        return route.abort()
      }
      if (control.loseHistory && request.url().startsWith(url + 'api/history?')) {
        control.loseHistory = false
        return route.abort()
      }
      if (request.url() === url + 'api/send') {
        sends.push(request.postDataJSON())
        if (control.loseRequest) {
          control.loseRequest = false
          return route.abort()
        }
        if (control.loseReceipt) {
          control.loseReceipt = false
          const forwarded = route as typeof route & {
            fetch(options: object): Promise<{ json(): Promise<Receipt>; dispose(): Promise<void> }>
          }
          const reply = await forwarded.fetch({ maxRedirects: 0, maxRetries: 0 })
          receipts.push(await reply.json())
          await reply.dispose()
          return route.abort()
        }
      }
      if (request.url() === url + 'api/resolve-send') {
        lookups.push(request.postDataJSON())
        if (control.loseLookup) {
          control.loseLookup = false
          return route.abort()
        }
      }
      return route.continue()
    })
    assert.ok((await tab.goto(url))?.ok())
    await el('#pick:enabled').waitFor()
    const input = el('#prompt')
    const upload = async (data: string) => {
      await el('#upload').setInputFiles({ name: filename, mimeType: 'text/plain', buffer: Buffer.from(data) })
      await el('#send:enabled').waitFor()
      assert.match(await input.inputValue(), /\/work\/orders\.txt/)
    }
    const send = async (text?: string) => {
      if (text !== undefined) await input.fill(text)
      await el('#send:enabled').click()
    }
    return { tab, el, input, control, sends, lookups, receipts, dialogs, upload, send }
  }
  return { open, calls, replay, state }
}

test('turn selection spans pages, survives a failed download and resets on cancel, disconnect and clear', options, async t => {
  const { open } = await fixture(t, dir => {
    for (const name of ['A', 'Z']) {
      mkdirSync(join(dir, name))
      writeFileSync(join(dir, name, 'summary.txt'), name)
    }
    for (let i = 0; i < 50; i++) writeFileSync(join(dir, 'B-' + i + '.txt'), 'draft')
  })
  const { tab, el, control, send } = await open()
  const first = '#history-list li:has-text("A/summary.txt") input'
  const last = '#history-list li:has-text("Z/summary.txt") input'
  async function select() {
    await el('#turns .turn-files').click()
    await el('#history-select').click()
    await el('#history-selected:disabled').waitFor()
    await el(first).click()
  }
  async function download(names: string[]) {
    const next = tab.waitForEvent('download')
    await el('#history-selected:enabled').click()
    const file = await next
    assert.match(file.suggestedFilename(), new RegExp('^selected-' + names.length + '-[a-f0-9]{8}[.]zip$'))
    const files = unzipSync(readFileSync(await file.path()))
    assert.deepEqual(Object.keys(files), names.map(name => name + '/summary.txt'))
    for (const name of names) assert.equal(Buffer.from(files[name + '/summary.txt']).toString(), name)
  }

  await send('生成文件')
  await el('#turns .completed').waitFor()
  await select()
  control.loseHistory = true
  await el('#history-next').click()
  await el('#history-status button').click()
  await el(last).click()
  await el('#history-prev').click()
  await el(first + ':checked').waitFor()
  control.loseSelection = true
  await el('#history-selected').click()
  await el('#history-status:has-text("下载未开始")').waitFor()
  await download(['A', 'Z'])
  await el(first).click()
  await download(['Z'])
  await el('#history-cancel').click()
  await el('#history-archive').waitFor()
  await el('#history-select').click()
  await el('#history-selected:disabled').waitFor()
  await el(first).click()
  control.loseState = true
  await el('#retry').click()
  await select()
  const other = await open()
  other.control.accept = true
  await other.el('#files-button').click()
  await other.el('#history-button').click()
  await other.el('#clear-history').click()
  await el('#turns .version-summary:has-text("没有可用的文件版本")').waitFor()
  assert.equal(await tab.evaluate('document.querySelector("#history-dialog").open'), false)
})

test('a draft requires confirmation before sending a same-name replacement from another tab', options, async t => {
  const { open, calls, state, replay } = await fixture(t)
  const a = await open()
  await a.upload('DAY-1')
  await a.send()
  await a.el('#turns .completed').waitFor()
  assert.equal(calls[0].file, 'DAY-1')
  await a.el('#files-button').click()
  await a.el('#files-list li:has-text("orders.txt") button:has-text("引用")').click()
  const draft = await a.input.inputValue() + '请汇总这批订单。'
  assert.match(draft, /\/work\/orders\.txt/)
  await a.input.fill(draft)
  const before = await state()
  const b = await open()
  await b.el('#new').click()
  await b.el('#welcome').waitFor()
  b.control.accept = true
  await b.upload('DAY-2')
  assert.equal(b.dialogs.length, 1)
  assert.match(b.dialogs[0], /替换.*orders\.txt/)
  await a.el('#draft-change').waitFor()
  // A stored draft must retain the revision it had when it was written.
  await a.el('#new').click()
  await a.el('#welcome').waitFor()
  await a.el('#threads button').click()
  await a.el('#draft-change').waitFor()
  const after = await state()
  assert.notEqual(after.revision, before.revision)
  // Also exercise the server-side guard for a send that beats the next poll.
  assert.equal((await replay({ operationId: randomUUID(), threadId: before.thread.id,
    prompt: draft, revision: before.revision })).status, 409)
  await a.send()
  assert.match(a.dialogs[0], /项目文件.*发送/s)
  await a.el('#draft-change').waitFor()
  assert.equal(await a.input.inputValue(), draft)
  assert.equal(a.sends.length, 1)
  assert.equal(calls.length, 1)
  a.control.accept = true
  await a.send()
  await a.el('#turns .completed:has-text("离线回复 2")').waitFor()
  assert.equal(a.dialogs.length, 2)
  assert.equal(a.sends.length, 2)
  assert.equal(a.sends[1].revision, after.revision)
  assert.deepEqual(calls.slice(1), [{ prompt: draft, file: 'DAY-2', history: ['离线回复 1'] }])
})

test('lost send receipts locate exact turns despite matching history, reload and delayed replays', options, async t => {
  const { open, calls, state, replay } = await fixture(t)
  const { tab, el, input, send, sends, control, receipts, lookups } = await open()
  const prompt = '核对今日订单。'
  await send(prompt)
  await el('#turns .completed').waitFor()
  const old = (await state()).thread.id
  await el('#new').click()
  await el('#welcome').waitFor()

  // Lose the new conversation receipt and its first delivery lookup.
  control.loseReceipt = control.loseLookup = true
  const lost = tab.waitForEvent('requestfailed', { predicate: req => req.url().endsWith('/api/resolve-send') })
  await send(prompt)
  await lost
  await el('#retry').waitFor()
  await el('#send:disabled').waitFor()
  assert.deepEqual(await tab.evaluate('history.state'), { thread: null, pending: sends[1].operationId })
  const first = receipts[0]
  assert.notEqual(first.threadId, old)

  // Put an identical title on each side of the target so neither selecting
  // the oldest match nor opening the most recent conversation will pass.
  const other = await open()
  await other.el('#new').click()
  await other.el('#welcome').waitFor()
  await other.send(prompt)
  await other.el('#turns .completed:has-text("离线回复 3")').waitFor()
  assert.notEqual((await state()).thread.id, first.threadId)
  await tab.reload()
  await el(`#turns article[data-turn="${first.turnId}"] .completed`).waitFor()
  assert.deepEqual(await el('#turns .completed').allTextContents(), ['离线回复 2'])
  assert.deepEqual(await tab.evaluate('history.state'), { thread: first.threadId })
  assert.equal(await input.inputValue(), '')
  assert.equal(calls.length, 3)
  assert.equal(sends.length, 2)
  assert.deepEqual(lookups.slice(0, 2), Array(2).fill({ operationId: sends[1].operationId }))

  // The same prompt again is a new user action. Drop only the acknowledgement.
  control.loseReceipt = true
  await send(prompt)
  await el('#feedback:has-text("已确认"), #feedback:has-text("已收到")').waitFor()
  const next = receipts[1]
  assert.equal(next.threadId, first.threadId)
  assert.notEqual(next.turnId, first.turnId)
  await el(`#turns article[data-turn="${next.turnId}"] .completed`).waitFor()
  assert.equal(await input.inputValue(), '')
  assert.equal(sends.length, 3)
  assert.equal(sends[2].threadId, first.threadId)
  assert.notEqual(sends[1].operationId, sends[2].operationId)
  assert.deepEqual(lookups.at(-1), { operationId: sends[2].operationId })
  for (const [index, receipt] of receipts.entries()) {
    const request = sends[index + 1]
    const response = await replay(request)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), receipt)
    assert.equal((await replay({ ...request, prompt: '不同的消息' })).status, 409)
  }
  assert.deepEqual(calls.map(call => call.history), [[], [], [], ['离线回复 2']])
  const current = await state()
  assert.equal(current.threads.length, 3)
  assert.deepEqual(current.thread.turns.map((turn: { id: string }) => turn.id), [first.turnId, next.turnId])

  // No request arrived. Resolve the old identifier before an intentional retry.
  control.loseRequest = true
  const draft = '这条消息没有送达。'
  await send(draft)
  await el('#feedback:has-text("未收到")').waitFor()
  assert.equal(await input.inputValue(), draft)
  assert.deepEqual(lookups.at(-1), { operationId: sends[3].operationId })
  assert.equal((await replay(sends[3])).status, 409)
  assert.equal(calls.length, 4)
  await send()
  await el('#turns .completed:has-text("离线回复 5")').waitFor()
  assert.notEqual(sends[3].operationId, sends[4].operationId)
  assert.equal(calls.length, 5)
  assert.equal(calls[4].prompt, draft)
})
