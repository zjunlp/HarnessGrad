import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { assessCartHistory, cartClient, type CartClient } from './cart.ts'
import type { EvidenceManifest, Manifest } from './protocol.ts'
import { runEnvironment, type Attempt } from './runner.ts'
import { requireId } from './store.ts'

export const browserManifest = {
  id: 'browser-cart',
  version: '1',
  capabilities: ['observe', 'click'],
  evidence: {
    source: 'private-loopback-cart-backend',
    fields: ['reset', 'item', 'type', 'state', 'runtime'],
    granularity: 'one durable event per accepted form submission',
    coverage: 'fresh account through completion of all authorized browser actions',
  },
  termination: 'actor exit or cancellation revokes access and closes the browser and test site',
  recovery: 'collect',
} as const satisfies Manifest

export interface BrowserClient {
  observe(): Promise<{ items: string[]; ordered: boolean; controls: string[] }>
  click(label: string): Promise<void>
}

// Optional, operator-installed Playwright Core. Keep this boundary small so
// importing another environment never requires browser or driver packages.
type Page = {
  route(pattern: string, handler: (route: {
    request(): { url(): string; method(): string; isNavigationRequest(): boolean }
    fulfill(options: { status: number; headers: Record<string, string>; body: string }): Promise<void>
    continue(): Promise<void>
    abort(): Promise<void>
  }) => Promise<void>): Promise<void>
  goto(url: string): Promise<{ ok(): boolean } | null>
  locator(selector: string): {
    allTextContents(): Promise<string[]>
    click(): Promise<void>
  }
  getByRole(role: string, options: { name: string; exact: boolean }): { click(): Promise<void> }
}
type Browser = {
  newPage(settings: object): Promise<Page>
  version(): string
  close(): Promise<void>
}
type Driver = { chromium: { executablePath(): string; launch(options: object): Promise<Browser> } }

export function browserInstallation() {
  const path = process.env.HG_CUSTOMIZATION_PLAYWRIGHT
  if (!path || !isAbsolute(path)) throw new Error('请将 HG_CUSTOMIZATION_PLAYWRIGHT 设为可信 Playwright Core 目录。')
  try {
    const load = createRequire(import.meta.url)
    const pkg = load(join(path, 'package.json'))
    if (pkg.name !== 'playwright-core' || typeof pkg.version !== 'string' || !pkg.version.trim()) throw new Error()
    const { chromium } = load(path) as Driver
    if (typeof chromium?.launch !== 'function') throw new Error()
    // executablePath() names the full browser, which may be absent in an
    // offline headless-only installation. Resolve the shell via its driver.
    let shell: string | undefined
    for (const module of ['lib/coreBundle.js', 'lib/server/registry/index.js']) {
      try {
        const { registry } = load(join(path, module))
        shell = (registry.registry ?? registry).findExecutable('chromium-headless-shell')?.executablePath()
        if (shell) break
      } catch { /* Bundled and unbundled drivers use different registry locations. */ }
    }
    for (const candidate of [shell, chromium.executablePath()]) {
      if (!candidate || !isAbsolute(candidate)) continue
      try {
        const executable = realpathSync(candidate)
        accessSync(executable, constants.X_OK)
        if (statSync(executable).isFile()) return { driver: pkg.version as string, executable, chromium }
      } catch { /* Try the next installed browser. */ }
    }
  } catch { /* Keep host installation details out of task errors. */ }
  throw new Error('未找到可用的 Playwright Core 和离线 Chromium，请检查本地安装。')
}

export async function openBrowserPage() {
  const { chromium, executable, driver } = browserInstallation()
  const home = await mkdtemp(join(tmpdir(), 'hg-browser-'))
  let browser: Browser | undefined
  async function close() {
    try {
      await browser?.close()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }
  try {
    browser = await chromium.launch({
      executablePath: executable, headless: true, chromiumSandbox: true,
      env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    })
    const page = await browser.newPage({ javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false })
    return { page, runtime: { driver, chromium: browser.version() }, close }
  } catch {
    await close()
    throw new Error('无法启动已安装的 Chromium，请检查 Playwright Core、离线浏览器和系统沙箱。')
  }
}

const html = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function buttons(catalog: string[], state: ReturnType<CartClient['observe']>) {
  return [
    ...catalog.map(item => state.items.includes(item)
      ? { label: '移除 ' + item, action: { type: 'remove', item } as const }
      : { label: '加入 ' + item, action: { type: 'add', item } as const }),
    state.ordered
      ? { label: '撤销订单', action: { type: 'cancel-order' } as const }
      : { label: '提交订单', action: { type: 'order' } as const },
  ]
}

// The route capability and backend are confined to the trusted adapter.
// Per-page revisions prevent duplicate POSTs from repeating a write.
async function testSite(cart: CartClient, catalog: string[], signal?: AbortSignal) {
  const path = '/' + randomUUID() + '/'
  let revision = 0
  let origin = ''
  let failed = false
  const server = createServer((req, res) => {
    try {
      if (!origin || req.headers.host !== origin.slice('http://'.length) || signal?.aborted || failed) {
        res.writeHead(403).end()
        return
      }
      const state = cart.observe()
      const controls = buttons(catalog, state)
      const target = (i: number) => path + revision + '/' + i
      if (req.method === 'GET' && req.url === path) {
        const list = state.items.map(item => '<li>' + html(item) + '</li>').join('')
        const forms = controls.map(({ label }, i) =>
          '<form method="post" action="' + target(i) + '"><button>' + html(label) + '</button></form>').join('')
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        }).end('<!doctype html><meta charset="utf-8"><title>购物车</title><ul>' + list +
          '</ul><p>' + (state.ordered ? '已下单' : '未下单') + '</p>' + forms)
        return
      }
      const index = controls.findIndex((_, i) => req.url === target(i))
      if (req.method !== 'POST' || index < 0) {
        res.writeHead(404).end()
        return
      }
      // Record the accepted write on the service side before acknowledging it.
      cart.act(String(++revision), controls[index].action)
      res.writeHead(303, { Location: path }).end()
    } catch {
      failed = true
      res.writeHead(503).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试站点启动失败。')
  origin = 'http://127.0.0.1:' + address.port
  return {
    url: origin + path,
    revision: () => revision,
    failed: () => failed,
    close() {
      origin = ''
      server.close()
      server.closeAllConnections()
    },
  }
}

async function interact<T>(
  page: Page, site: Awaited<ReturnType<typeof testSite>>,
  actor: (client: BrowserClient) => T | Promise<T>, signal?: AbortSignal,
) {
  try {
    await page.route('**/*', route =>
      route.request().url().startsWith(site.url) ? route.continue() : route.abort())
    if (!(await page.goto(site.url))?.ok()) throw new Error()
  } catch {
    throw new Error('无法载入隔离测试页面。')
  }

  let open = true
  let pending: Promise<void> | undefined
  let failure = false
  function guard() {
    signal?.throwIfAborted()
    if (!open || pending) throw new Error('浏览器会话已结束或上一次操作尚未完成。')
  }
  const client: BrowserClient = {
    async observe() {
      guard()
      try {
        const items = await page.locator('li').allTextContents()
        const controls = await page.locator('button').allTextContents()
        const [status] = await page.locator('p').allTextContents()
        if (!controls.length || !['已下单', '未下单'].includes(status)) throw new Error()
        return { items, ordered: status === '已下单', controls }
      } catch {
        failure = true
        throw new Error('浏览器观测不完整。')
      }
    },
    click(label) {
      guard()
      pending = (async () => {
        const labels = await page.locator('button').allTextContents()
        if (typeof label !== 'string' || !labels.includes(label)) throw new Error()
        const before = site.revision()
        await page.getByRole('button', { name: label, exact: true }).click()
        if (site.failed() || site.revision() !== before + 1) throw new Error()
      })().catch(() => {
        failure = true
        throw new Error('按钮不存在或测试站点未确认操作。')
      }).finally(() => { pending = undefined })
      return pending
    },
  }
  let cancel: (() => void) | undefined
  try {
    signal?.throwIfAborted()
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(new Error('浏览器回合已取消。'))
      signal?.addEventListener('abort', cancel, { once: true })
    })
    const answer = await Promise.race([actor(Object.freeze(client)), stopped])
    open = false
    if (pending) await Promise.race([pending, stopped])
    signal?.throwIfAborted()
    if (failure || site.failed()) throw new Error('浏览器回合未完成。')
    return answer
  } finally {
    open = false
    if (cancel) signal?.removeEventListener('abort', cancel)
    void pending?.catch(() => {})
  }
}

export function runBrowser<T>(
  request: Attempt & { catalog: string[]; initial?: string[] },
  actor: (client: BrowserClient) => T | Promise<T>,
) {
  const catalog = [...request.catalog]
  const items = [...(request.initial ?? [])]
  for (const list of [items, catalog]) {
    list.forEach(requireId)
    if (new Set(list).size !== list.length || list.some(s => !catalog.includes(s) || s !== s.trim().replace(/\s+/gu, ' ')))
      throw new Error('请核对测试站点的商品名称和初始购物车。')
  }
  return runEnvironment({ ...request, manifest: browserManifest, initial: { catalog, items } }, async session => {
    const { page, runtime, close } = await openBrowserPage()
    try {
      request.signal?.throwIfAborted()
      const cart = cartClient(session, items)
      const site = await testSite(cart, catalog, request.signal)
      try {
        const answer = await interact(page, site, actor, request.signal)
        return { answer: answer ?? null, state: cart.observe(), runtime }
      } finally {
        site.close()
      }
    } finally {
      await close()
    }
  })
}

// These versions are known only after launch. Neither the actor's answer nor
// the final cart state is part of the comparison conditions.
export function browserConditions(evidence: EvidenceManifest) {
  const runtime = (evidence.result as { runtime?: { driver?: string; chromium?: string } } | null)?.runtime
  if (typeof runtime?.driver !== 'string' || !runtime.driver.trim() ||
      typeof runtime.chromium !== 'string' || !runtime.chromium.trim()) return
  return { driver: runtime.driver, chromium: runtime.chromium }
}

export function assessBrowser(evidence: EvidenceManifest, item: string) {
  if (evidence.manifest.id !== browserManifest.id || evidence.manifest.version !== browserManifest.version ||
      evidence.manifest.evidence.source !== browserManifest.evidence.source)
    return { status: 'uncertain', reason: '缺少相应测试站点的后台记录。' } as const
  return assessCartHistory(evidence, item)
}
