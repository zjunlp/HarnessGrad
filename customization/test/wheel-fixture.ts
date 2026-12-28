import { createHash } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'

export function wheel(name: string, version: string, code: string, requirement?: string) {
  const dist = name + '-' + version + '.dist-info/'
  const files = {
    [name + '.py']: strToU8(code),
    [dist + 'WHEEL']: strToU8('Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n'),
    [dist + 'METADATA']: strToU8('Metadata-Version: 2.1\nName: ' + name + '\nVersion: ' + version + '\n' +
      (requirement ? 'Requires-Dist: ' + requirement + '\n' : '')),
  }
  const record = Object.entries(files).map(([path, bytes]) =>
    path + ',sha256=' + createHash('sha256').update(bytes).digest('base64url') + ',' + bytes.length + '\n').join('')
  files[dist + 'RECORD'] = strToU8(record + dist + 'RECORD,,\n')
  return zipSync(files)
}
