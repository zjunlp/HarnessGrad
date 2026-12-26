// Deployment quotas are optional, expressed in logical bytes and directory
// entries. They never grant access to a path or restrict recovery of old data.
import { statfsSync } from 'node:fs'
import { totalmem } from 'node:os'
import { WorkbenchFileError } from './workbench-files.ts'

export type StorageLimits = { bytes?: number; entries?: number }

export function storageLimits(env: NodeJS.ProcessEnv = process.env): StorageLimits {
  function optional(name: string) {
    const value = env[name]?.trim()
    if (!value) return
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)
      throw new Error(name + ' 必须为正整数。')
    return Number(value)
  }
  return {
    bytes: optional('HG_CUSTOMIZATION_WORKBENCH_BYTES'),
    entries: optional('HG_CUSTOMIZATION_WORKBENCH_ENTRIES'),
  }
}

// Linux tmpfs defaults to half of physical RAM. Apply the same ceiling to
// this process's memory controller limit, and never exceed current headroom.
// These are ceilings, not reservations. Disk/tmpfs errors must still roll back.
export function workspaceBytes() {
  return Math.floor(Math.min(process.constrainedMemory() || totalmem(), totalmem(), process.availableMemory()) / 2)
}

export function writableBytes(dir: string) {
  const disk = statfsSync(dir)
  return disk.bavail * disk.bsize
}

export function checkSpace(bytes: number, available: number) {
  if (bytes > available) throw new WorkbenchFileError(507, '工作台可用空间不足，请导出并整理项目文件，或检查磁盘和可用内存。')
}
