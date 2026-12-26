import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localPath, shell } from '../src/planner-shell.ts'
import { analysisLimits } from '../src/resource-limits.ts'
import { nativeBubblewrap } from '../src/sandbox-launcher.ts'

const isolated = { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN }
const settings = () => ({ ...analysisLimits(), launcher: nativeBubblewrap() })

test('workspace paths stay in one virtual filesystem and no terminal runs without a sandbox', async () => {
  assert.equal(localPath('/work/合计.py'), '合计.py')
  assert.equal(localPath('./work/file.txt'), 'work/file.txt')
  for (const name of ['/work/../x', '/etc/passwd', '/work//x', 'a/./b', '', 'a\0b', 'a\u3000b', 'a\u2002b', 'x'.repeat(256), '雪'.repeat(86), '\ud800'])
    assert.equal(localPath(name), undefined)
  const files = new Map<string, string>()
  assert.ok((await shell(files, analysisLimits(), 'touch test')).error)
  assert.equal(files.size, 0)
})

test('the terminal cannot open sockets or read host files and only returns ordinary text snapshots', isolated, async () => {
  const files = new Map([['src/check.py', 'import socket\nsocket.socket()']])
  const actual = await shell(files, settings(), [
    'test ! -e /proc/self && test ! -e /home && test ! -e /etc && test ! -e /run && echo clean',
    'python3 src/check.py',
    'cat > src/status.txt <<< "成功"',
  ].join('\n'))
  assert.equal(actual.error, undefined)
  assert.match(actual.output!, /^clean\n/)
  assert.match(actual.output!, /PermissionError/)
  assert.equal(files.get('src/status.txt'), '成功\n')
  for (const command of ['ln -s /usr/bin/ls link', 'ln src/check.py link', 'mkfifo fifo', 'touch a\u3000b', "printf '\\0' > invalid"]) {
    const response = await shell(files, settings(), 'rm src/status.txt && ' + command)
    assert.equal(response.exitCode, 0)
    assert.ok(response.error)
    assert.equal(files.get('src/status.txt'), '成功\n')
    assert.equal(files.size, 2)
  }
})

test('deadlines and cancellation leave the previous snapshot available and output truncation is explicit', isolated, async () => {
  const files = new Map<string, string>()
  const response = await shell(files, { ...settings(), output: 3 }, 'echo abcdef')
  assert.deepEqual(response, { output: 'abc', truncated: true, exitCode: 0 })
  const timeout = await shell(files, { ...settings(), timeout: 40 }, 'touch ignored; sleep 20')
  assert.match(timeout.error!, /时限/)
  const controller = new AbortController()
  const pending = shell(files, settings(), 'touch ignored; sleep 20', undefined, controller.signal)
  controller.abort(new Error('cancelled'))
  await assert.rejects(pending, /cancelled/)
  assert.equal(files.size, 0)
})
