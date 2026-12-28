// Only portable, declarative requirements. Never pass these strings to a shell or installer.
export interface ImportDependencies {
  python: string[]
  packages: string[]
  services: string[]
  commands: string[]
  network: boolean
  notes: string[]
  // The part contributed solely by editable scripts. Replacing a script
  // must not remove matching requirements also declared by its component.
  fromScripts?: Partial<Pick<ImportDependencies, 'python' | 'packages' | 'network' | 'notes'>>
}

export interface ImportFile {
  path: string
  action: 'install' | 'archive' | 'exclude'
  reason?: string
  sha256?: string
  bytes?: number
}

export interface ImportInventory {
  phase: 'preview' | 'imported'
  files: ImportFile[]
  dependencies: ImportDependencies
}
