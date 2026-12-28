import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import type { TestContext } from 'node:test'
import { sha256 } from '../src/environments/store.ts'

// Exercise the same beforeWrite journal as a managed site, using a local
// append-only ledger and the actor's Unix socket. No network listener.
export function registeredTask(t: TestContext, outcome: 'pass' | 'uncertain' = 'pass') {
  const root = mkdtempSync(join(tmpdir(), 'hg-delivery-env-'))
  const path = join(root, 'provider.cjs')
  const registry = join(root, 'profiles.json')
  const ledger = join(root, 'ledger')
  const prior = process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  t.after(() => {
    if (prior === undefined) delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
    else process.env.HG_CUSTOMIZATION_ENVIRONMENTS = prior
    rmSync(root, { recursive: true, force: true })
  })
  const code = `module.exports = opts => ({
    identity: opts.version,
    async open({ beforeWrite }) {
      return {
        tools: { save: 'record' },
        async invoke() {
          beforeWrite()
          require('node:fs').appendFileSync(opts.ledger, 'W')
          return { result: 'saved' }
        },
        async finish() {
          const fs = require('node:fs')
          const firstWrite = fs.existsSync(opts.ledger) && fs.readFileSync(opts.ledger, 'utf8') === 'W'
          return { status: firstWrite ? opts.outcome : 'pass', reason: 'fixture' }
        },
        async close() {}
      }
    }
  })`
  writeFileSync(path, code)
  function register(version: string) {
    writeFileSync(registry, JSON.stringify({
      providers: { custom: { path, sha256: sha256(code) } },
      environments: [{ id: 'task', title: 'Offline', components: [
        { type: 'custom', id: 'sink', config: { ledger, version, outcome } },
      ] }],
    }))
  }
  register('v1')
  process.env.HG_CUSTOMIZATION_ENVIRONMENTS = registry
  return {
    root, register,
    fileTask: { inputs: {}, outputs: { 'out.txt': 'A' }, environment: 'task' },
    writes: () => readFileSync(ledger, 'utf8'),
    async write(socketPath: string, blocked = false) {
      const response = await new Promise((resolve, reject) => {
        request({ socketPath, path: '/sink/save', method: 'POST', agent: false }, res =>
          json(res).then(resolve, reject)).on('error', reject).end('{}')
      })
      assert.deepEqual(response, blocked ? {
        error: '当前未获准执行写入。', facts: { effect: 'blocked', reason: 'policy_denied' },
      } : { result: 'saved' })
    },
  }
}
