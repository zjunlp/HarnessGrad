import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlannerRequest } from './planner.ts'
import type { PiResult } from './planner-audit.ts'
import { rejectionHint } from './tool-rejection.ts'

// Pi's generic description refers to a local documentation path and raw
// source. The model must use the encoding of the actual wire declaration.
const usage = 'Write only the body of an async JavaScript function, without code fences or another JSON wrapper. ' +
  'Combine read-only calls with await tools.name(args), one object per call. ' +
  'Use returned objects and arrays directly. Call JSON.parse only on complete JSON strings. ' +
  'Return a value or use text(value). List tools with ALL_TOOLS, check arguments with return await api("name"). ' +
  'For one lookup, call the tool directly.'

export function describeScripts(declarations: unknown) {
  if (!Array.isArray(declarations)) return declarations
  return declarations.map(entry => {
    // Responses declares the tool inline. Chat nests it under its type.
    const type = entry?.type
    if (type !== 'function' && type !== 'custom') return entry
    const tool = entry[type] ?? entry
    if (tool.name !== 'codemode') return entry
    const encoding = type === 'custom' ? 'Send raw JavaScript. ' : 'Pass {code: string} with JavaScript in code. '
    const described = { ...tool, description: encoding + usage }
    return entry[type] ? { ...entry, [type]: described } : described
  })
}

// Pi can spill a large output to a file in the SDK process. The role has no
// access to that directory. Preserve the preview, including business paths.
export function hideSpill(item: PiResult) {
  const path = item.details?.fullOutputPath
  if (item.toolName !== 'codemode') return
  for (const [index, part] of item.content.entries()) {
    if (part.type !== 'text') continue
    if (typeof path === 'string' && path)
      part.text = part.text.replaceAll('[Full output: ' + path + ' (read with offset/limit)]',
        '[脚本输出已截断。可在脚本中筛选，或直接调用原工具分段读取。]')
    // The SDK appends a storage label to the preceding text for each
    // image, sometimes after a spill notice. Preserve actual image data.
    if (item.content[index + 1]?.type !== 'image') continue
    const start = part.text.lastIndexOf('[Image ')
    if (start < 0 || !part.text.endsWith(']')) continue
    const label = part.text.slice(start)
    if (label.startsWith('[Image saved to ' + join(tmpdir(), 'pi-codemode-')) ||
        /^\[Image \(image\/[^\n]+\) could not be saved: /.test(label))
      part.text = part.text.slice(0, start) + '[脚本附图]'
  }
}

type Tools = PlannerRequest['tools']

// Read the final QuickJS stack without forwarding the message or earlier output. The
// script can set its own stack, so these hints must never drive decisions.
function scriptDiagnostic(text?: string) {
  if (typeof text !== 'string') return ''
  const lines = text.split('\n')
  const header = lines.findLastIndex(line => /^\w*Error:/.test(line))
  if (header < 0) return ''
  const type = /^(SyntaxError|TypeError|ReferenceError|RangeError):/.exec(lines[header])?.[1]
  if (!type) return ''
  let parse = false
  for (const line of lines.slice(header + 1)) {
    if (!/^\s+at /.test(line)) break
    if (line.trim() === 'at parse (native)') parse = true
    // First-line columns include the wrapper in Pi. Report only source lines.
    const source = /^\s+at codemode\.js:([1-9]\d{0,4}):\d+$/.exec(line)
    const location = source ?? /^\s+at .+ \(codemode\.js:([1-9]\d{0,4}):\d+\)$/.exec(line)
    if (!location) continue
    const where = 'Pi 报告 ' + type + '，位置在脚本第 ' + location[1] + ' 行。'
    if (parse) return where + '此处调用了内置 parse。若在解析 JSON，请确认输入是完整字符串，对象和数组可直接使用。'
    if (type === 'SyntaxError' && source)
      return where + '请检查该行及之前的语法，位置超出最后一行时检查脚本末尾。'
    if (type === 'TypeError') return where + '请检查是否有调用参数或返回值类型不匹配。'
    return where
  }
  return ''
}

// Do not forward the exception message or stack, script, previews, peer
// output or arbitrary names from Pi. Only emit known categories and fields.
export function scriptHint(item: PiResult, tools: Tools, active: Set<string>) {
  const nested = Array.isArray(item.details?.calls) ? item.details.calls : []
  const issues = new Set<string>()
  const read = new Set<string>()
  for (const call of nested) {
    const tool = tools.find(t => t.name === call?.name)
    if (!tool) continue
    if (call.status === 'ok') read.add(tool.name)
    else if (call.status === 'error') {
      const error = typeof call.error === 'string' ? call.error : ''
      if (error.startsWith('Validation failed') || error.includes('\n  - '))
        issues.add(rejectionHint(tool, error))
      else issues.add('脚本内调用 ' + tool.name + ' 未成功。')
    }
  }
  const last = item.content.findLast(part => part.type === 'text')?.text
  const direct = tools.filter(t => active.has(t.name) && (read.has(t.name) ||
    nested.some(call => call?.name === t.name && call.status === 'error'))).map(t => t.name)
  return [
    'codemode 执行失败。' + scriptDiagnostic(last),
    ...issues,
    ...(read.size ? ['已调用 ' + [...read].join('、') + '。请先查看返回值的类型和字段。'] : []),
    ...(read.has('read_tool_result') ? ['分页结果的 content 是片段，按 nextOffset 拼齐后再解析。'] : []),
    '可直接调用' + (direct.length ? ' ' + direct.join('、') + ' ' : '当前会话的工具') +
      '查看结果，或修正脚本。脚本只允许调用已列出的只读工具，参数为一个对象。',
  ].join('')
}
