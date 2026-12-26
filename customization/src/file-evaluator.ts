import { FileValidationError } from './file-validation.ts'
import { extname } from 'node:path'
import type { FileEvaluator } from '../contract.ts'

export type Structured = Extract<FileEvaluator, { kind: 'csv' | 'json' }>

// No user code, credentials or model access in the evaluator. Reject unknown
// fields rather than silently ignoring a misspelled tolerance or primary key.
export function fileEvaluator(path: string, rule?: FileEvaluator, encoding?: 'base64'): FileEvaluator {
  if (rule === undefined) {
    if (encoding) return { kind: 'bytes' }
    const suffix = extname(path).toLowerCase()
    return { kind: suffix === '.csv' ? 'csv' : suffix === '.json' ? 'json' : 'text' }
  }
  if (
    !rule ||
    typeof rule !== 'object' ||
    Array.isArray(rule) ||
    !Object.hasOwn(rule, 'kind') ||
    !['text', 'bytes', 'csv', 'json'].includes(rule.kind)
  )
    throw new FileValidationError('文件判定方式仅支持 text、bytes、csv 和 json。')
  if ((rule.kind === 'bytes') !== (encoding === 'base64'))
    throw new FileValidationError('二进制文件须使用 base64 编码和 bytes 字节比对。')
  const keys = ['kind']
  if (rule.kind === 'csv' || rule.kind === 'json') {
    keys.push('absoluteTolerance', 'relativeTolerance', 'key')
    if (
      rule.key !== undefined &&
      (typeof rule.key !== 'string' ||
        !rule.key.trim() ||
        !rule.key.isWellFormed() ||
        rule.key.includes('\0'))
    )
      throw new FileValidationError('文件判定主键必须是非空字段名。')
    for (const n of [rule.absoluteTolerance, rule.relativeTolerance])
      if (n !== undefined && (!Number.isFinite(n) || n < 0)) throw new FileValidationError('文件数值容差必须是非负有限数。')
  }
  if (Object.keys(rule).some((key) => !keys.includes(key))) throw new FileValidationError('文件判定方式包含不支持的参数。')
  return rule
}

// Round-trip rejects permissive Buffer decoding of whitespace, URL-safe
// spellings, missing padding and non-zero unused bits.
export function isBase64(body: unknown): body is string {
  return (
    typeof body === 'string' &&
    body.length % 4 === 0 &&
    Buffer.from(body, 'base64').toString('base64') === body
  )
}

// Preserve the lexical precision of JSON numbers, including integers above
// 2^53, underflowing fractions and exponents larger than Number.MAX_VALUE.
export class Decimal {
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

type Magnitude = { digits: string; exponent: bigint }
function magnitude(n: Decimal): Magnitude {
  return { digits: n.coefficient.replace(/^-/, ''), exponent: n.exponent }
}
const order = (x: Magnitude) => BigInt(x.digits.length) + x.exponent

function compare(a: Magnitude, b: Magnitude) {
  if (a.digits === '0' || b.digits === '0') return Number(b.digits === '0') - Number(a.digits === '0')
  const difference = order(a) - order(b)
  if (difference !== 0n) return difference < 0n ? -1 : 1
  const x = a.digits.padEnd(b.digits.length, '0')
  const y = b.digits.padEnd(a.digits.length, '0')
  return x === y ? 0 : x < y ? -1 : 1
}

// Compare a with b+c without materializing the zeroes in e.g. 1e100000000.
// Subtract the larger summand only when its leading digit lies within one
// place of a. Padding then depends on the input lengths, never the exponent.
function compareSum(a: Magnitude, b: Magnitude, c: Magnitude): number {
  if (compare(b, c) < 0) return compareSum(a, c, b)
  const first = compare(a, b)
  if (c.digits === '0') return first
  if (first <= 0) return -1
  if (order(a) > order(b) + 1n) return 1
  const exponent = a.exponent < b.exponent ? a.exponent : b.exponent
  const integer = (x: Magnitude) => BigInt(x.digits + '0'.repeat(Number(x.exponent - exponent)))
  return compare({ digits: String(integer(a) - integer(b)), exponent }, c)
}

export function equalNumber(expected: Decimal, actual: Decimal, rule: Structured) {
  if (expected.coefficient === actual.coefficient && expected.exponent === actual.exponent) return true
  if (!rule.absoluteTolerance && !rule.relativeTolerance) return false
  const x = magnitude(expected)
  const y = magnitude(actual)
  let limit = magnitude(new Decimal(String(rule.absoluteTolerance ?? 0)))
  if (rule.relativeTolerance) {
    const ratio = magnitude(new Decimal(String(rule.relativeTolerance)))
    const product = {
      digits: String(BigInt(x.digits) * BigInt(ratio.digits)),
      exponent: x.exponent + ratio.exponent,
    }
    if (compare(product, limit) > 0) limit = product
  }
  if (expected.coefficient.startsWith('-') !== actual.coefficient.startsWith('-'))
    return compareSum(limit, x, y) >= 0
  return compare(x, y) >= 0 ? compareSum(x, y, limit) <= 0 : compareSum(y, x, limit) <= 0
}

const numericCell = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/
export function equalCell(expected: string, actual: string, rule: Structured) {
  if (expected === actual) return true
  // Preserve identifiers such as 0012. No implicit trimming or conversion of
  // text unless a numeric comparison was explicitly requested.
  if (rule.absoluteTolerance === undefined && rule.relativeTolerance === undefined) return false
  return (
    numericCell.test(expected) &&
    numericCell.test(actual) &&
    equalNumber(new Decimal(expected), new Decimal(actual), rule)
  )
}
