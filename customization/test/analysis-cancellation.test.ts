import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { analysisTool } from '../src/analysis-tool.ts'

test(
  'cancelling setup also stops the helper holding the analysis pipes',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'analysis-cancel-'))
    const launcher = join(dir, 'launcher')
    const previous = process.env.HG_BWRAP_BIN
    const controller = new AbortController()
    t.after(async () => {
      controller.abort()
      if (previous === undefined) delete process.env.HG_BWRAP_BIN
      else process.env.HG_BWRAP_BIN = previous
      await rm(dir, { recursive: true, force: true })
    })
    // Model the interval after fork and before Bubblewrap arms its parent-death signal.
    // If only the launcher dies, the helper sees EOF and records the leak before exit.
    await writeFile(
      launcher,
      `#!/usr/bin/python3 -I
import os, time
from pathlib import Path
root = Path(__file__).parent
reader, writer = os.pipe()
if os.fork():
    time.sleep(5)
else:
    os.close(writer)
    (root / 'ready').touch()
    os.read(reader, 1)
    (root / 'survived').touch()
`,
      { mode: 0o700 },
    )
    process.env.HG_BWRAP_BIN = launcher
    const tool = analysisTool({ signal: controller.signal, systemPython: true, onActivity: () => {} })
    const pending = tool.execute({ code: 'pass' })
    await t.waitFor(() => assert.ok(existsSync(join(dir, 'ready'))))
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(existsSync(join(dir, 'survived')), false)
  },
)
