import { bubblewrap, installations } from './codex.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { opencodeVersions } from './opencode-runtime.ts'
import { piVersions } from './pi-runtime.ts'
import { HARNESSES, type Harness } from './harness.ts'

const runtimes = {
  codex: { installed: installations, launcher: bubblewrap },
  pi: { installed: piVersions, launcher: nativeBubblewrap },
  opencode: { installed: opencodeVersions, launcher: nativeBubblewrap },
} satisfies Record<Harness, {
  installed(): { bin: string; version: string }[]
  launcher(bin: string): string
}>

export function answerBinaries() {
  const binaries = {} as Record<Harness, Map<string, string>>
  for (const id of HARNESSES)
    binaries[id] = new Map(runtimes[id].installed().map(({ version, bin }) => [version, bin]))
  return binaries
}

export function answerLauncher(id: Harness, bin: string) {
  return runtimes[id].launcher(bin)
}
