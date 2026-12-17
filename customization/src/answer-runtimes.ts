import { accessSync, constants } from 'node:fs'
import { bubblewrap, installations } from './codex.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { opencodeVersions } from './opencode-runtime.ts'
import { piVersions } from './pi-runtime.ts'
import { HARNESSES, type Harness } from './harness.ts'
import { fixedFileDigest } from './fixed-runtime.ts'

type Launcher = { bin: string; path: string; sha256: string }
export type AnswerRuntimes = {
  binaries: Record<Harness, Map<string, string>>
  launchers: Record<Harness, Map<string, Launcher>>
}

function unchanged({ path, sha256 }: Launcher) {
  try {
    accessSync(path, constants.X_OK)
    return fixedFileDigest(path) === sha256
  } catch {
    return false
  }
}

// Probe all three targets against a single snapshot. A newer Codex may be
// installed while a run is active, but cannot replace Pi's or OpenCode's bwrap.
export function answerRuntimes(): AnswerRuntimes {
  const probed = new Map<string, Launcher>()
  function select(bin: string, path: string) {
    probed.set(bin, { bin, path, sha256: fixedFileDigest(path) })
    return path
  }
  const codex = installations((bin) => select(bin, bubblewrap(bin)))
  let common: string | undefined
  function shared(bin: string) {
    common ??= nativeBubblewrap(codex)
    return select(bin, common)
  }
  const installed = { codex, pi: piVersions(shared), opencode: opencodeVersions(shared) }
  const binaries = {} as AnswerRuntimes['binaries']
  const launchers = {} as AnswerRuntimes['launchers']
  for (const id of HARNESSES) {
    binaries[id] = new Map()
    launchers[id] = new Map()
    for (const { bin, version } of installed[id]) {
      const launcher = probed.get(bin)
      if (!launcher || !unchanged(launcher)) continue
      launchers[id].set(version, launcher)
      binaries[id].set(version, bin)
    }
  }
  return { binaries, launchers }
}

export function answerBinaries() {
  return answerRuntimes().binaries
}

export function launcherFor(runtime: Partial<AnswerRuntimes>, id: Harness, version: string) {
  if (!runtime.binaries) return process.env.HG_BWRAP_BIN
  const selected = runtime.launchers?.[id].get(version)
  if (selected && selected.bin === runtime.binaries[id].get(version) && unchanged(selected))
    return selected.path
  throw new Error('所选答题底座的 Bubblewrap 不可用或已变化，请重新检查安装。')
}
