import { isAbsolute } from 'node:path'
import { bubblewrap, installations } from './codex.ts'

// Never search PATH or silently replace an explicit launcher. The standard
// Codex distribution also ships a recent Bubblewrap for non-Codex sandboxes.
export function nativeBubblewrap(codex?: readonly { bin: string }[]) {
  let bin = process.env.HG_BWRAP_BIN
  if (bin === undefined) {
    const code = (codex ?? installations())[0]?.bin
    bin = code ? bubblewrap(code) : '/usr/bin/bwrap'
  }
  if (!isAbsolute(bin)) throw new Error('HG_BWRAP_BIN 需要绝对路径。')
  return bin
}
