import { isUtf8 } from 'node:buffer'
import { createHash, type Hash } from 'node:crypto'
import { extname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { FileEvaluator } from '../contract.ts'
import { Decimal, equalCell, equalNumber, fileEvaluator, isBase64, type Structured } from './file-evaluator.ts'

// Read one logical record at a time. A quoted newline belongs to its cell.
export function* csv(source: string) {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!text) throw new Error('CSV 为空。')
  let i = 0
  let width: number | undefined
  let record = 0
  while (i < text.length) {
    record++
    const row = []
    for (;;) {
      const start = i
      if (text[i] === '"') {
        i++
        while (i < text.length && (text[i] !== '"' || text[i + 1] === '"')) i += text[i] === '"' ? 2 : 1
        if (text[i] !== '"') throw new Error(`CSV 第 ${record} 行的引号未闭合。`)
        row.push(text.slice(start + 1, i).replace(/""/g, '"'))
        i++
      } else {
        while (i < text.length && ![',', '\n', '"'].includes(text[i])) i++
        row.push(text.slice(start, i))
      }
      const delimiter = text[i++]
      if (delimiter === undefined || delimiter === '\n') break
      if (delimiter !== ',') throw new Error(`CSV 第 ${record} 行的引号格式无效。`)
    }
    width ??= row.length
    if (width !== row.length) throw new Error(`CSV 第 ${record} 行的列数与首行不一致。`)
    yield row
  }
}

class KeyError extends Error {}

function keyed<T>(rows: Iterable<T>, key: (row: T) => string | undefined, kind: 'CSV' | 'JSON') {
  const result = new Map<string, T>()
  for (const row of rows) {
    const id = key(row)
    if (!id?.trim() || result.has(id)) {
      const place = kind === 'CSV' ? `CSV 第 ${result.size + 2} 行` : `JSON 第 ${result.size + 1} 项`
      throw new KeyError(place + (id?.trim() ? '主键重复。' : '主键缺失、为空或类型无效。'))
    }
    result.set(id, row)
  }
  return result
}

function csvTable(body: string, key: string) {
  const rows = csv(body)
  const header = rows.next().value!
  const column = header.indexOf(key)
  if (column < 0 || header.lastIndexOf(key) !== column)
    throw new KeyError('CSV 表头必须恰好包含一个指定的主键列。')
  return { header, records: keyed(rows, row => row[column], 'CSV') }
}

function compareCsv(expected: string, actual: string, rule: Structured) {
  const different = (reference: string[], row: string[], position: number) => {
    if (reference.length !== row.length) return 'CSV 第 ' + position + ' 行的列数不同。'
    const column = reference.findIndex((cell, i) =>
      position === 1 ? cell !== row[i] : !equalCell(cell, row[i], rule))
    if (column !== -1) return 'CSV 第 ' + position + ' 行第 ' + (column + 1) + ' 列的内容不同。'
  }
  if (rule.key) {
    const left = csvTable(expected, rule.key)
    const right = csvTable(actual, rule.key)
    if (!isDeepStrictEqual(left.header, right.header)) return 'CSV 表头或列顺序不同。'
    if (left.records.size !== right.records.size) return 'CSV 数据行数不同。'
    let position = 1
    // Report a location in the delivered file. The reference can be sorted
    // differently, and the tolerance is always relative to its value.
    for (const [id, row] of right.records) {
      position++
      const reference = left.records.get(id)
      if (!reference) return `CSV 第 ${position} 行的主键不匹配。`
      const reason = different(reference, row, position)
      if (reason) return reason
    }
    return
  }
  const rows = csv(actual)
  let position = 0
  for (const reference of csv(expected)) {
    position++
    const row = rows.next()
    if (row.done) return 'CSV 缺少第 ' + position + ' 行。'
    const reason = different(reference, row.value, position)
    if (reason) return reason
  }
  if (!rows.next().done) return 'CSV 多出第 ' + (position + 1) + ' 行。'
}

function json(source: string): unknown {
  const text = source.replace(/^\uFEFF/, '')
  let fields = 0
  const parsed = JSON.parse(text, (_key, value, context?: { source?: string }) => {
    if (typeof value === 'number') {
      if (!context?.source) throw new Error('缺少 JSON 数值的原始文本。')
      return new Decimal(context.source)
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) fields += Object.keys(value).length
    return value
  })
  // Every colon outside strings names a member. JSON.parse silently overwrites
  // duplicate keys, including names with equivalent Unicode escapes.
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++
    else if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === ':') fields--
  }
  if (fields !== 0) throw new Error('JSON 对象包含重复字段。')
  return parsed
}

function jsonTable(value: unknown, key: string) {
  if (!Array.isArray(value)) throw new KeyError('JSON 主键比对需要顶层对象数组。')
  return keyed(value, row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row instanceof Decimal || !Object.hasOwn(row, key)) return
    const field = row[key]
    if (typeof field === 'string' && field.trim()) return 's:' + field
    if (field instanceof Decimal) return 'n:' + field.coefficient + 'e' + field.exponent
  }, 'JSON')
}

// Compare in delivery order. Only the in-memory trail has field names. A
// mismatch is rendered using positions in the submitted file, never its data.
type JsonStep = number | string

function jsonDifference(
  expected: unknown,
  actual: unknown,
  rule: Structured,
  trail: JsonStep[],
): string | undefined {
  if (expected === actual) return
  if (expected instanceof Decimal && actual instanceof Decimal)
    return equalNumber(expected, actual, rule) ? undefined : '数值不符。'
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return '数组长度不同。'
    for (let i = 0; i < actual.length; i++) {
      trail.push(i)
      const issue = jsonDifference(expected[i], actual[i], rule, trail)
      if (issue) return issue
      trail.pop()
    }
    return
  }
  if (
    expected instanceof Decimal ||
    actual instanceof Decimal ||
    Array.isArray(expected) ||
    Array.isArray(actual) ||
    typeof expected !== typeof actual ||
    expected === null ||
    actual === null
  )
    return '类型不符。'
  if (typeof expected !== 'object' || typeof actual !== 'object') return '内容不同。'
  const names = Object.keys(actual)
  if (names.length < Object.keys(expected).length) return '对象缺少字段。'
  for (const name of names) {
    trail.push(name)
    if (!Object.hasOwn(expected, name)) return '字段与要求不符。'
    const issue = jsonDifference(
      (expected as Record<string, unknown>)[name],
      (actual as Record<string, unknown>)[name],
      rule,
      trail,
    )
    if (issue) return issue
    trail.pop()
  }
}

// Follow just the failing path through already validated JSON. Object.keys
// sorts integer-like properties, so only the original text gives reliable
// field positions. Skip quoted delimiters and nested siblings in one pass.
function jsonLocation(source: string, trail: JsonStep[]) {
  if (!trail.length) return 'JSON '
  let cursor = 0
  const steps: string[] = []
  for (const target of trail) {
    let depth = 0
    let index = 0
    let quoted = ''
    while (cursor < source.length) {
      const c = source[cursor++]
      if (c === '"') {
        const start = cursor - 1
        while (cursor < source.length && source[cursor] !== '"') cursor += source[cursor] === '\\' ? 2 : 1
        cursor++
        if (depth === 1 && typeof target === 'string') quoted = source.slice(start, cursor)
        continue
      }
      if (c === '{' || c === '[') depth++
      if (c === '}' || c === ']') depth--
      if (depth !== 1) continue
      if (c === ',') index++
      if (typeof target === 'number' ? index === target : c === ':' && JSON.parse(quoted) === target) break
    }
    steps.push(typeof target === 'number' ? `第 ${index + 1} 项` : `第 ${index + 1} 个字段`)
  }
  while (cursor < source.length && /\s/.test(source[cursor])) cursor++
  let line = 1
  let column = 1
  for (let i = 0; i < cursor; i++) {
    if (source[i] === '\r' || source[i] === '\n') {
      if (source[i] === '\r' && source[i + 1] === '\n') i++
      line++
      column = 1
    } else {
      if (source.codePointAt(i)! > 0xffff) i++
      column++
    }
  }
  return 'JSON ' + steps.join('的') + `（第 ${line} 行第 ${column} 列）`
}

function compareJson(expected: string, actual: string, rule: Structured) {
  const left = json(expected)
  const right = json(actual)
  if (rule.key) {
    const reference = jsonTable(left, rule.key)
    const rows = jsonTable(right, rule.key)
    if (reference.size !== rows.size) return 'JSON 数组长度不同。'
    let index = 0
    for (const [id, value] of rows) {
      const trail: JsonStep[] = [index++]
      if (!reference.has(id)) return jsonLocation(actual, trail) + '主键不匹配。'
      const issue = jsonDifference(reference.get(id), value, rule, trail)
      if (issue) return jsonLocation(actual, trail) + issue
    }
  } else {
    const trail: JsonStep[] = []
    const issue = jsonDifference(left, right, rule, trail)
    if (issue) return jsonLocation(actual, trail) + issue
  }
}

// Keep identity and grading on the same parser. Object order and the spelling
// of decimal numbers do not create new evidence. Delimiters preserve types,
// array order and the boundary between adjacent values.
function hashJson(hash: Hash, value: unknown) {
  if (value instanceof Decimal) {
    hash.update(value.coefficient + 'e' + value.exponent)
  } else if (Array.isArray(value)) {
    hash.update('[')
    for (const element of value) {
      hashJson(hash, element)
      hash.update(',')
    }
    hash.update(']')
  } else if (value && typeof value === 'object') {
    hash.update('{')
    for (const key of Object.keys(value).sort()) {
      hash.update(JSON.stringify(key)).update(':')
      hashJson(hash, (value as Record<string, unknown>)[key])
      hash.update(',')
    }
    hash.update('}')
  } else {
    hash.update(JSON.stringify(value))
  }
}

export function inputDigest(path: string, body: string, encoding?: 'base64'): string {
  if (encoding === 'base64') {
    const bytes = Buffer.from(body, 'base64')
    if (!isUtf8(bytes) || bytes.includes(0)) return createHash('sha256').update('bytes:').update(bytes).digest('hex')
    // Relabelling the same input as binary must not create new evidence.
    body = bytes.toString('utf8')
  }
  const extension = extname(path).toLowerCase()
  try {
    if (extension === '.csv') {
      const hash = createHash('sha256').update('csv:')
      for (const row of csv(body)) hash.update(JSON.stringify(row)).update('\n')
      return hash.digest('hex')
    }
    if (extension === '.json') {
      const hash = createHash('sha256').update('json:')
      hashJson(hash, json(body))
      return hash.digest('hex')
    }
  } catch {
    // Malformed input can itself be the subject of a repair task.
  }
  return createHash('sha256').update('text:').update(body).digest('hex')
}

// Native JSON parser errors can contain snippets of the private reference.
function formatError(kind: FileEvaluator['kind'], error: unknown) {
  if (error instanceof KeyError) return error.message
  if (kind === 'json') return 'JSON 格式无效或包含重复字段。'
  return error instanceof Error && error.message.startsWith('CSV ') ? error.message : 'CSV 格式无效。'
}

export function validateExpectedFile(path: string, expected: string, rule = fileEvaluator(path)): void {
  if (rule.kind === 'bytes' && !isBase64(expected)) throw new Error('期望文件必须使用规范的 Base64 编码。')
  try {
    if (rule.kind === 'json') {
      const value = json(expected)
      if (rule.key) jsonTable(value, rule.key)
    }
    if (rule.kind === 'csv') {
      if (rule.key) csvTable(expected, rule.key)
      else for (const _ of csv(expected)) { /* validate every record */ }
    }
  } catch (error) {
    throw new Error('期望文件中的 ' + formatError(rule.kind, error))
  }
}

export function compareFile(path: string, expected: string, actual: string, rule = fileEvaluator(path)): string | undefined {
  try {
    if (rule.kind === 'csv') return compareCsv(expected, actual, rule)
    if (rule.kind === 'json') return compareJson(expected, actual, rule)
    if (rule.kind === 'bytes') {
      if (!isBase64(actual)) return '二进制文件编码无效。'
      // A canonical Base64 spelling is a one-to-one encoding of its bytes.
      return expected === actual ? undefined : '二进制文件的字节内容不同。'
    }
  } catch (error) {
    return formatError(rule.kind, error)
  }
  const received = actual[Symbol.iterator]()
  let position = 1
  for (const character of expected) {
    if (received.next().value !== character) return `文本第 ${position} 个字符不同或缺失。`
    position++
  }
  if (!received.next().done) return `文本从第 ${position} 个字符起有多余内容。`
}

// Repeated JSON records may vary in number. Preserve the set of record shapes,
// including nested fields and primitive types, independently of object order.
function shape(value: unknown): string {
  if (value instanceof Decimal) return 'number'
  if (Array.isArray(value)) return '[' + [...new Set(value.map(shape))].sort().join(',') + ']'
  if (!value || typeof value !== 'object') return value === null ? 'null' : typeof value
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + shape((value as Record<string, unknown>)[key])).join(',') + '}'
}

type InputPair = { sample: Record<string, string>; proposed: Record<string, string> }

function dictionary(value: unknown) {
  const object = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Decimal)
  if (!object(value)) return
  let signature: string | undefined
  const keys = new Set<string>()
  for (const [key, row] of Object.entries(value)) {
    if (!key.trim() || !object(row) || !Object.keys(row).length) return
    const current = shape(row)
    if (signature !== undefined && current !== signature) return
    signature = current
    keys.add(key)
  }
  if (signature !== undefined) return { keys, signature }
}

// Keep only columns whose entire contents match dictionary keys as written.
// A varying column provides evidence of a relationship. A constant alone
// might be a coincidental match to a fixed JSON field.
function linkedColumns(source: string, keys: Set<string>) {
  const rows = csv(source)
  rows.next() // Header
  const first = rows.next().value
  const columns = new Map<number, boolean>()
  if (!first) return columns
  first.forEach((cell, i) => {
    if (keys.has(cell)) columns.set(i, false)
  })
  for (const row of rows) {
    for (const i of columns.keys()) {
      if (!keys.has(row[i])) columns.delete(i)
      else if (row[i] !== first[i]) columns.set(i, true)
    }
  }
  return columns
}

function sameLinkedDictionary(before: unknown, after: unknown, inputs: InputPair) {
  const original = dictionary(before)
  const next = dictionary(after)
  if (!original || !next || original.signature !== next.signature) return false
  let linked = false
  for (const [name, body] of Object.entries(inputs.sample)) {
    if (extname(name).toLowerCase() !== '.csv') continue
    const links = [...linkedColumns(body, original.keys)].filter(([, varies]) => varies)
    if (!links.length) continue
    const current = linkedColumns(inputs.proposed[name], next.keys)
    if (links.some(([column]) => !current.has(column))) return false
    linked = true
  }
  return linked
}

export function sameInputShape(path: string, sample: string, proposed: string, inputs?: InputPair): boolean {
  try {
    const extension = extname(path).toLowerCase()
    if (extension === '.json') {
      const before = json(sample)
      const after = json(proposed)
      return shape(before) === shape(after) || (!!inputs && sameLinkedDictionary(before, after, inputs))
    }
    if (extension === '.csv') {
      const rows = csv(proposed)
      if (!isDeepStrictEqual(csv(sample).next().value, rows.next().value)) return false
      for (const _ of rows) { /* check each record width */ }
    }
    return true
  } catch {
    return false
  }
}
