import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bubblewrap } from '../src/codex.ts'
import { fileCommand, serveCollector, stageInputFiles } from '../src/file-task.ts'

test('an interrupted file task preserves its exit code, safe outputs and a separate JSON record', {
  skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hg-interrupted-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const task = { inputs: { 'input.txt': 'private' }, outputs: ['answer.txt'] }
  const mounts = await stageInputFiles(root, task)
  assert.ok(!mounts.some(arg => arg.includes('manifest') || arg.includes('answer.txt')))
  const command = async (write: string) => {
    const script = `const fs=require('node:fs')
      if (fs.existsSync('/run/input-manifest.json')) process.exit(18)
      const channels=fs.readdirSync('/proc/self/fd').filter(fd => Number(fd)>2)
      for (const fd of channels) {
        let info
        try { info=fs.fstatSync(Number(fd)) } catch {}
        if (info?.isSocket()) process.exit(19)
      }
      fs.writeFileSync('scratch.txt','unrequested')
      ${write}
      process.stdout.write('{"incomplete":')
      process.exitCode = 17`
    const child = spawn(bubblewrap(process.env.HG_CODEX_BIN ?? ''), [
      '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
      '--cap-drop', 'ALL', '--clearenv', '--new-session', '--die-with-parent',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/work',
      '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/lib64', '/usr/lib64',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', process.execPath, '/bin/node', ...mounts, '--remount-ro', '/', '--chdir', '/work',
      '--', ...fileCommand(['/bin/node', '-e', script], task),
    ], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], timeout: 10_000 })
    serveCollector(child, task)
    const [[code], stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout!), text(child.stderr!)])
    assert.equal(code, 17, stderr)
    assert.doesNotMatch(stdout, /private|unrequested|scratch\.txt/)
    return JSON.parse(stdout.trim().split('\n').at(-1)!)
  }
  assert.deepEqual(await command("fs.writeFileSync('answer.txt','42')"), {
    type: 'file.artifacts', artifacts: { 'answer.txt': '42' }, extraArtifactCount: 1,
  })
  assert.deepEqual(await command("fs.symlinkSync('input.txt','answer.txt')"), { type: 'file.invalid' })
})
