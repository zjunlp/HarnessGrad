import { closeSync, constants as fs, fstatSync, openSync, readSync } from 'node:fs'
import { extname } from 'node:path'
import { sha256 } from './store.ts'

const types = new Map(Object.entries({
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
  txt: 'text/plain; charset=utf-8', svg: 'image/svg+xml', wasm: 'application/wasm', ico: 'image/x-icon',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
}))

export function publicPath(path: string): boolean {
  return path.split('/').every(part => !!part && !part.startsWith('.') && !/[\\\x00-\x1f\x7f]/.test(part))
}

// Pin each ancestor before resolving the next name, even while the actor
// renames files or directories. Never open a concatenated path in the checkout.
function readAsset(repo: string, file: string, limit: number) {
  if (!publicPath(file)) return
  const flags = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK
  const parts = file.split('/')
  const descriptors: number[] = []
  try {
    let fd = openSync(repo, flags | fs.O_DIRECTORY)
    descriptors.push(fd)
    const device = fstatSync(fd).dev
    for (const [i, name] of parts.entries()) {
      fd = openSync('/proc/self/fd/' + fd + '/' + name, flags | (i === parts.length - 1 ? 0 : fs.O_DIRECTORY))
      descriptors.push(fd)
      if (fstatSync(fd).dev !== device) return
    }
    const before = fstatSync(fd)
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) return
    const bytes = Buffer.alloc(before.size)
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) return
      offset += count
    }
    const after = fstatSync(fd)
    if (after.nlink === 1 && after.ctimeMs === before.ctimeMs && after.size === bytes.length) return bytes
  } catch {
    // Missing files and disallowed files are indistinguishable in the page.
  } finally {
    for (const fd of descriptors) closeSync(fd)
  }
}

export function staticSite(repo: string, root: string, limit: number) {
  const seen = new Map<string, string | undefined>()
  let changed = false
  let documentLoaded = false
  return {
    serve(path: string, navigation: boolean) {
      if (navigation) {
        seen.clear()
        changed = documentLoaded = false
      }
      const file = (root === '.' ? '' : root + '/') + path.slice(1) + (path.endsWith('/') ? 'index.html' : '')
      const contentType = types.get(extname(file).slice(1).toLowerCase())
      if (!contentType || !publicPath(file)) return
      const body = readAsset(repo, file, limit)
      const hash = body && sha256(body)
      if (seen.has(file) && seen.get(file) !== hash) changed = true
      seen.set(file, hash)
      if (!body) return
      if (navigation) documentLoaded = true
      return { contentType, body }
    },
    current() {
      if (!documentLoaded || changed) return false
      for (const [file, hash] of seen) {
        const bytes = readAsset(repo, file, limit)
        if ((bytes && sha256(bytes)) !== hash) return false
      }
      return true
    },
  }
}
