import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Run } from '../contract.ts'
import { browserInstallation } from '../src/environments/browser.ts'

// Read the same live run as the CLI through the regular Python Console proxy.
// Bind a fresh port and use only the synthetic service's private socket.
export async function checkObservationConsole(home: string, socket: string, run: Run) {
  const runs = join(home, 'runs')
  await mkdir(runs)
  const server = spawn(process.env.HG_CUSTOMIZATION_PYTHON!, ['console/server.py', '--port', '0'], {
    cwd: new URL('../../', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', TMPDIR: home, PYTHONDONTWRITEBYTECODE: '1',
      HG_CONSOLE_RUNS: runs, HG_CONSOLE_STATE_ROOT: join(home, 'console'), HG_CUSTOMIZATION_SOCKET: socket },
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
      for (const [locale, width] of [['zh-CN', 360], ['en-US', 390], ['en-US', 1220]] as const) {
        const zh = locale === 'zh-CN'
        const page = await browser.newPage({
          serviceWorkers: 'block', acceptDownloads: true, locale, viewport: { width, height: 800 },
        })
        const client = page as typeof page & {
          waitForEvent(event: 'download'): Promise<{ suggestedFilename(): string; path(): Promise<string> }>
          evaluate<T>(fn: () => T): Promise<T>
        }
        await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        assert.ok((await page.goto(origin + '/domain.html?run=' + run.id))?.ok())
        if (zh) await page.locator('#hg-panel-overview button:has-text("公开观察")').click()
        else await page.locator('#hg-tab-experiments').click()
        const group = '#customization-observations'
        const locator = (selector: string) => page.locator(selector) as ReturnType<typeof page.locator> & {
          waitFor(): Promise<void>
        }
        const text = async (selector: string) => (await locator(selector).allTextContents()).join(' ')
        await locator(group).waitFor()
        const panel = await text(group)
        assert.match(panel, zh ? /公开观察/ : /Public observations/)
        assert.match(panel, zh ? /未评分/ : /Ungraded/)
        assert.match(panel, zh ? /不计入试用计划/ : /do not count toward the trial plan/)
        assert.equal((await locator(group + ' details[data-observation]').allTextContents()).length, 3)
        for (const [index, row] of run.publicObservations!.entries()) {
          const item = group + ' details[data-observation="' + (index + 1) + '"]'
          await locator(item + ' > summary').click()
          await locator(item + ' h3 >> nth=0').waitFor()
          const content = await text(item)
          assert.ok(content.includes(row.check.prompt))
          assert.match(content, row.candidateNo ? (zh ? /候选 1/ : /Candidate 1/) : (zh ? /起始版/ : /Baseline/))
          const summary = await text(item + ' > summary')
          assert.match(summary, zh ? /已执行/ : /Ran/)
          assert.match(summary, zh ? /原次用时 \d/ : /Original runtime \d/)
          assert.doesNotMatch(summary, /通过|\bPassed\b/)
          assert.equal((zh ? /复用 ×1/ : /Reused ×1/).test(summary), index === 0)
          const answer = row.candidate ?? row.original!
          await locator(item + ' >> text="' + answer.output + '"').waitFor()
          const execution = row.executionIds![row.candidateNo ? 'candidate' : 'original']!
          await locator(item + ' details > summary:has-text("' + (zh ? '答题执行' : 'Answer execution') + '")').click()
          await locator(item + ' code:text-is("' + execution + '")').waitFor()
          if (answer.artifacts) {
            await locator(item + ' code:text-is("artifacts/result.txt")').waitFor()
            await locator(item + ' [data-files="task"] summary').click()
            assert.deepEqual(await locator(item + ' [data-files="task"] pre').allTextContents(),
              [row.check.fileTask!.inputs['orders.txt']])
            const download = client.waitForEvent('download')
            await locator(item + ' [data-files="artifacts"] [data-download="result.txt"]').click()
            const saved = await download
            assert.equal(saved.suggestedFilename(), 'result.txt')
            assert.equal(await readFile(await saved.path(), 'utf8'), answer.artifacts['result.txt'])
          }
        }
        assert.doesNotMatch(await text(group), /FORMAL-EXPECTED|local-actor|local-planner/)
        assert.deepEqual(await locator(group + ' img').allTextContents(), [])
        assert.ok(await client.evaluate(() => {
          const panel = document.querySelector('#customization-observations')!
          return document.documentElement.scrollWidth <= window.innerWidth && panel.scrollWidth <= panel.clientWidth
        }))
      }
    } finally {
      await browser.close()
    }
  } finally {
    server.kill()
    await closed
  }
}
