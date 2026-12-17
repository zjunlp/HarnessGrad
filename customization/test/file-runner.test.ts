import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bubblewrap } from '../src/codex.ts'
import { fileCommand, stageInputFiles } from '../src/file-task.ts'

test('an interrupted file task preserves its exit code, safe outputs and a separate JSON record', {
  skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hg-interrupted-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const task = { inputs: { 'input.txt': 'private' }, outputs: ['answer.txt'] }
  const mounts = await stageInputFiles(root, task)
  const command = (write: string) => {
    const script = `const fs=require('node:fs')
      fs.writeFileSync('scratch.txt','unrequested')
      ${write}
      process.stdout.write('{"incomplete":')
      process.exitCode = 17`
    const result = spawnSync(bubblewrap(process.env.HG_CODEX_BIN ?? ''), [
      '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
      '--cap-drop', 'ALL', '--clearenv', '--new-session', '--die-with-parent',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/work',
      '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/lib64', '/usr/lib64',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', process.execPath, '/bin/node', ...mounts, '--remount-ro', '/', '--chdir', '/work',
      '--', ...fileCommand(['/bin/node', '-e', script], task),
    ], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(result.status, 17, result.stderr)
    assert.doesNotMatch(result.stdout, /private|unrequested|scratch\.txt/)
    return JSON.parse(result.stdout.trim().split('\n').at(-1)!)
  }
  assert.deepEqual(command("fs.writeFileSync('answer.txt','42')"), {
    type: 'file.artifacts', artifacts: { 'answer.txt': '42' }, extraArtifactCount: 1,
  })
  assert.deepEqual(command("fs.symlinkSync('input.txt','answer.txt')"), { type: 'file.invalid' })
})
