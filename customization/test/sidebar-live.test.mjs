// Explicit opt-in: this opens a native Codex installation and a temporary Blender desktop.
// All model responses and ocean measurements are deterministic local fixtures.
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { registerWorkbench } from '../src/workbench.ts'
import { test } from 'node:test'
import { writeFileSync, mkdirSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { nativeWorkbench } from './workbench-live.ts'
import { reply } from './responses-fixture.ts'
import { sidebarCatalog, sidebarRoot } from '../src/sidebar-registry.ts'
import { browserInstallation } from '../src/environments/browser.ts'

for (const id of ['cadcraft', 'blender', 'coastal-observatory'])
  test(
    id + ' receives live Codex tool calls',
    {
      timeout: 90000,
      skip: !process.env.HG_TEST_SIDEBARS,
    },
    async (t) => {
      const cad = id === 'cadcraft',
        ocean = id === 'coastal-observatory'
      const tool = cad ? 'cadcraft_inspect_drawing' : ocean ? 'ocean_inspect' : 'blender_inspect_scene'
      const inspect = { name: tool, args: cad ? { scope: 'drawing' } : {} }
      const results = []
      const bench = await nativeWorkbench(
        t,
        'codex',
        (res, n) => {
          const p = JSON.parse(bench.requests[n - 1].payload)
          const output = p.input.filter((x) => x.type === 'function_call_output').at(-1)?.output
          if (output) results.push(JSON.parse(output))
          const previous = results.at(-1)
          const edit = cad
            ? {
                name: 'cadcraft_add_geometry',
                args: { summary: 'Add circle', operations: [{ kind: 'circle', center: [10, 10], radius: 2 }] },
              }
            : ocean
              ? { name: 'ocean_view', args: { stationId: '8443970', hours: 72 } }
              : {
                  name: 'blender_run_command',
                  args: {
                    command: 'object.set_transform',
                    arguments: { location: [2, 3, 4] },
                    expectedRevision: previous?.revision,
                  },
                }
          reply(
            res,
            'gpt-5.4',
            n,
            n === 1 || n === 3
              ? inspect
              : n === 2
                ? edit
                : n === 4 && id === 'blender'
                  ? { name: 'blender_save_project', args: { expectedRevision: previous?.revision } }
                  : '检查完成',
          )
        },
        'openai-responses',
      )
      const source = sidebarRoot()
      const d = sidebarCatalog().find((s) => s.key.startsWith(id + '@'))
      assert.ok(d, 'Publish the test sidebar first')
      const root = join(bench.home, 'registry')
      const previous = process.env.HG_SIDEBAR_DIR
      process.env.HG_SIDEBAR_DIR = root
      t.after(() => {
        if (previous === undefined) delete process.env.HG_SIDEBAR_DIR
        else process.env.HG_SIDEBAR_DIR = previous
      })
      const bundle = d.key + '.bundle'
      cpSync(join(source, bundle), join(root, bundle), { recursive: true })
      mkdirSync(join(root, 'bindings'))
      writeFileSync(join(root, 'bindings', bench.digest), d.digest)
      const app = Fastify()
      const oldHome = process.env.HG_CUSTOMIZATION_DIR
      process.env.HG_CUSTOMIZATION_DIR = bench.home
      try {
        registerWorkbench(
          app,
          { runtime: bench.runtime, records: { archive: () => bench.archive } },
          '/runs/:id',
          () => bench.run,
        )
      } finally {
        if (oldHome === undefined) delete process.env.HG_CUSTOMIZATION_DIR
        else process.env.HG_CUSTOMIZATION_DIR = oldHome
      }
      t.after(() => app.close())
      const route = '/runs/delivery/workbench'
      const status = (await app.inject({ method: 'GET', url: route })).json()
      assert.equal(status.suggested, d.digest)
      assert.deepEqual(status.sidebars, [d])
      const change = async (action, sidebar) => {
        const result = await app.inject({
          method: 'POST',
          url: route,
          payload: { action, archiveSha256: bench.digest, sidebar, direct: id === 'blender' },
        })
        if (result.statusCode !== 200) throw new Error(result.json().code)
        return result.json()
      }
      const launch = (digest) => change('open', digest)
      await assert.rejects(launch('0'.repeat(64)))
      const { url } = await launch()
      await assert.rejects(launch(''))
      const { chromium, executable } = browserInstallation()
      const browser = await chromium.launch({
        executablePath: executable,
        headless: true,
        chromiumSandbox: true,
        args: [
          '--enable-unsafe-swiftshader',
          '--disable-background-networking',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ],
      })
      try {
        const page = await browser.newPage({ viewport: { width: 1550, height: 890 } })
        page.setDefaultTimeout(25000)
        const now = Date.now()
        const ready = page.waitForResponse(
          (r) => r.url().endsWith('/workbench/tools') && r.request().postDataJSON()?.type === 'bind' && r.ok(),
        )
        if (ocean)
          await page.route('**/package-data/**', (route) => {
            const u = new URL(route.request().url())
            const stations = [{ id: '8443970', name: 'Boston', region: 'MA', lat: 42, lon: -71 }]
            const points = [
              { time: now - 360000, value: 1.4 },
              { time: now, value: 1.7 },
            ]
            return route.fulfill({
              json: u.pathname.endsWith('stations')
                ? { stations, fetchedAt: now, cached: true }
                : {
                    station: stations[0].id,
                    network: 'tide',
                    start: now - 86400000,
                    now,
                    cached: true,
                    fetchedAt: now,
                    feeds: { level: { points, state: 'ok', url: '' } },
                  },
            })
          })
        await page.goto(url)
        await ready
        const frame = page.frameLocator('iframe')
        assert.equal(
          await page.evaluate(async () => (await (await fetch('api/workbench/plugins')).json()).plugins.length),
          1,
        )
        assert.ok(!page.frames()[1].url().includes(new URL(url).pathname))
        const input = page.locator('textarea')
        if (ocean) {
          await frame.locator('.coastal-featured button').first().click()
          await frame.getByRole('heading', { name: '潮位走势' }).waitFor()
          await input.fill('检查所选站点')
        } else {
          await frame.locator(cad ? '#draft-plan' : '#ask').click()
          await page.waitForFunction(() => !!document.querySelector('textarea')?.value)
        }
        if (cad) await page.locator('[aria-label="Workbench"]').click()
        await input.press('Enter')
        if (cad) await frame.locator('#apply-plan').click()
        await page.getByText('检查完成', { exact: true }).first().waitFor()
        assert.ok(JSON.stringify(JSON.parse(bench.requests[0].payload).tools).includes(tool))
        assert.ok(!bench.requests.some((r) => r.payload.includes(new URL(url).pathname)))
        if (cad) {
          assert.equal(results[0].entityCount, 0)
          assert.equal(results[1].applied, 1)
          assert.equal(results[2].counts.Circle, 1)
          assert.match(await frame.locator('#drawing-meta').innerText(), /1 个对象/)
        } else if (ocean) {
          assert.equal(results[0].selected.id, '8443970')
          assert.equal(results[0].chart.samples.at(-1).value, 1.7)
          assert.equal(results[2].hours, 72)
        } else {
          assert.deepEqual(results[2].objects.find((o) => o.name === 'Cube').location, [2, 3, 4])
          assert.equal(results[3].outcome, 'saved')
          const ticket = await frame.locator('#download').getAttribute('href')
          const download = await fetch(new URL(ticket, url))
          assert.equal(download.status, 200)
          assert.ok((await download.arrayBuffer()).byteLength > 1024)
          assert.equal((await fetch(new URL(ticket, url))).status, 404)
        }
      } finally {
        await browser.close()
      }
      await change('stop')
      writeFileSync(join(root, bundle, 'dist/index.html'), 'changed')
      await assert.rejects(launch())
    },
  )
