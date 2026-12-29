// Only portable, declarative requirements. Never pass these strings to a shell or installer.
export interface ImportDependencies {
  python: string[]
  packages: string[]
  services: string[]
  commands: string[]
  network: boolean
  notes: string[]
  // Host checks on the installed files, independent of review hints.
  restrictions?: string[]
  // Requirements inferred solely from installed files. Replacing a file
  // must not remove matching requirements also declared by its component.
  fromFiles?: Partial<Pick<ImportDependencies, 'python' | 'packages' | 'commands' | 'notes'>>
}

export interface ImportFile {
  path: string
  // When the installed path differs from its path relative to the selected directory.
  sourcePath?: string
  missing?: true
  action: 'install' | 'archive' | 'exclude'
  reason?: string
  sha256?: string
  bytes?: number
}

export interface ImportInventory {
  phase: 'preview' | 'imported'
  files: ImportFile[]
  // Files outside the installation, addressed relative to the source root.
  related?: ImportFile[]
  dependencies: ImportDependencies
}

export type OriginalRef = { catalogId: string; path: string }
export type ComponentOriginals = {
  subdir: string
  inventory: ImportInventory
  archive?: Record<string, string>
}

// Related files are relative to the source root. The leading slash separates
// their keys from component-relative ones and is never a filesystem path.
export function* archivedFiles(inventory: ImportInventory) {
  for (const file of inventory.files)
    if (file.action === 'archive' && !file.missing) yield { file, key: file.path, shared: false }
  for (const file of inventory.related ?? [])
    if (file.action === 'archive' && !file.missing) yield { file, key: '/' + file.path, shared: true }
}
