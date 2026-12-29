import { execFile } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { scanDistributions, sha256 } from './dependency-files.ts'
import { fixedFileDigest } from './fixed-runtime.ts'
import type { DependencyLock } from './project-contract.ts'

export function analysisDirectory() {
  const configured = process.env.HG_CUSTOMIZATION_ANALYSIS_PACKAGES?.trim()
  if (!configured) return
  if (!isAbsolute(configured)) throw new Error()
  const directory = realpathSync(configured)
  if (
    !statSync(directory).isDirectory() ||
    /^\/(?:[^/]+)?$/.test(directory) ||
    /^\/(?:dev|proc|sys|run|etc)(?:\/|$)/.test(directory) ||
    directory === process.env.HOME ||
    directory === process.cwd()
  )
    throw new Error()
  return directory
}

export async function analysisEnvironment(
  requests: string[], python: string, scratch: string, signal: AbortSignal | undefined, version: string | undefined,
): Promise<{ directory: string; lock: DependencyLock } | undefined> {
  signal?.throwIfAborted()
  const directory = analysisDirectory()
  if (!directory || !requests.length || !version ||
    realpathSync(python) !== realpathSync(process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON?.trim() || '/usr/bin/python3')) return

  // uv locks even a dry-run target. Probe a disposable metadata-only copy,
  // never mutating the profile, importing its code or consulting an index.
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  const probe = await mkdtemp(join(scratch, '.profile-'))
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.name.endsWith('.dist-info')) continue
      if (!entry.isDirectory()) return
      const path = join(directory, entry.name, 'METADATA')
      // The operator's installed files can be hardlinked to uv's cache.
      if (!(await lstat(path)).isFile()) return
      await mkdir(join(probe, entry.name))
      await copyFile(path, join(probe, entry.name, 'METADATA'))
    }
    const installed = [...scanDistributions(probe).values()].sort((a, b) => a.name.localeCompare(b.name))
    if (!installed.length) return
    await promisify(execFile)('uv', [
      'pip', 'install', '--dry-run', '--offline', '--no-index', '--no-cache', '--no-config',
      '--no-python-downloads', '--no-sources', '--only-binary', ':all:',
      '--python', python, '--target', probe, '--', ...requests,
    ], { cwd: probe, signal, env: { PATH: process.env.PATH, HOME: probe, TMPDIR: probe } })
    // This describes the operator's installed profile. Unlike a plugin
    // delivery lock, the package digests identify METADATA, not every file.
    const packages = installed.map(({ name, version, metadataSha256 }) => ({ name, version, sha256: metadataSha256 }))
    const conditions = {
      format: 1, python: { entry: 'python3', version, sha256: fixedFileDigest(python) },
      components: [{ name: 'analysis-profile', entries: [], packages }],
    }
    return { directory, lock: { ...conditions, sha256: sha256(JSON.stringify(conditions)) } }
  } catch {
    signal?.throwIfAborted()
    return
  } finally {
    await rm(probe, { recursive: true, force: true })
  }
}
