import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'

// Callers resolve the root first. Never follow links inside a package.
export function readRegular(path: string) {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error('目录文件无效。')
  return readFileSync(path)
}

export function checkMit(license: string) {
  const copyright = /^Copyright \(c\) .+$/m
  const terms = (text: string) => text.trim().replace(copyright, '').replace(/\s+/g, ' ')
  const template = readRegular(resolve(import.meta.dirname, '../../LICENSE'))
  const text = new TextDecoder('utf-8', { fatal: true }).decode(template)
  if (!copyright.test(license) || terms(license) !== terms(text)) throw new Error('许可不匹配。')
}
