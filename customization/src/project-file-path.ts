// The CLI runs in the persisted tree's root. Do not let a snapshot
// supply startup configuration to a later CLI or one of its runtimes.
const utf8 = new TextEncoder()
const rootConfigs = new Set([
  'package.json', 'bunfig.toml', 'tsconfig.json', 'jsconfig.json', 'pyproject.toml',
  'settings.json', 'models.json', 'mcp.json', 'model.yml', 'policy.yml', 'deepseek-policy.mjs',
  'pi-mcp.json', 'opencode-mcp.json', 'deepseek-mcp.yml', 'harnessgrad-mcp.yml',
])

// Native instruction files, including DSH's local overlays, can also be
// discovered when the CLI accesses a descendant of the working directory.
// Reject replacement characters too: invalid UTF-8 directory entries decode
// to them and must never alias a different, well-formed filename.
export function allowed(name: string, root: boolean) {
  return !!name && name === name.trim() && name.isWellFormed() && utf8.encode(name).length <= 255 &&
    !name.startsWith('.') && !/[\\/\p{Cc}\p{Bidi_Control}\u2028\u2029\uFFFD]/u.test(name) &&
    !/^(?:auth\.json|credentials\.json|config\.toml|history\.sqlite(?:-wal|-shm|-journal)?)$/i.test(name) &&
    !/^(?:AGENTS(?:\.override|\.local)?|CLAUDE(?:\.local)?|GEMINI|CONTEXT)\.md$/i.test(name) &&
    !/^(?:opencode\.jsonc?|cordis(?:\.patch)?\.ya?ml|node_modules|__pycache__|(?:site|user)customize(?:\.py[co]?)?)$/i.test(name) &&
    !(root && rootConfigs.has(name.toLowerCase()))
}

export function projectFilePath(path: string) {
  return typeof path === 'string' && path.split('/').every((name, i) => allowed(name, i === 0))
}

// An open collection is exposed as a path-keyed map, never as a runtime
// configuration or a replacement for a mounted input.
export function collectablePath(path: string) {
  return projectFilePath(path) && utf8.encode('/work/' + path).length < 4096 &&
    !path.split('/').some(part => /[:\p{Cf}]/u.test(part) || /^(?:__proto__|prototype|constructor)$/i.test(part))
}
