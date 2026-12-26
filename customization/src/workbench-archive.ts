// ZipPassThrough emits synchronously. Drain each push before reading another
// SQLite chunk so a slow client never buffers a whole turn in memory.
import { Zip, ZipPassThrough } from 'fflate'
import { projectFilePath, WorkbenchFileError } from './workbench-files.ts'

type Entry = { path: string; size: number; chunks(): Iterable<Buffer> }
type Names = Map<string, { name: string; children?: Names }>
// ZIP32 reserves the all-ones count for ZIP64.
export const zip32Files = 0xfffe

export function turnZip() {
  const entries: Entry[] = []
  const names: Names = new Map()
  const unsafe = () => new WorkbenchFileError(409, '文件名无法安全打包或解压后会重名，请分别下载。')
  const tooLarge = () => new WorkbenchFileError(413, '超出 ZIP 格式限制，请少选一些文件或分别下载。')
  // ZIP32 end record, no archive comment.
  let size = 22

  function add(file: Entry) {
    const { path } = file
    if (!projectFilePath(path) || !projectFilePath(path.normalize('NFKC')) || Buffer.byteLength(path) >= 4096) throw unsafe()
    // Preserve the exact original name. Refuse aliases instead of silently
    // overwriting a file on a case-insensitive or normalizing filesystem.
    const parts = path.split('/')
    let siblings = names
    for (const [index, part] of parts.entries()) {
      const portable = part.normalize('NFKC')
      if (/[<>:"/\\|?*]|[. ]$/u.test(portable) ||
          /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(portable)) throw unsafe()
      const key = portable.toUpperCase()
      const previous = siblings.get(key)
      if (index === parts.length - 1) {
        if (previous) throw unsafe()
        siblings.set(key, { name: part })
      } else if (previous) {
        if (previous.name !== part || !previous.children) throw unsafe()
        siblings = previous.children
      } else {
        const children: Names = new Map()
        siblings.set(key, { name: part, children })
        siblings = children
      }
    }
    // A local header, data descriptor and central directory header, plus
    // two UTF-8 names. fflate cannot encode ZIP64 sizes, offsets or counts.
    size += 30 + 16 + 46 + 2 * Buffer.byteLength(path) + file.size
    if (size >= 0xffffffff || entries.length >= zip32Files) throw tooLarge()
    entries.push(file)
  }

  function* chunks() {
    const pending: Uint8Array[] = []
    const zip = new Zip((error, bytes) => {
      if (error) throw error
      if (bytes.length) pending.push(bytes)
    })
    for (const entry of entries) {
      const stream = new ZipPassThrough(entry.path)
      stream.os = 3
      stream.attrs = 0o100600 << 16
      stream.mtime = new Date(2000, 0, 1)
      zip.add(stream)
      for (const data of entry.chunks()) {
        stream.push(data)
        yield* pending.splice(0)
      }
      stream.push(new Uint8Array(), true)
      yield* pending.splice(0)
    }
    zip.end()
    yield* pending
  }

  return { add, chunks, get size() { return size } }
}
