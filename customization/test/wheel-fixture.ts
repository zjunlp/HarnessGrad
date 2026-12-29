import type { TestContext } from 'node:test'
import { join } from 'node:path'
import https from 'node:https'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'

export function offlineWheels(t: TestContext, root: string) {
  const saved = process.env
  process.env = { ...saved, HG_CUSTOMIZATION_DIR: join(root, 'private'), HG_CUSTOMIZATION_WHEELHOUSE: root }
  delete process.env.HG_CUSTOMIZATION_ONLINE_PACKAGES
  t.after(() => { process.env = saved })
}

export function wheel(name: string, version: string, code: string, requirement?: string, resources: Record<string, string> = {}) {
  const dist = name + '-' + version + '.dist-info/'
  const files = {
    [name + '.py']: strToU8(code),
    [dist + 'WHEEL']: strToU8('Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n'),
    [dist + 'METADATA']: strToU8('Metadata-Version: 2.1\nName: ' + name + '\nVersion: ' + version + '\n' +
      (requirement ? 'Requires-Dist: ' + requirement + '\n' : '')),
  }
  for (const [path, text] of Object.entries(resources)) files[path] = strToU8(text)
  const record = Object.entries(files).map(([path, bytes]) =>
    path + ',sha256=' + createHash('sha256').update(bytes).digest('base64url') + ',' + bytes.length + '\n').join('')
  files[dist + 'RECORD'] = strToU8(record + dist + 'RECORD,,\n')
  return zipSync(files)
}

export function mockSource(t: TestContext, onRequest?: (url: URL) => void) {
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  delete process.env.HG_CUSTOMIZATION_WHEELHOUSE
  process.env.HG_CUSTOMIZATION_ONLINE_PACKAGES = '1'
  const files = new Map([
    ['accumulator', wheel('accumulator', '1', 'import part', 'part==1')],
    ['part', wheel('part', '1', 'n=1')],
  ])
  const received: string[] = []
  t.mock.method(https, 'get', (url: URL, _: unknown, done: (stream: Readable) => void) => {
    received.push(url.href)
    onRequest?.(url)
    const key = url.pathname.split('/')[2]
    const data = files.get(key)!
    const filename = key + '-1-py3-none-any.whl'
    const record = {
      filename, url: 'https://files.pythonhosted.org/packages/' + key + '/' + filename,
      hashes: { sha256: createHash('sha256').update(data).digest('hex') },
    }
    const body = url.hostname === 'pypi.org'
      ? JSON.stringify({ name: key, files: [record], meta: { 'api-version': '1.0' } })
      : data
    const response = Object.assign(Readable.from([body]), { statusCode: 200, headers: {} })
    done(response)
    return response
  })
  return { received, files }
}
