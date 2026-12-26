// Runs inside Bubblewrap. The immutable operation list is the only source
// of HTTP targets. Only component tools accept a JSON request body.
import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, rmdirSync, unlinkSync, watch, writeFileSync,
} from 'node:fs'
import { rename, watch as changes, writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { request } from 'node:http'
import { buffer } from 'node:stream/consumers'

function manifest(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []
}
const operations = manifest('/run/task-operations.json')
const tools = manifest('/run/task-tools.json')
const browser = !Array.isArray(operations)

// In browser mode the guest knows only the range of button IDs. Resolve
// these indices to the browser adapter, never to the underlying service.
function operation(index, component) {
  if (!Number.isSafeInteger(index) || index < 0) return
  if (component) return tools[index] && { method: 'POST', path: tools[index] }
  if (!browser && operations.length && index === operations.length) return { method: 'OPTIONS', path: '/' }
  if (!browser) return operations[index]
  if (index === 0) return { method: 'GET', path: '/browser' }
  if (index <= operations.controls) return { method: 'POST', path: '/browser/' + index }
}

function commandIndex(args) {
  const [method, path, id] = args
  if (method === 'env' && (args.length === 3 || args.length === 4)) return tools.indexOf('/' + path + '/' + id)
  if (!browser && method === 'service' && path === 'status' && args.length === 2) return operations.length
  if (!browser) return args.length === 2 ? operations.findIndex(op => op.method === method && op.path === path) : -1
  if (method === 'browser') {
    if (path === 'observe' && args.length === 2) return 0
    if (path === 'click' && args.length === 3 && /^[1-9]\d*$/.test(id)) return Number(id)
  }
  return -1
}

async function call({ method, path }, input) {
  const response = await new Promise((resolve, reject) => {
    request({
      socketPath: input === undefined ? '/run/task.sock' : '/run/component.sock', agent: false, method, path,
      ...(input !== undefined && { headers: { 'Content-Type': 'application/json' } }),
    }, resolve).on('error', reject).end(input)
  })
  return { status: response.statusCode, body: (await buffer(response)).toString('utf8') }
}

// One command argument is at most 128 KiB on the supported Linux hosts.
// Pin one regular file directly under the shared tmpfs. No guest path or
// file descriptor can redirect the relay into the model or host namespace.
function readArgument(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error()
    const bytes = Buffer.alloc(stat.size)
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) throw new Error()
      offset += count
    }
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    JSON.parse(value)
    return value
  } finally {
    closeSync(fd)
  }
}

// Codex commands cannot connect even to Unix sockets. Use an empty directory
// on the shared tmpfs as a one-shot request, claimed by rmdir.
export function startTaskRelay() {
  async function accept(name) {
    const match = /^hg-task-[a-f0-9-]{36}-(c?)(\d+)$/.exec(name)
    const op = match && operation(Number(match[2]), match[1])
    if (!op) return
    const path = '/tmp/' + name
    try {
      rmdirSync(path)
    } catch {
      // The claim itself triggers a second notification.
      return
    }
    let result
    try {
      const input = match[1] ? readArgument(path + '.input') : undefined
      result = await call(op, input).catch(() => null)
    } catch {
      result = { status: 400, body: JSON.stringify({ error: '无效的环境工具参数。' }) }
    }
    try {
      await writeFile(path + '.tmp', JSON.stringify(result), { flag: 'wx', mode: 0o600 })
      await rename(path + '.tmp', path + '.reply')
    } catch {
      // A response may be undeliverable (e.g. a full tmpfs). Revoke
      // this attempt instead of allowing an ambiguous write to be retried.
      process.exit(1)
    }
  }
  try {
    watch('/tmp', (event, name) => {
      if (event === 'rename') void accept(name)
    })
  } catch (error) {
    // Linux shares the watch quota across processes of a user. The same
    // atomic claim protects each dispatch when notifications are unavailable.
    if (error.code !== 'ENOSPC') throw error
    setInterval(() => {
      for (const name of readdirSync('/tmp')) if (name.startsWith('hg-task-')) void accept(name)
    }, 50).unref()
  }
}

async function relayed(index, input) {
  const name = 'hg-task-' + randomUUID() + '-' + (input === undefined ? '' : 'c') + index
  const path = '/tmp/' + name
  // Subscribe before publishing the request. Use the terminal's cancellation
  // and lifetime for this local IPC, without a separate wall-clock budget.
  if (input !== undefined) writeFileSync(path + '.input', input, { flag: 'wx', mode: 0o600 })
  const watcher = changes('/tmp', { overflow: 'error' })
  try {
    const first = watcher.next()
    mkdirSync(path)
    try {
      let event = await first
      while (!event.done && event.value.filename !== name + '.reply') event = await watcher.next()
      if (event.done) throw new Error()
    } catch (error) {
      if (error.code !== 'ENOSPC') throw error
      // A request can already be in progress. Wait for that exact reply.
      while (!existsSync(path + '.reply')) await wait(50)
    }
    const reply = readFileSync(path + '.reply', 'utf8')
    unlinkSync(path + '.reply')
    return JSON.parse(reply)
  } finally {
    await watcher.return()
    if (input !== undefined) unlinkSync(path + '.input')
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const component = args[0] === 'env'
  const bytes = component && args.at(-1) === '--bytes'
  if (bytes) args.pop()
  const index = commandIndex(args)
  const op = operation(index, component)
  const input = component ? args[3] ?? '{}' : undefined
  if (!op) {
    console.error(component ? '请使用 env 组件名 工具名，后接可选 JSON 参数。' +
      (tools.length ? '可用命令有 ' + tools.map(path => 'env ' + path.slice(1).replace('/', ' ')).join('、') : '未提供组件工具。')
      : browser ? '请使用 browser observe，或用 browser click 加上可见按钮的 id。'
      : '请选择题面列出的任务服务方法和路径，无需请求体。')
    process.exitCode = 2
  } else {
    let dispatched = false
    try {
      if (component) JSON.parse(input)
      dispatched = true
      const result = existsSync('/run/actor-bridge.ts') ? await relayed(index, input) : await call(op, input)
      if (!result) throw new Error()
      if (result.status === 200 || (component && result.status >= 400 && result.status < 500)) {
        if (bytes && result.status === 200) {
          const { dataBase64 } = JSON.parse(result.body)
          const data = typeof dataBase64 === 'string' && Buffer.from(dataBase64, 'base64')
          if (!data || data.toString('base64') !== dataBase64) {
            console.error('工具已返回，结果缺少有效的 dataBase64，无法使用 --bytes。请先核对操作结果。')
            process.exitCode = 1
          } else process.stdout.write(data)
        } else if (bytes) process.stderr.write(result.body)
        else process.stdout.write(result.body)
        if (result.status !== 200) process.exitCode = 1
      } else {
        const hint = component || result.status >= 500 ? '，操作结果未知，请核实状态，避免重复提交。'
          : result.status !== 409 ? ''
          : browser ? '，请等待当前操作完成，再用 browser observe 查看可用按钮。'
          : '，本次操作未生效。用 service status 查看可用操作和已执行记录。'
        console.error('任务服务返回 HTTP ' + result.status + hint)
        process.exitCode = 1
      }
    } catch (error) {
      const invalid = !dispatched && error instanceof SyntaxError
      console.error(invalid ? '环境工具的参数必须是有效的 JSON。' :
        '未能确认任务服务响应，请先核实状态，避免重复提交。')
      process.exitCode = invalid ? 2 : 1
    }
  }
}
