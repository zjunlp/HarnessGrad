// A read-only Cordis plugin in the actor namespace. Hiding a tool in the
// provider request alone would still let a model guess its name.
import { lstatSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

export const inject = ['tools']

function taskPath(path) {
  if (typeof path !== 'string' || path.includes('\0') || path.split('/').includes('..')) return false
  let current = resolve('/work', path)
  if (!current.startsWith('/work/') && !current.startsWith('/tmp/')) return false
  while (current !== '/') {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false
    current = dirname(current)
  }
  return true
}

export function apply(ctx, { tools, servers }) {
  ctx.tools.guard(({ name, arguments: args, host, parent }) => {
    if (host || parent) return 'Nested or remote execution is disabled.'
    if (servers.some(prefix => name.startsWith(prefix) && name.length <= 64 &&
        /^[a-zA-Z0-9_-]+$/.test(name.slice(prefix.length)))) return
    if (!tools.includes(name) || args.sandbox_permissions || args.run_in_background)
      return 'This operation is not available for the task.'
    if (['read', 'edit', 'write'].includes(name) && !taskPath(args.file_path))
      return 'Use a regular file in /work or /tmp.'
  })
  // The CLI's tool_result has only a rendered string, where an apparent
  // exit-code marker can be printed by the script. Use DSH's canonical value.
  ctx.on('tools/result', ({ name, callId }, { value }) => {
    if (name !== 'bash' || value?.kind !== 'foreground') return
    const event = {
      type: 'shell_exit', callId, exitCode: value.exitCode,
      interrupted: Boolean(value.timedOut || value.aborted || value.signal || value.stopped),
    }
    process.stdout.write(JSON.stringify(event) + '\n')
  })
  // DSH can keep running when a plugin fails to initialize. Only this
  // private, per-answer directory is shared with the outer bridge.
  writeFileSync('/scratch/runtime/policy-ready', '', { flag: 'wx', mode: 0o400 })
}
