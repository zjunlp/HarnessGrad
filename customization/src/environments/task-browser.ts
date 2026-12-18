import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { browserInstallation, openBrowserPage } from './browser.ts'

export function taskBrowserStatus(): { available: boolean; reason?: string; driver?: string; executable?: string } {
  try {
    const { driver, executable } = browserInstallation()
    return { available: true, driver, executable }
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : '本机没有可用的离线 Chromium。' }
  }
}

export function publicTaskBrowserStatus() {
  const { available, reason } = taskBrowserStatus()
  return { available, reason }
}

type Button = { id: number; label: string }
type View = { title: string; text: string; buttons: Button[] }
type Options = {
  title: string
  intro?: string
  controls: () => Button[]
  submit: (id: number) => { status: number; body: string }
  signal?: AbortSignal
}

const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
}

// All user text goes into text nodes. Character references preserve CR and
// CRLF through the HTML parser's newline normalization.
function escape(value: string) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0'))
    throw new Error('任务网页内容必须是有效的 UTF-8 文本。')
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;')
}

function render(view: View, revision: number, target: (id: number) => string) {
  const title = escape(view.title)
  const seen = new Set<number>()
  const forms = view.buttons.map(({ id, label }) => {
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id) || !label.trim())
      throw new Error('任务网页按钮无效。')
    seen.add(id)
    return '<form method="post" action="' + target(id) + '"><button id="b' + id + '">' + escape(label) + '</button></form>'
  })
  return '<!doctype html><meta charset="utf-8"><title>' + title + '</title><h1>' + title +
    '</h1><pre id="result-' + revision + '"><span>' + escape(view.text) + '</span></pre>' + forms.join('')
}

export async function openTaskBrowser({ title, intro, controls, submit, signal }: Options) {
  signal?.throwIfAborted()
  const { page, runtime, close: dispose } = await openBrowserPage()
  const url = 'https://task.invalid/' + randomUUID() + '/'
  let revision = 0
  const target = (id: number) => url + revision + '/' + id
  let view: View
  let busy = false
  let pending: number | undefined
  let failed = false
  let closing: Promise<void> | undefined
  let listener: Disposable | undefined
  function close() {
    listener?.[Symbol.dispose]()
    pending = undefined
    return closing ??= dispose()
  }

  function guard() {
    signal?.throwIfAborted()
    if (closing || failed) throw new Error('任务网页会话已结束。')
  }

  // Read real DOM text, including empty and multiline responses. Require
  // the new document to match the exact controls rendered for this state.
  async function observePage(): Promise<View> {
    guard()
    const [titles, texts, ...labels] = await Promise.all([
      page.locator('h1').allTextContents(),
      page.locator('#result-' + revision).allTextContents(),
      ...view.buttons.map(button => page.locator('#b' + button.id).allTextContents()),
    ])
    guard()
    if (titles.length !== 1 || titles[0] !== title || texts.length !== 1 || texts[0] !== view.text ||
        labels.some((values, i) => values.length !== 1 || values[0] !== view.buttons[i].label))
      throw new Error('任务网页观测不完整。')
    return { title: titles[0], text: texts[0], buttons: labels.map(([label], i) => ({ id: view.buttons[i].id, label })) }
  }

  try {
    if (signal) listener = addAbortListener(signal, () => { void close().catch(() => {}) })
    guard()
    // Every request is intercepted. The initial navigation and one armed
    // form POST per revision are fulfilled locally, with no network fallback.
    await page.route('**/*', async route => {
      try {
        guard()
        const request = route.request()
        const initial = !revision && request.method() === 'GET' && request.url() === url
        const id = pending
        if (!request.isNavigationRequest() || (!initial &&
            (id === undefined || request.method() !== 'POST' || request.url() !== target(id))))
          return await route.abort()
        pending = undefined
        revision++
        const result = initial ? { status: 200, body: intro ?? '' } : submit(id!)
        guard()
        view = { title, text: result.body, buttons: controls().map(({ id, label }) => ({ id, label })) }
        await route.fulfill({ status: result.status, headers, body: render(view, revision, target) })
      } catch {
        failed = true
        await route.abort().catch(() => {})
      }
    })
    if (!(await page.goto(url))?.ok() || revision !== 1) throw new Error()
    await observePage()
  } catch {
    await close()
    signal?.throwIfAborted()
    throw new Error('无法载入隔离任务网页，请核对标题、正文和可用按钮。')
  }

  async function interact(click?: { id: number }) {
    guard()
    if (busy) throw new Error('请等待上一次网页操作完成。')
    if (click && !view.buttons.some(button => button.id === click.id))
      throw new Error('当前页面没有这个按钮。')
    busy = true
    try {
      if (click) {
        const before = revision
        pending = click.id
        await page.locator('#b' + click.id).click()
        if (revision !== before + 1 || pending !== undefined) throw new Error()
      }
      return await observePage()
    } catch {
      await close()
      signal?.throwIfAborted()
      throw new Error('未能确认网页操作及其结果。')
    } finally {
      busy = false
    }
  }
  return { runtime, observe: () => interact(), click: (id: number) => interact({ id }), close }
}
