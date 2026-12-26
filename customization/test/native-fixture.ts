import { createHash } from 'node:crypto'
import { check, deliveryReport } from '../src/delivery-report.ts'
import type { Delivery } from '../src/delivery-contract.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { Runtime } from '../src/config.ts'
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

// Use the locally installed harness for the package probes. Business answers
// can still be supplied independently by a synthetic test adapter.
export function withLocalCodex(runtime: Runtime, otherVersions: string[] = []): Runtime {
  const installation = answerRuntimes()
  const version = installation.binaries.codex.keys().next().value
  if (!version) throw new Error('Install the local Codex fixture first')
  return {
    ...runtime,
    ...installation,
    status: { ...runtime.status, harnesses: runtime.status.harnesses.map(h =>
      h.id === 'codex' ? { ...h, versions: [version, ...otherVersions] } : h) },
  }
}

// Synthetic input for storage and registry tests that do not run a workflow.
export function packageFixture(bytes: Uint8Array): Delivery {
  const archiveSha256 = createHash('sha256').update(bytes).digest('hex')
  const report = deliveryReport('codex', 'fixture', [])
  report.archiveSha256 = archiveSha256
  for (const key of ['build', 'install', 'remove', 'terminal', 'permissions'] as const)
    report[key] = check('pass', 'Synthetic fixture.')
  return { archiveSha256, status: 'unverified', install: 'pass', remove: 'pass', report }
}
