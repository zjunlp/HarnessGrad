import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const runDatabase = 'customization.sqlite'
export const defaultHomeName = 'customization-v2'
export const defaultPort = 4461

export function customizationHome() {
  if (process.env.HG_CUSTOMIZATION_DIR) return resolve(process.env.HG_CUSTOMIZATION_DIR)
  // A shared HarnessGrad data root may point to a separate disk. Resolve that
  // root only, so callers can still reject a symlink at the private directory.
  const root = join(homedir(), '.local/share/harnessgrad')
  try {
    return join(realpathSync.native(root), defaultHomeName)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return join(root, defaultHomeName)
  }
}

// Startup and offline backup must acquire the same Linux abstract socket.
export const lockAddress = (dev: bigint, ino: bigint) => '\0hg-customization-' + dev + '-' + ino
