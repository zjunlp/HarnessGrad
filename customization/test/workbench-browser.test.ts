import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { unzipSync } from 'fflate'
import { browserInstallation } from '../src/environments/browser.ts'
import { harnessName } from '../src/harness.ts'
import { nativeFixture } from './native-fixture.ts'
import { chatReply, nativeWorkbench } from './workbench-live.ts'

for (const harness of ['pi', 'opencode', 'deepseek-harness'] as const)
  test(harnessName(harness) + ' browser session downloads native output and resumes after interruption', {
    skip: process.env.HG_CUSTOMIZATION_PLAYWRIGHT ? nativeFixture(harness).skip : 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
    timeout: 90_000,
  }, async t => {
    const answer = '已完成 <img src="untrusted">。'
    const started = Promise.withResolvers<void>()
    const workbench = await nativeWorkbench(t, harness, (res, index) => {
      if (index === 3) return started.resolve() // hold the continuation until interrupted in the browser
      const name = harness === 'opencode' ? 'shell' : 'bash'
      const tool = { name, args: { description: '生成报告', command: 'python3 .agents/skills/binary-receipt/scripts/report.py' } }
      chatReply(res, index, index === 1 ? tool : undefined, index === 2 ? answer : '新的会话。')
    })
    workbench.run.id = '123abcd0-b4ef-4a66-a6c4-e3b2cc7fb576'
    let url = await workbench.open()
    const { chromium, executable } = browserInstallation()
    const browser = await chromium.launch({
      executablePath: executable, headless: true, chromiumSandbox: true,
      env: { HOME: workbench.home, TMPDIR: workbench.home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    })
    try {
      const page = await browser.newPage({ serviceWorkers: 'block', acceptDownloads: true })
      // Keep the optional UI driver out of production dependencies.
      const locator = (selector: string) => page.locator(selector) as ReturnType<typeof page.locator> & {
        fill(value: string): Promise<void>
        waitFor(): Promise<void>
        inputValue(): Promise<string>
        setInputFiles(file: { name: string; buffer: Buffer; mimeType: string }): Promise<void>
      }
      const browserPage = page as typeof page & {
        reload(): Promise<unknown>
        once(event: 'dialog', callback: (dialog: { accept(): Promise<void> }) => void): void
        waitForEvent(event: 'download'): Promise<{ suggestedFilename(): string; path(): Promise<string> }>
      }
      await page.route('**/*', route => route.request().url().startsWith(url.href) ? route.continue() : route.abort())
      assert.ok((await page.goto(url.href))?.ok())
      await locator('#welcome').waitFor()
      assert.deepEqual(await locator('#harness').allTextContents(), [harnessName(harness) + ' ' + workbench.run.harnessVersion])
      assert.deepEqual(await locator('#run-ref').allTextContents(), ['#123abcd'])
      assert.equal(workbench.requests.length, 0)

      const input = locator('#prompt')
      const bytes = Buffer.of(0, 127, 255, 1)
      const report = Buffer.from(bytes).reverse()
      await locator('#upload').setInputFiles({ name: 'data.bin', mimeType: 'application/octet-stream', buffer: bytes })
      await locator('#send:enabled').waitFor()
      assert.match(await input.inputValue(), /\/work\/data\.bin/)
      await input.fill('按编号 HU94 生成报告。' + await input.inputValue())
      await locator('#send').click()
      await locator('#turns .completed').waitFor()
      assert.deepEqual(await locator('#turns .completed').allTextContents(), [answer])
      assert.match((await locator('.version-summary').allTextContents()).join(''), /新增 1.*内容未变 1/)
      const summary = locator('#turns .execution summary')
      assert.match((await summary.allTextContents()).join(''), /2 次模型请求.*1 次工具调用/)
      await summary.click()
      await locator('#turns .execution tbody').waitFor()
      assert.deepEqual(await locator('#turns .execution tbody td').allTextContents(), ['1', '0', '0'])
      assert.match((await locator('#turns .execution tbody th').allTextContents()).join(''), /Python/)
      const details = locator('#turns .execution')
      const savedDetails = await details.allTextContents()
      assert.doesNotMatch(savedDetails.join(''), /report\.py|\.bin|private-|terminal output|\.agents/)
      assert.deepEqual(await locator('#turns img').allTextContents(), [])
      assert.doesNotMatch((await locator('body').allTextContents()).join(''), /private-|private terminal output/)
      await locator('#files-button').click()
      const download = browserPage.waitForEvent('download')
      await locator('#files-list li:has-text("报告.bin") button:has-text("下载")').click()
      const saved = await download
      assert.equal(saved.suggestedFilename(), '报告.bin')
      assert.deepEqual(await readFile(await saved.path()), report)
      assert.match((await locator('#usage').allTextContents()).join(''), /已用 8 B/)
      browserPage.once('dialog', dialog => void dialog.accept())
      await locator('#files-list li:has-text("报告.bin") button:has-text("删除")').click()
      await locator('#usage:has-text("已用 4 B")').waitFor()
      assert.doesNotMatch((await locator('#files-list').allTextContents()).join(''), /报告.bin/)
      await locator('dialog [aria-label="关闭"]').click()

      await input.fill('继续检查。')
      await locator('#send').click()
      await Promise.race([started.promise, locator('#turns .failed').waitFor()])
      assert.match(workbench.requests[2]?.payload ?? '', /HU94/)
      await browserPage.reload()
      await locator('#turns .running:has-text("答题模型请求 1")').waitFor()
      await locator('#turns article time:has-text("已用")').waitFor()
      assert.equal(workbench.requests.length, 3)
      await locator('#files-button:disabled').waitFor()
      await locator('#interrupt').click()
      await locator('#turns .interrupted').waitFor()
      const stopped = await details.allTextContents()
      assert.equal(stopped.length, 2)
      assert.equal(stopped[0], savedDetails[0])
      assert.match(stopped[1], /1 次模型请求.*底座记录不完整/)
      await workbench.stop()
      url = await workbench.open()
      assert.ok((await page.goto(url.href))?.ok())
      await locator('#turns .interrupted').waitFor()
      assert.deepEqual(await details.allTextContents(), stopped)
      assert.deepEqual(await locator('#turns .completed').allTextContents(), [answer])
      // The current project no longer has this nested file. The old turn's
      // download must survive deletion, interruption and service restart.
      await locator('#turns .turn-files').click()
      const zipped = browserPage.waitForEvent('download')
      await locator('#history-archive').click()
      const file = await zipped
      assert.match(file.suggestedFilename(), /^changes-[a-f0-9]{8}\.zip$/)
      const files = unzipSync(await readFile(await file.path()))
      assert.deepEqual(Object.keys(files), ['reports/报告.bin'])
      assert.deepEqual(Buffer.from(files['reports/报告.bin']), report)
      const old = browserPage.waitForEvent('download')
      await locator('#history-list li:has-text("reports/报告.bin") button.after').click()
      assert.deepEqual(await readFile(await (await old).path()), report)
      await locator('#history-close').click()
      browserPage.once('dialog', dialog => void dialog.accept())
      await locator('#upload').setInputFiles({ name: 'data.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('next') })
      await locator('#send:enabled').waitFor()
      await locator('#files-button').click()
      await locator('#history-button').click()
      await locator('#history-list li:first-child').waitFor()
      assert.deepEqual(await locator('#history-archive:visible').allTextContents(), [])
      const backup = browserPage.waitForEvent('download')
      await locator('#history-list li:has-text("替换前备份") button.before').click()
      assert.deepEqual(await readFile(await (await backup).path()), bytes)
      await locator('#history-close').click()
      await locator('#files-dialog [aria-label="关闭"]').click()
      await input.fill('')
      await locator('#new').click()
      await locator('#welcome').waitFor()
      await input.fill('开始一段新会话。')
      await locator('#send').click()
      await locator('#turns .completed').waitFor()
      assert.match((await locator('.version-summary').allTextContents()).join(''), /1 个文件内容未变/)
      await locator('#turns .turn-files').click()
      await locator('#history-list li').waitFor()
      assert.deepEqual(await locator('#history-archive:visible').allTextContents(), [])
      await locator('#history-close').click()
      assert.match(workbench.requests[3].payload, /开始一段新会话/)
      assert.doesNotMatch(workbench.requests[3].payload, /HU94|继续检查。/)
      assert.equal((await locator('#threads button').allTextContents()).length, 2)
      await locator('#threads button:has-text("生成报告")').click()
      await locator('#turns .interrupted').waitFor()
      // Reload the older thread, then a blank one, without returning to the newest conversation.
      await browserPage.reload()
      await locator('#turns .interrupted').waitFor()
      assert.deepEqual(await details.allTextContents(), stopped)
      assert.deepEqual(await locator('#turns .completed').allTextContents(), [answer])
      await locator('#new').click()
      await locator('#welcome').waitFor()
      await browserPage.reload()
      await locator('#welcome').waitFor()
      assert.deepEqual(await locator('#turns article').allTextContents(), [])
      assert.equal(workbench.requests.length, 4)
      assert.doesNotMatch(workbench.requests[0].payload, /123abcd/)
    } finally {
      await browser.close()
    }
  })
