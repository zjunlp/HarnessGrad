import { createHash, type Hash } from 'node:crypto'
import { extname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

// Read one logical record at a time. A quoted newline belongs to its cell.
function* csv(source: string) {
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

function compareCsv(expected: string, actual: string) {
  const rows = csv(actual)
  let position = 0
  for (const reference of csv(expected)) {
    position++
    const row = rows.next()
    if (row.done) return `CSV 缺少第 ${position} 行。`
    if (reference.length !== row.value.length) return `CSV 第 ${position} 行的列数不同。`
    const column = reference.findIndex((cell, i) => cell !== row.value[i])
    if (column !== -1) return `CSV 第 ${position} 行第 ${column + 1} 列的内容不同。`
  }
  if (!rows.next().done) return `CSV 多出第 ${position + 1} 行。`
}

// Use the token spelling exposed by Node's JSON reviver, since converting both
// values to IEEE-754 first can make distinct identifiers compare equal.
class Decimal {
  coefficient: string
  exponent: bigint

  constructor(source: string) {
    const [base, power = '0'] = source.split(/[eE]/)
    const [whole, fraction = ''] = base.replace(/^-/, '').split('.')
    const digits = (whole + fraction).replace(/^0+/, '')
    let end = digits.length
    while (digits[end - 1] === '0') end--
    this.coefficient = end === 0 ? '0' : (base.startsWith('-') ? '-' : '') + digits.slice(0, end)
    this.exponent = end === 0 ? 0n : BigInt(power) + BigInt(digits.length - end - fraction.length)
  }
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

function compareJson(expected: string, actual: string) {
  const left = json(expected)
  const right = json(actual)
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return 'JSON 数组长度不同。'
    const index = left.findIndex((item, i) => !isDeepStrictEqual(item, right[i]))
    if (index !== -1) return `JSON 数组第 ${index + 1} 项的类型或内容不同。`
  } else if (!isDeepStrictEqual(left, right)) {
    return 'JSON 的字段、类型或值不同。'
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

export function inputDigest(path: string, body: string): string {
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
function formatError(extension: string, error: unknown) {
  if (extension === '.json') return 'JSON 格式无效或包含重复字段。'
  return error instanceof Error && error.message.startsWith('CSV ') ? error.message : 'CSV 格式无效。'
}

export function validateExpectedFile(path: string, expected: string): void {
  const extension = extname(path).toLowerCase()
  try {
    if (extension === '.json') json(expected)
    if (extension === '.csv') for (const _ of csv(expected)) { /* validate every record */ }
  } catch (error) {
    throw new Error('期望文件中的 ' + formatError(extension, error))
  }
}

export function compareFile(path: string, expected: string, actual: string): string | undefined {
  const extension = extname(path).toLowerCase()
  try {
    if (extension === '.csv') return compareCsv(expected, actual)
    if (extension === '.json') return compareJson(expected, actual)
  } catch (error) {
    return formatError(extension, error)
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

export function sameInputShape(path: string, sample: string, proposed: string): boolean {
  try {
    const extension = extname(path).toLowerCase()
    if (extension === '.json') return shape(json(sample)) === shape(json(proposed))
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
