import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { harnessName, type Harness } from '../src/harness.ts'

// An uninstalled CLI can be skipped. A broken installation must fail the test.
export function nativeFixture(harness: Harness) {
  const root = process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT
  const installed = harness === 'codex' ? process.env.HG_CODEX_BIN : root && existsSync(join(root, harness))
  return { skip: installed ? false : 'Install the native ' + harnessName(harness) + ' test runtime' }
}
