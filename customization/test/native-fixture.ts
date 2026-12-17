import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { answerRuntimes, launcherFor } from '../src/answer-runtimes.ts'
import { harnessName, type Harness } from '../src/harness.ts'

// An uninstalled CLI can be skipped. A broken installation must fail the test.
export function nativeFixture(harness: Harness) {
  const root = process.env.HG_HARNESS_INSTALL_ROOT || process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT
  const installed = harness === 'codex' ? process.env.HG_CODEX_BIN : root && existsSync(join(root, harness))
  return { skip: installed ? false : 'Install the native ' + harnessName(harness) + ' test runtime' }
}

// A second lookup during an answer, installation or removal must not win.
export function pinnedLauncher(t: TestContext, harness: Harness, version: string) {
  const runtime = answerRuntimes()
  const previous = process.env.HG_BWRAP_BIN
  process.env.HG_BWRAP_BIN = '/missing/bwrap'
  t.after(() => {
    if (previous === undefined) delete process.env.HG_BWRAP_BIN
    else process.env.HG_BWRAP_BIN = previous
  })
  return launcherFor(runtime, harness, version)
}
