// All paths are relative to this launch's private URL. Never render model
// output, filenames or conversation titles as markup, or follow response links.
const byId = id => document.getElementById(id)
const input = byId('prompt')
const sidebar = byId('sidebar')
const dialog = byId('files-dialog')
const historyDialog = byId('history-dialog')
const narrow = matchMedia('(max-width: 760px)')
function layout() {
  sidebar.popover = narrow.matches ? 'auto' : null
}
narrow.addEventListener('change', layout)
layout()

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

const drafts = new Map()
// A reload should keep this tab's thread, even if a different thread is newer.
// Persist opaque IDs only. A reload can reconcile an in-flight send without
// storing a draft, message digest, file list or project data in the browser.
let selected = history.state?.thread
let pending = history.state?.pending
let pendingError
function remember() {
  try { history.replaceState({ thread: selected, ...(pending && { pending }) }, '') } catch { /* The page can still reconcile in memory. */ }
}
let active, timer, poll, busy
let projectRevision, draftRevision, historyGeneration
let messageBytes
let page = 0
let connected = false
const disconnected = '与工作台的连接已断开。若已停止，请回到交付页重新打开。'

async function request(path, options) {
  const response = await fetch('api/' + path, {
    cache: 'no-store', credentials: 'omit', redirect: 'error', mode: 'same-origin', ...options,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw Object.assign(new Error(error?.message || '操作失败，请核对工作台状态后重试。'), { status: response.status })
  }
  return response
}

async function post(path, data, signal) {
  const res = await request(path, {
    signal, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })
  return res.json()
}

function message(prompt, operationId) {
  return { prompt, threadId: selected ?? undefined, revision: draftRevision ?? projectRevision, operationId }
}

function edited(revision = projectRevision) {
  if (!input.value.trim()) draftRevision = undefined
  else draftRevision ??= revision
  controls()
}

function changedFiles() {
  return !!input.value.trim() && draftRevision !== undefined && draftRevision !== projectRevision
}

// Match the actual UTF-8 request including escapes, file version, thread
// and a 36-byte UUID. Generating a real operation ID waits for submit.
// Never use maxlength here: browsers silently truncate pasted text.
function tooLarge(prompt) {
  return messageBytes && (prompt.length > messageBytes ||
    new TextEncoder().encode(JSON.stringify(message(prompt, '0'.repeat(36)))).length > messageBytes)
}

function controls() {
  const disabled = !connected || !!busy || !!pending
  const running = !!active && selected === active.threadId
  byId('new').disabled = disabled
  byId('new-draft').hidden = !selected || !input.value.trim()
  byId('new-draft').disabled = disabled
  byId('older').disabled = disabled
  byId('turns').inert = !!busy
  byId('threads').inert = !!busy
  byId('pages').inert = byId('files-list').inert = disabled || !!active
  byId('pick').disabled = byId('files-button').disabled = byId('history-button').disabled = disabled || !!active
  for (const button of document.querySelectorAll('.turn-files')) button.disabled = disabled || !!active
  const oversized = tooLarge(input.value)
  byId('size').textContent = oversized
    ? '消息请求超过 ' + messageBytes / 1024 + ' KiB（含格式和转义字符），尚未发送。请缩短消息或将长段资料作为文件上传。' : ''
  byId('draft-change').hidden = !changedFiles()
  byId('send').disabled = disabled || !!active || !projectRevision || !input.value.trim() || oversized
  byId('send').hidden = running
  byId('interrupt').hidden = !running
  byId('interrupt').disabled = disabled
  byId('running').hidden = !active || running
  byId('running').disabled = disabled
  input.disabled = selected === undefined
  input.readOnly = !!busy || !!pending || selected !== viewed
  byId('status').textContent = busy || (active ? '作答中' : narrow.matches ? '' : 'Shift + Enter 换行')
}

function renderThreads(threads) {
  const list = byId('threads')
  list.replaceChildren()
  if (!threads.length) list.append(element('p', '暂无会话'))
  for (const thread of threads) {
    const button = element('button')
    button.append(element('span', (drafts.has(thread.id) ? '〔草稿〕' : '') + thread.title), element('time', thread.id === active?.threadId ? '作答中'
      : new Date(thread.updatedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })))
    button.title = thread.title
    if (thread.id === selected) button.setAttribute('aria-current', 'true')
    button.onclick = () => select(thread.id)
    list.append(button)
  }
}

const labels = {
  shell: '终端', python: '组件脚本（Python）', node: '组件脚本（Node.js）', mcp: 'MCP 工具',
  read: '读取文件', write: '写入文件', edit: '编辑文件', patch: '应用补丁', skill: '技能工具', other: '其他工具',
}

function execution(progress) {
  if (!progress) return element('p', '本轮没有可用的执行记录。', 'missing-record')
  const details = element('details', '', 'execution')
  const parts = [progress.capture === 'partial' ? '执行记录（部分）' : '执行记录', progress.requests + ' 次模型请求']
  if (progress.tools) {
    let total = 0, failed = 0, unknown = 0
    for (const tool of progress.tools) {
      total += tool.succeeded + tool.failed + tool.unknown
      failed += tool.failed
      unknown += tool.unknown
    }
    parts.push('记录到 ' + total + ' 次工具调用')
    if (failed) parts.push(failed + ' 次失败')
    if (unknown) parts.push(unknown + ' 次结果未知')
  } else parts.push('工具记录不可用')
  if (progress.durationMs !== undefined) parts.push((progress.durationMs / 1000).toFixed(1) + ' 秒')
  const summary = element('summary')
  for (const part of parts) {
    if (summary.childNodes.length) summary.append(' · ')
    summary.append(element('span', part))
  }
  details.append(summary)
  if (progress.capture === 'partial')
    details.append(element('p', '底座记录不完整，仅列出已观察到的操作。', 'partial'))
  if (progress.tools) {
    details.append(element('p', '已确认载入的项目指令 ' + progress.instructions + ' 份，已确认读取的技能说明或资料 ' +
      progress.resources + ' 份。'))
    if (progress.tools.length) {
      const table = element('table')
      table.setAttribute('aria-label', '本轮工具调用次数')
      const header = table.createTHead().insertRow()
      for (const title of ['工具类别', '成功', '失败', '未知']) header.append(element('th', title))
      const body = table.createTBody()
      for (const { kind, succeeded, failed, unknown } of progress.tools) {
        const row = body.insertRow()
        const name = element('th', labels[kind] || labels.other)
        name.scope = 'row'
        row.append(name)
        for (const value of [succeeded, failed, unknown]) row.insertCell().textContent = value
      }
      details.append(table)
      if (progress.tools.some(tool => ['shell', 'python', 'node'].includes(tool.kind)))
        details.append(element('p', '能单独识别的 Python 和 Node.js 组件脚本分开列出，其他命令归入终端。'))
    }
    details.append(element('p', '工具记录来自底座，可能遗漏操作。请另行核实产物。'))
  } else details.append(element('p', '无法核实本轮的工具调用和组件读取情况。'))
  details.append(element('p', '模型请求按本机转发次数统计，包括未完成的请求。实际费用以服务商记录为准。'))
  return details
}

function fileSummary({ id, versions }) {
  if (!versions) return element('p', '没有可用的文件版本。', 'version-summary')
  const { added, modified, deleted, unchanged } = versions
  const summary = element('div', '', 'version-summary')
  const counts = element('p')
  if (added || modified || deleted) {
    for (const item of ['新增 ' + added, '修改 ' + modified, '删除 ' + deleted, '内容未变 ' + unchanged]) {
      if (counts.childNodes.length) counts.append(' · ')
      counts.append(element('span', item))
    }
  } else counts.textContent = unchanged
    ? unchanged + ' 个文件内容未变。请核对是否沿用了旧结果，重算也可能得到相同内容。'
    : '本轮前后均无项目文件。'
  const button = element('button', '本轮文件', 'outline turn-files')
  button.onclick = () => showHistory(id, 0, added + modified)
  summary.append(button, counts)
  return summary
}

function renderTurns({ turns = [], older } = {}, changedThread, prepend = false) {
  const pane = byId('conversation')
  const follow = changedThread || pane.scrollTop + pane.clientHeight + 60 >= pane.scrollHeight
  const list = byId('turns')
  const first = list.firstElementChild
  const offset = prepend && first.getBoundingClientRect().top
  const reset = changedThread || (!prepend && list.lastElementChild?.dataset.turn !== turns[0]?.id)
  if (reset) list.replaceChildren()
  if (prepend || reset) byId('older').hidden = !older
  byId('welcome').hidden = !!turns.length
  for (const turn of turns) {
    let row = list.lastElementChild
    if (!row || row.dataset.turn !== turn.id) {
      row = element('article')
      row.dataset.turn = turn.id
      row.append(element('div', turn.prompt, 'prompt message'),
        element('div', turn.model + ' · ' + new Date(turn.startedAt).toLocaleString('zh-CN'), 'author'),
        element('div'))
      row.lastChild.setAttribute('aria-live', 'polite')
      if (prepend) list.insertBefore(row, first)
      else list.append(row)
    }
    const answer = row.children[2]
    if (turn.state === 'running') {
      let elapsed = row.querySelector('time')
      if (!elapsed) {
        elapsed = element('time')
        row.children[1].append(elapsed)
      }
      elapsed.textContent = ' · 已用 ' + Math.floor(turn.elapsedMs / 1000) + ' 秒'
    }
    const text = turn.state === 'running' ? turn.activity || '正在准备…'
      : turn.state === 'interrupted' ? '已中断。保留作答前的文件，本轮不会加入后续对话。'
      : turn.state === 'failed' ? (turn.error || '作答失败。') + ' 本轮对话和文件改动不会用于下一轮。'
      : turn.output || '已完成，未返回文字。'
    if (text !== answer.textContent || !answer.classList.contains(turn.state)) {
      answer.className = 'message ' + turn.state
      answer.textContent = text
      if (turn.state !== 'running') {
        row.querySelector('time')?.remove()
        if (turn.state === 'completed') row.append(fileSummary(turn))
        row.append(execution(turn.progress))
      }
      if (turn.state === 'failed' || turn.state === 'interrupted') {
        const reuse = element('button', '用原消息新建会话', 'outline reuse')
        reuse.onclick = () => newDraft(turn.prompt)
        row.append(reuse)
      }
    }
  }
  if (prepend) pane.scrollTop += first.getBoundingClientRect().top - offset
  else if (follow) pane.scrollTop = pane.scrollHeight
}

function cite(path, revision) {
  const reference = JSON.stringify('/work/' + path) + ' '
  if (tooLarge(input.value + reference)) {
    byId('feedback').textContent = '草稿过长，未插入路径。可在项目文件中重新引用。'
    return
  }
  input.setRangeText(reference, input.selectionEnd, input.selectionEnd, 'end')
  edited(revision)
  input.focus()
}

function units(bytes) {
  if (bytes < 1024) return bytes + ' B'
  for (const [scale, label] of [[1024 ** 3, 'GiB'], [1024 ** 2, 'MiB'], [1024, 'KiB']])
    if (bytes >= scale) return (bytes / scale).toFixed(1) + ' ' + label
}

function download(route, params) {
  if (busy || active || !connected) return
  // Stream to disk without buffering a Blob. Errors open separately from chat.
  const link = element('a')
  link.href = 'api/' + route + '?' + new URLSearchParams(params)
  link.target = '_blank'
  link.rel = 'noopener'
  link.click()
}

function downloadButton(label, params) {
  const button = element('button', label, params.side)
  button.onclick = () => download('download', params)
  return button
}

function historyRow({ event, time, kind, path, before, after, choice }, picks, update) {
  const row = element('li')
  const unchanged = before && after && before.sha256 === after.sha256
  const change = kind === 'replace' ? '替换前备份' : !before ? '新增'
    : !after ? '删除' : unchanged ? '内容未变' : '修改'
  const header = element('header')
  header.append(element('span', change, 'change'), element('time', new Date(time).toLocaleString('zh-CN')))
  const name = element('bdi', path, 'history-path')
  row.append(header)
  if (picks && choice) {
    const label = element('label', '', 'history-choice')
    const box = element('input')
    box.type = 'checkbox'
    box.checked = picks.has(choice)
    box.onchange = () => {
      if (box.checked) picks.add(choice)
      else picks.delete(choice)
      update()
    }
    label.append(box, name)
    row.append(label)
  } else row.append(name)
  function version(side, file, label) {
    const item = element('div', '', 'history-version')
    const hash = element('details')
    hash.append(element('summary', 'SHA-256'), element('code', file.sha256))
    item.append(element('small', units(file.size)), hash, downloadButton(label, { event, path, side }))
    row.append(item)
  }
  if (before && !unchanged) version('before', before, '下载旧版')
  if (after) version('after', after, unchanged ? '下载' : '下载新版')
  return row
}

let historyRequest
historyDialog.onclose = () => {
  if (!historyDialog.open) {
    historyRequest?.abort()
    byId('history-list').replaceChildren()
    byId('history-status').replaceChildren()
    byId('clear-history').onclick = null
    for (const button of historyDialog.querySelectorAll('#history-actions button, #history-pages button')) button.onclick = null
  }
}
async function showHistory(turn, index = 0, changes = 0, picks) {
  if (busy || active || !connected) return
  historyRequest?.abort()
  historyRequest = new AbortController()
  const { signal } = historyRequest
  const list = byId('history-list')
  const status = byId('history-status')
  const pages = byId('history-pages')
  const clear = byId('clear-history')
  const actions = byId('history-actions')
  byId('history-title').textContent = turn ? '本轮文件' : '全部变更'
  byId('history-info').textContent = (turn
    ? '对比本轮作答前后的文件。内容未变的文件也可能重新写入过。'
    : '按时间从新到旧列出各会话作答时的文件变化及手动替换前的备份。') + '下载不会更改当前项目文件。'
  list.replaceChildren()
  pages.hidden = clear.hidden = actions.hidden = true
  list.inert = pages.inert = false
  status.textContent = '正在加载…'
  if (!historyDialog.open) historyDialog.showModal()
  historyDialog.scrollTop = 0
  try {
    const params = new URLSearchParams({ page: index })
    if (turn) params.set('turn', turn)
    const response = await request('history?' + params, { signal })
    const { files, more, revision } = await response.json()
    if (signal.aborted || !historyDialog.open) return
    status.textContent = files.length ? '' : turn ? '没有可用的文件版本。' : '暂无文件变更记录。'
    pages.hidden = !index && !more
    byId('history-page').textContent = '第 ' + (index + 1) + ' 页'
    byId('history-prev').disabled = !index
    byId('history-next').disabled = !more
    byId('history-prev').onclick = () => showHistory(turn, index - 1, changes, picks)
    byId('history-next').onclick = () => showHistory(turn, index + 1, changes, picks)
    if (turn && changes > 0) {
      const archive = byId('history-archive')
      const select = byId('history-select')
      const save = byId('history-selected')
      const cancel = byId('history-cancel')
      function update() {
        status.textContent = ''
        save.disabled = !picks.size
        save.textContent = '下载所选（ZIP · ' + picks.size + ' 个文件）'
      }
      function render() {
        actions.classList.toggle('choosing', !!picks)
        archive.hidden = select.hidden = !!picks
        save.hidden = cancel.hidden = !picks
        cancel.disabled = false
        byId('history-info').textContent = picks
          ? '勾选本轮新增或修改后的文件，翻页会保留选择。ZIP 保留子目录。'
          : 'ZIP 仅含本轮新增或修改后的文件，保留子目录。可在下方分别下载各版本。'
        if (picks) update()
        list.replaceChildren(...files.map(file => historyRow(file, picks, update)))
      }
      archive.textContent = '下载本轮变更（ZIP · ' + changes + ' 个文件）'
      archive.onclick = () => download('turn-archive', { turn })
      select.onclick = () => {
        picks = new Set()
        render()
        cancel.focus()
      }
      cancel.onclick = () => {
        picks = undefined
        status.textContent = ''
        render()
        select.focus()
      }
      save.onclick = async () => {
        if (!picks?.size || busy || active || !connected || signal.aborted) return
        save.disabled = cancel.disabled = list.inert = pages.inert = true
        status.textContent = '正在核对所选文件…'
        try {
          const { ticket } = await post('select-files', { turn, files: [...picks] }, signal)
          if (signal.aborted || !historyDialog.open) return
          status.textContent = ''
          download('selected-archive', { ticket })
        } catch (error) {
          if (!signal.aborted) {
            status.textContent = error instanceof TypeError ? '下载未开始，请检查连接后重试。' : error.message
            historyDialog.scrollTop = 0
          }
        } finally {
          if (!signal.aborted) save.disabled = cancel.disabled = list.inert = pages.inert = false
        }
      }
      actions.hidden = false
      render()
    } else list.replaceChildren(...files.map(file => historyRow(file)))
    clear.hidden = !!turn || !revision
    clear.onclick = () => {
      if (!confirm('将清除本项目所有会话的历史文件版本和替换前备份，无法恢复。不会删除现用文件和对话。')) return
      historyDialog.close()
      mutate('清空中…', () => post('clear-history', { revision }))
    }
  } catch (error) {
    if (signal.aborted) return
    status.textContent = error instanceof TypeError ? '无法加载文件记录。' : error.message
    if (error instanceof TypeError) {
      const retry = element('button', '重试')
      retry.onclick = () => showHistory(turn, index, changes, picks)
      status.append(retry)
    }
  }
}

function renderFiles({ files, usage, limits, pageSize, revision, truncated }) {
  const list = byId('files-list')
  list.replaceChildren()
  byId('count').textContent = usage.files + (truncated ? '+' : '')
  const size = units(usage.bytes) + (limits.bytes ? ' / ' + units(limits.bytes) : '')
  const count = limits.entries ? '，文件和目录 ' + usage.entries + ' / ' + limits.entries + ' 项' : ''
  byId('usage').textContent = '已用 ' + size + count
  byId('truncated').hidden = !truncated
  byId('excess').hidden = !(usage.bytes > limits.bytes || usage.entries > limits.entries)
  const pages = Math.ceil(usage.files / pageSize)
  byId('pages').hidden = pages < 2
  byId('page').textContent = '第 ' + (page + 1) + ' 页，共 ' + pages + ' 页'
  byId('prev').disabled = !page
  byId('next').disabled = page + 1 >= pages
  if (!files.length) list.append(element('li', '暂无可下载的文件'))
  for (const { path, size } of files) {
    const row = element('li')
    const reference = element('button', '引用')
    reference.onclick = () => {
      dialog.close()
      cite(path, revision)
    }
    const download = downloadButton('下载', { path, revision })
    const remove = element('button', '删除')
    remove.onclick = () => {
      if (!confirm('删除当前文件「' + path + '」？所有会话都会受到影响，操作无法撤销。已存入历史的版本仍会保留。')) return
      mutate('删除中…', () => post('delete', { path, revision }))
    }
    row.append(element('span', path), element('small', units(size)), reference, download, remove)
    list.append(row)
  }
}

let threadKey, fileKey, viewed
function render(state) {
  messageBytes = state.messageBytes
  if (selected === undefined) selected = state.thread?.id ?? null
  if (viewed !== selected) {
    remember()
    const draft = drafts.get(selected)
    input.value = draft?.text ?? ''
    draftRevision = draft?.revision
    drafts.delete(selected)
  }
  if (viewed === undefined) {
    const heading = state.harnessName + ' ' + state.harnessVersion
    const ref = state.runRef ? '#' + state.runRef : ''
    byId('run-ref').textContent = ref
    byId('run-ref').hidden = !ref
    document.title = (ref && ref + ' · ') + heading + ' · 交付工作台'
    byId('harness').textContent = heading
    const protocol = state.wireApi === 'openai-responses' ? 'Responses' : 'Chat Completions'
    byId('model').title = byId('model').textContent = '答题模型 · ' + state.model + ' · ' + protocol
    byId('greeting').textContent = '向 ' + state.harnessName + ' 提问'
    byId('delivery').textContent = '交付组件 · ' + state.components.length
    byId('components').replaceChildren(...state.components.map(name => element('li', name)))
    byId('digest').textContent = state.sha256
    if (state.notes) {
      const evaluation = byId('evaluation')
      evaluation.querySelector('summary').textContent = state.notes.headline + ' · 查看试用记录'
      evaluation.querySelector('div').replaceChildren(...state.notes.text.map(line => element('p', line)))
      evaluation.hidden = false
    }
  }
  active = state.active
  if (historyGeneration !== undefined && historyGeneration !== state.historyGeneration) {
    // A poll only refreshes the newest turn. Invalidate older buttons as well,
    // including those in pages prepended before a clear in another tab.
    historyDialog.close()
    for (const summary of byId('turns').querySelectorAll('.version-summary')) summary.replaceWith(fileSummary({}))
  }
  historyGeneration = state.historyGeneration
  const completed = state.threads.find(thread => thread.id === selected)?.completed
  byId('context').textContent = completed
    ? '下次发送会带上本会话已完成的全部 ' + completed + ' 轮问答。' : ''
  // Leave focus, selection and scroll positions intact on ordinary polls.
  const threads = JSON.stringify([selected, state.threads, active])
  if (threadKey !== threads) {
    renderThreads(state.threads)
    threadKey = threads
  }
  projectRevision = state.revision
  if (!active) {
    const files = state.revision + '/' + state.page
    if (fileKey !== files) renderFiles(state)
    fileKey = files
  } else {
    historyDialog.close()
    dialog.close()
  }
  renderTurns(selected ? state.thread : undefined, viewed !== selected)
  viewed = selected
}

function cancelPoll() {
  clearTimeout(timer)
  poll?.abort()
}

function accepted({ threadId, turnId }) {
  if (!threadId || !turnId) throw new Error('未收到完整回执。')
  selected = threadId
  pending = draftRevision = pendingError = undefined
  remember()
  input.value = ''
  input.focus()
  byId('conversation').scrollTop = byId('conversation').scrollHeight
}

async function refresh() {
  cancelPoll()
  poll = new AbortController()
  const { signal } = poll
  try {
    let notice
    if (pending) {
      // This request can close a send that never arrived. It can never start
      // a new task. Do not offer another submission until we know the outcome.
      const receipt = await post('resolve-send', { operationId: pending }, signal)
      if (signal.aborted) return
      if (receipt.accepted === true) {
        accepted(receipt)
        notice = '已确认工作台收到消息，已打开对应会话。'
      } else if (receipt.accepted === false) {
        notice = pendingError || '工作台未收到这条消息，本次发送已取消。请核对后再发送。'
        pending = pendingError = undefined
        remember()
      } else throw new Error()
    }
    const params = new URLSearchParams({ page })
    if (selected) params.set('thread', selected)
    const last = byId('turns').lastElementChild
    if (selected && selected === viewed && last) params.set('since', last.dataset.turn)
    const response = await request('state?' + params, { signal })
    const state = await response.json()
    if (signal.aborted) return
    if (!state.active && page > 0 && state.usage.files <= page * state.pageSize) {
      page = Math.max(0, Math.ceil(state.usage.files / state.pageSize) - 1)
      return refresh()
    }
    render(state)
    if (notice || !connected) byId('feedback').textContent = notice || ''
    connected = true
  } catch {
    if (signal.aborted) return
    connected = false
    byId('feedback').textContent = pending
      ? '尚未确认消息是否送达。请点「重新连接」核对，工作台不会自动重发。若已停止，请重新打开工作台查看会话。'
      : disconnected
    historyDialog.close()
    dialog.close()
  }
  controls()
  byId('retry').hidden = connected
  if (connected) timer = setTimeout(refresh, active ? 1000 : 5000)
}

async function select(id) {
  if (busy || pending) return
  if (sidebar.matches(':popover-open')) sidebar.hidePopover()
  if (input.value && viewed !== id) drafts.set(viewed, { text: input.value, revision: draftRevision })
  selected = id
  connected = false
  controls()
  await refresh()
  if (connected) input.focus()
}

function newDraft(prompt, revision = projectRevision) {
  if (!connected || busy) return
  const draft = drafts.get(null)
  if (draft && draft.text !== prompt && !confirm('新会话中已有未发送的草稿。用这条消息替换它？')) return
  drafts.set(null, { text: prompt, revision })
  select(null)
}

// Never retry a mutation automatically. A failed connection may have lost
// only the acknowledgement, so refresh the authoritative state first.
async function mutate(label, operation) {
  if (busy || !connected) return
  cancelPoll()
  busy = label
  controls()
  byId('feedback').textContent = byId('file-error').textContent = ''
  try {
    await operation()
  } catch (error) {
    byId(dialog.open ? 'file-error' : 'feedback').textContent = error instanceof TypeError
      ? '操作未确认，请查看最新状态后再决定是否重试。' : error.message
  } finally {
    await refresh()
    busy = undefined
    controls()
  }
}

byId('retry').onclick = refresh
function changePage(delta) {
  if (busy || !connected || active || page + delta < 0) return
  page += delta
  byId('pages').inert = true
  refresh()
}
byId('prev').onclick = () => changePage(-1)
byId('next').onclick = () => changePage(1)
byId('new').onclick = () => select(null)
byId('new-draft').onclick = () => newDraft(input.value, draftRevision)
byId('older').onclick = () => mutate('加载中…', async () => {
  const params = new URLSearchParams({ thread: selected, before: byId('turns').firstElementChild.dataset.turn })
  const response = await request('state?' + params)
  renderTurns((await response.json()).thread, false, true)
})
byId('running').onclick = () => select(active.threadId)
byId('history-button').onclick = () => showHistory()
byId('files-button').onclick = () => {
  byId('file-error').textContent = ''
  dialog.showModal()
}
byId('pick').onclick = () => byId('upload').click()
byId('upload').onchange = event => {
  const file = event.target.files[0]
  event.target.value = ''
  if (!file || active) return
  const revision = projectRevision
  mutate('上传中…', async () => {
    const url = 'upload?name=' + encodeURIComponent(file.name)
    const options = { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file }
    let response
    try {
      response = await request(url, options)
    } catch (error) {
      if (!revision || error.status !== 409 || error.message !== '已有同名文件，请更名后重新上传。') throw error
      if (!confirm('替换项目文件「' + file.name + '」？所有会话共用这个文件，旧版会保留在「项目文件」的「全部变更」中。')) throw error
      response = await request(url + '&replace=' + encodeURIComponent(revision), options)
    }
    // Follow our own explicit upload only if no other change intervened.
    const change = await response.json()
    if (draftRevision === change.before) draftRevision = change.revision
    cite(file.name, change.revision)
  })
}
input.oninput = () => edited()
input.onkeydown = event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || narrow.matches) return
  event.preventDefault()
  if (!byId('send').disabled && !event.repeat) byId('composer').requestSubmit()
}
byId('composer').onsubmit = event => {
  event.preventDefault()
  const prompt = input.value
  if (byId('send').disabled) return
  if (changedFiles()) {
    if (!confirm('起草后项目文件有变化。同名路径可能指向不同的内容。确认使用当前项目文件发送？取消会保留草稿。')) return
    draftRevision = projectRevision
  }
  mutate('发送中…', async () => {
    pending = crypto.randomUUID()
    remember()
    try {
      accepted(await post('send', message(prompt, pending)))
    } catch (error) {
      if (error.status) pendingError = error.message
      throw error
    }
  })
}
byId('interrupt').onclick = () => mutate('中断中…', () => post('interrupt', { turnId: active.turnId }))
refresh()
