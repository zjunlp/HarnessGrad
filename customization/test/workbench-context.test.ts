import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { usageMeter } from '../src/actor-stream.ts'
import { browserInstallation } from '../src/environments/browser.ts'
import { rejectedWorkbenchRequest, workbenchLimit } from '../src/workbench-context.ts'
import { nativeFixture } from './native-fixture.ts'
import { reply } from './responses-fixture.ts'
import { chatReply, nativeWorkbench } from './workbench-live.ts'

test('context diagnostics require a provider error and never retain the response text', async () => {
  const context = "This model's maximum context length is 1024 tokens. private-data"
  const reject = (status: number, message: string) => rejectedWorkbenchRequest(
    new Response(JSON.stringify({ error: { message } }), { status }))
  const error = await reject(400, context)
  assert.match(error!.message, /上下文不足/)
  assert.doesNotMatch(error!.message, /private-data|1024/)
  assert.match((await reject(413, context))!.message, /过大的请求/)
  assert.equal(await reject(400, 'invalid tool'), undefined)
  assert.equal(await reject(403, context), undefined)
  assert.equal(await reject(422, context + 'x'.repeat(40000)), undefined)
  assert.match((await rejectedWorkbenchRequest(Response.json({ code: 'context_window_exceeded' }, { status: 422 })))!.message,
    /上下文不足/)
  assert.match(workbenchLimit({ choices: [{ finish_reason: 'length' }] })!.message, /输出上限/)
  assert.match(workbenchLimit({ response: { incomplete_details: { reason: 'max_output_tokens' } } })!.message, /输出上限/)
  const meter = usageMeter('deepseek-harness', 'openai-responses')
  const errors: string[] = []
  const observe = meter.begin(event => {
    const reason = workbenchLimit(event)
    if (reason) errors.push(reason.message)
  })
  observe(Buffer.from('data: {"type":"response.output_text.delta","delta":"context_length_exceeded"}\n\n'))
  const failed = { type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: context } } }
  for (const b of Buffer.from('data: ' + JSON.stringify(failed) + '\n\n')) observe(Uint8Array.of(b))
  assert.deepEqual(errors, [error!.message])
  assert.equal(meter.summary(), undefined)
})

// Create a long journal without making hundreds of model calls. The latest
// completed turn owns the file snapshot, just like a real reopened project.
function seedJournal(home: string) {
  const root = join(home, 'workbenches')
  const dir = join(root, readdirSync(root)[0])
  const db = new DatabaseSync(join(dir, 'history.sqlite'))
  const thread = randomUUID()
  const history = Array.from({ length: 110 }, (_, i) => ({
    prompt: 'prior-' + i + '-' + '文'.repeat(650), output: 'answer-' + i,
  }))
  try {
    const insert = db.prepare('INSERT INTO turns(id,thread,startedAt,model,prompt,state,output) VALUES(?,?,1,?,?,?,?)')
    db.exec('BEGIN')
    let latest = ''
    for (const { prompt, output } of history) {
      latest = randomUUID()
      insert.run(latest, thread, 'fixture', prompt, 'completed', output)
    }
    for (let i = 0; i < 100; ++i)
      insert.run(randomUUID(), thread, 'fixture', 'discard-' + i, i % 2 ? 'running' : 'failed', null)
    db.exec('COMMIT')
    renameSync(join(dir, 'files/initial'), join(dir, 'files', latest))
  } finally {
    db.close()
  }
  return { history, thread }
}

for (const [harness, wire] of [
  ['pi', 'openai-completions'], ['opencode', 'openai-completions'],
  ['deepseek-harness', 'openai-completions'], ['deepseek-harness', 'openai-responses'],
] as const) {
  test(harness + ' ' + wire + ' sends long text intact and recovers a context rejection in a new browser thread', {
    skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? nativeFixture(harness).skip : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
    timeout: 120_000,
  }, async t => {
    const bench = await nativeWorkbench(t, harness, (res, index) => {
      if (index === 2) {
        const error = { code: 'context_length_exceeded', message: 'private-provider-message' }
        if (wire === 'openai-responses') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.end('data: ' + JSON.stringify({ type: 'response.failed', response: { status: 'failed', error } }) + '\n\n')
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error }))
        }
      } else if (wire === 'openai-responses') reply(res, bench.run.actor, index, 'ok')
      else chatReply(res, index)
    }, wire)
    await bench.open()
    await bench.stop()
    const { history, thread } = seedJournal(bench.home)
    const url = await bench.open()
    const { chromium, executable } = browserInstallation()
    const browser = await chromium.launch({
      executablePath: executable, headless: true, chromiumSandbox: true,
      env: { HOME: bench.home, TMPDIR: bench.home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    })
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' })
      const locate = (selector: string) => page.locator(selector) as ReturnType<typeof page.locator> & {
        fill(value: string): Promise<void>
        inputValue(): Promise<string>
        waitFor(): Promise<void>
        setInputFiles(file: { name: string; buffer: Buffer; mimeType: string }): Promise<void>
      }
      let submissions = 0
      await page.route('**/*', route => {
        if (!route.request().url().startsWith(url.href)) return route.abort()
        if (route.request().url().endsWith('/api/send')) submissions++
        return route.continue()
      })
      assert.ok((await page.goto(url.href))?.ok())
      await locate('#older:enabled').click()
      await locate('#turns .prompt:has-text("discard-60")').waitFor()
      await locate('#context:has-text("110 轮")').waitFor()
      const input = locate('#prompt')
      await locate('#upload').setInputFiles({ name: 'before.txt', mimeType: 'text/plain', buffer: Buffer.from('stable') })
      await locate('#send:enabled').waitFor()
      assert.match(await input.inputValue(), /before.txt/)
      const huge = '"'.repeat(131072)
      await input.fill(huge)
      await locate('#size:has-text("256 KiB")').waitFor()
      await locate('#send:disabled').waitFor()
      assert.ok((await input.inputValue()) === huge)
      assert.equal(submissions, 0)
      const oversize = await fetch(new URL('api/send', url), {
        method: 'POST', signal: t.signal, headers: { Origin: url.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: huge, threadId: thread }),
      })
      assert.equal(oversize.status, 413)
      assert.match((await oversize.json()).message, /256 KiB/)
      const long = '    begin-' + '资料😀'.repeat(24000) + '-end   '
      await input.fill(long)
      assert.ok((await input.inputValue()) === long)
      await locate('#send:enabled').click()
      await locate('#turns article:last-child .completed').waitFor()
      const first = JSON.parse(bench.requests[0].payload)
      const messages = first.messages ?? first.input
      for (const { prompt, output } of history) {
        assert.ok(messages.some((m: { content: unknown }) => m.content === prompt))
        assert.ok(messages.some((m: { content: unknown }) => m.content === output))
      }
      assert.ok(bench.requests[0].payload.includes(long))
      assert.ok(!bench.requests[0].payload.includes('discard-'))
      const retry = '保留这条消息和 /work/before.txt。'
      await input.fill(retry)
      await locate('#send').click()
      await locate('#turns article:last-child .failed:has-text("上下文不足")').waitFor()
      await locate('#context:has-text("111 轮")').waitFor()
      assert.ok(bench.requests[1].payload.includes(long))
      assert.ok(!(await locate('body').allTextContents()).join('').includes('private-provider-message'))
      assert.equal(bench.requests.length, 2)
      await page.goto(url.href)
      await locate('#turns article:last-child .reuse').waitFor()
      await input.fill('暂不发送')
      await locate('#turns article:last-child .reuse').click()
      await locate('#welcome').waitFor()
      assert.equal(await input.inputValue(), retry)
      assert.equal(submissions, 2)
      await locate('#files-button').click()
      await locate('#files-list li:has-text("before.txt")').waitFor()
      await locate('dialog [aria-label="关闭"]').click()
      await locate('#send').click()
      await locate('#turns article:last-child .completed').waitFor()
      assert.equal(submissions, 3)
      assert.equal(bench.requests.length, 3)
      assert.ok(bench.requests[2].payload.includes(retry))
      assert.ok(!bench.requests[2].payload.includes(long) && !bench.requests[2].payload.includes('prior-0-'))
      await locate('#threads button:has-text("prior-0-")').click()
      await locate('#turns article:last-child .reuse').waitFor()
      assert.equal(await input.inputValue(), '暂不发送')
      await locate('#new-draft').click()
      await locate('#welcome').waitFor()
      assert.equal(await input.inputValue(), '暂不发送')
      assert.equal(submissions, 3)
    } finally {
      await browser.close()
    }
  })
}
