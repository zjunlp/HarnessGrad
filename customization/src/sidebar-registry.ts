// This directory belongs to the operator. Never resolve a path from the model,
// the project, the ZIP or a request.
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

export function sidebarRoot() {
  const configured = process.env.HG_SIDEBAR_DIR
  if (configured && !isAbsolute(configured)) throw new Error('HG_SIDEBAR_DIR must be absolute')
  return configured || fileURLToPath(new URL('../workbench/.run/sidebars', import.meta.url))
}

export type Sidebar = { key: string, digest: string, title: string }

export function sidebarCatalog(root = sidebarRoot()): Sidebar[] {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return []
  const entries: Sidebar[] = []
  for (const name of readdirSync(root).sort()) {
    if (!/^[a-z0-9.-]+@[a-zA-Z0-9.-]+\.bundle$/.test(name)) continue
    const path = join(root, name)
    try {
      if (!lstatSync(path).isDirectory()) continue
      const digest = readFileSync(join(path, 'digest'), 'utf8')
      const { id, version, title, format } = JSON.parse(readFileSync(join(path, 'plugin.json'), 'utf8'))
      const key = id + '@' + version
      if (key + '.bundle' === name && format === 'domain-workbench.v1' &&
          typeof title === 'string' && /^[a-f0-9]{64}$/.test(digest)) entries.push({ key, title, digest })
    } catch { /* Incomplete installations are unavailable. */ }
  }
  return entries
}

export function boundSidebar(sha: string, root = sidebarRoot()) {
  if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error('Invalid delivery')
  const file = join(root, 'bindings', sha)
  if (!lstatSync(file, { throwIfNoEntry: false })) return
  const digest = readFileSync(file, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid sidebar binding')
  return digest
}
