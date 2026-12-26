// Transfers run only while no answer or other transfer is active. Stage
// uploads outside the current snapshot so a disconnect, disk error or
// interrupted request never leaves a partially readable project file.
import { closeSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { contentCheck } from './workbench-content.ts'
import {
  checkDestination, checkQuota, openProjectFile, publishUpload, replaceUpload, verifyWorkbenchFiles, WorkbenchFileError,
} from './workbench-files.ts'
import { checkSpace, workspaceBytes, writableBytes, type StorageLimits } from './workbench-storage.ts'

export function clearPendingUpload(filesDir: string) {
  const path = join(filesDir, '.upload')
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  // A crash between publishing the file and removing the staging link
  // leaves two links. Never follow symlinks or touch a user-supplied path.
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.nlink > 2)
    throw new WorkbenchFileError(409, '临时文件目录异常，请停止工作台后检查。')
  unlinkSync(path)
}

export async function uploadFile(dir: string, name: string, payload: AsyncIterable<Buffer>, key: string,
  limits: StorageLimits, signal: AbortSignal, declared?: number, backup?: () => Promise<void>) {
  const previous = checkDestination(dir, name, !!backup)
  const usage = verifyWorkbenchFiles(dir, limits)
  usage.bytes -= previous
  const available = Math.min(Math.floor((writableBytes(dir) - usage.bytes) / 2), workspaceBytes() - usage.bytes)
  // The project and its next full snapshot coexist until commit.
  function fits(bytes: number) {
    checkQuota({ bytes: usage.bytes + bytes, entries: usage.entries + (backup ? 0 : 1) }, limits)
    checkSpace(bytes, available)
  }
  fits(declared ?? 0)
  const check = contentCheck(name, key)
  const staging = join(dir, '..', '.upload')
  const fd = openSync(staging, 'wx', 0o600)
  let moved = false
  try {
    let size = 0
    for await (const part of payload) {
      signal.throwIfAborted()
      size += part.length
      fits(size)
      check.push(part)
      writeFileSync(fd, part)
    }
    signal.throwIfAborted()
    if (declared !== undefined && size !== declared)
      throw new WorkbenchFileError(400, '上传中断，未保存文件。')
    if (check.private()) throw new WorkbenchFileError(400, '文件可能含凭据或私密推理内容，请先移除。')
    if (backup) {
      await backup()
      signal.throwIfAborted()
      replaceUpload(dir, name, staging)
      moved = true
    } else publishUpload(dir, name, staging)
  } finally {
    closeSync(fd)
    if (!moved) unlinkSync(staging)
  }
}

// Do not disclose even the first byte until the entire pinned file has
// passed the host's content check. Check and serve the same open inode.
export async function checkedDownload(dir: string, path: string, key: string, signal: AbortSignal) {
  const file = openProjectFile(dir, path)
  try {
    const check = contentCheck(path, key)
    for (const bytes of file.chunks()) {
      signal.throwIfAborted()
      check.push(bytes)
      await setImmediate()
    }
    if (check.private()) throw new WorkbenchFileError(404, '文件不存在或无法安全下载。')
    return file
  } catch (error) {
    file.close()
    throw error
  }
}
