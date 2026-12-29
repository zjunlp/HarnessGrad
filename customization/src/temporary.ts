import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep host scratch space in the operator's temporary directory. Linux
// pathname sockets need room for a trailing NUL, and mkdtemp adds six bytes.
export async function temporaryDirectory(prefix: string, socket?: string) {
  const base = await realpath(tmpdir())
  if (socket) {
    const fits = (name: string) => Buffer.byteLength(join(base, name + 'XXXXXX', socket)) < 108
    if (!fits(prefix)) prefix = 'hg-'
    if (!fits(prefix)) throw new Error('临时目录路径过长，无法创建本地套接字。请将 TMPDIR 设为路径较短的可写目录。')
  }
  return mkdtemp(join(base, prefix))
}
