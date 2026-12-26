import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { Discovery, defaults } from '../src/discovery.ts'
import { discoveryTransport } from '../src/discovery-http.ts'
import { fromIndex, readIndex } from '../src/registry-release.ts'
import { documentResponse, OutboundBlockedError } from '../src/research-client.ts'
import { fixtureOrigin } from './discovery-fixture.ts'

test('documentResponse re-checks checkOutbound before every redirect hop', async (t) => {
  t.mock.method(dns, 'lookup', (_host: string, _opts: object, done: Function) => {
    done(null, [{ address: '93.184.216.34', family: 4 }])
  })
  let allowed = true
  const requestedPaths: string[] = []
  t.mock.method(https, 'get', (req: RequestOptions, receive: Function) => {
    const events = new EventEmitter()
    requestedPaths.push(String(req.path))
    queueMicrotask(() => {
      req.lookup!(String(req.hostname), {}, (err, addr) => {
        if (err) return events.emit('error', err)
        assert.equal(addr, '93.184.216.34')
        // Flip outbound off AFTER hop 1 responds with a redirect
        allowed = false
        receive(
          Object.assign(Readable.from([]), {
            statusCode: 302,
            headers: { location: 'https://second.example.org/final.txt' },
            destroy() {},
          }),
        )
      })
    })
    return events
  })
  await assert.rejects(
    documentResponse('https://first.example.org/start', t.signal, undefined, undefined, () =>
      allowed ? { allowed: true } : { allowed: false, reason: '重定向前已停止外发' },
    ),
    (err: unknown) => err instanceof OutboundBlockedError && /重定向前已停止外发/.test(err.message),
  )
  // Hop 2 MUST never have been issued!
  assert.deepEqual(requestedPaths, ['/start'])
})

test('Discovery.inspect and Discovery.load re-check checkOutbound before every HTTP hop in multi-call chains', async (t) => {
  const remote = fixtureOrigin()
  const session = new Discovery()
  let allowed = true
  let gitCalls = 0
  const baseGit = remote.io.git
  const ctx = {
    settings: defaults,
    signal: t.signal,
    checkOutbound: () =>
      allowed ? { allowed: true as const } : { allowed: false as const, reason: '多跳链路中途停用外发' },
    io: {
      ...remote.io,
      git: async (path: string) => {
        gitCalls++
        const result = await baseGit(path)
        // Flip outbound off right after the first GitHub API call (/commits)
        if (gitCalls === 1) allowed = false
        return result
      },
    },
  }
  const { candidates } = await session.search(
    ctx,
    'https://github.com/team/rules/tree/main/skills/sample-table',
  )
  await assert.rejects(
    session.inspect(ctx, candidates[0].id),
    (err: unknown) => err instanceof OutboundBlockedError && /多跳链路中途停用外发/.test(err.message),
  )
  // Only the first hop (/commits) ran; /git/trees and /git/blobs were blocked!
  assert.equal(gitCalls, 1)

  // Now allow full inspect, then block mid-load before blob reads
  allowed = true
  gitCalls = 0
  const fullCtx = {
    ...ctx,
    io: {
      ...remote.io,
      git: async (path: string) => {
        gitCalls++
        return baseGit(path)
      },
    },
  }
  const view = await session.inspect(fullCtx, candidates[0].id)
  const callsBeforeLoad = gitCalls
  let loadHops = 0
  const loadCtx = {
    ...ctx,
    io: {
      ...remote.io,
      git: async (path: string) => {
        loadHops++
        const result = await baseGit(path)
        if (loadHops === 1) allowed = false
        return result
      },
    },
  }
  await assert.rejects(
    session.load(loadCtx, view.inspectionId, ['skills/sample-table']),
    (err: unknown) => err instanceof OutboundBlockedError && /多跳链路中途停用外发/.test(err.message),
  )
  assert.ok(callsBeforeLoad > 0)
  assert.equal(loadHops, 1)
})

test('discoveryTransport checks checkOutbound before issuing read, bytes, or git requests', async (t) => {
  let allowed = false
  const io = discoveryTransport(t.signal, () =>
    allowed ? { allowed: true } : { allowed: false, reason: '传输层已停用外发' },
  )
  const httpsSpy = t.mock.method(https, 'get', () => assert.fail('network must not be contacted'))
  await assert.rejects(
    io.read(new URL('https://skills.sh/api/search?q=csv')),
    (err: unknown) => err instanceof OutboundBlockedError && /传输层已停用外发/.test(err.message),
  )
  await assert.rejects(
    io.bytes(new URL('https://clawhub.ai/api/v1/download')),
    (err: unknown) => err instanceof OutboundBlockedError && /传输层已停用外发/.test(err.message),
  )
  await assert.rejects(
    io.git('/repos/team/rules/commits/HEAD'),
    (err: unknown) => err instanceof OutboundBlockedError && /传输层已停用外发/.test(err.message),
  )
  assert.equal(httpsSpy.mock.callCount(), 0)
})

test('registry-release readIndex and fromIndex re-check checkOutbound before every remote hop', async () => {
  let allowed = true
  const fetched: string[] = []
  const blob = zipSync({ 'SKILL.md': strToU8('---\nname: demo\ndescription: demo\n---\nBody\n') })
  const indexBody = strToU8(
    JSON.stringify({
      format: 'harnessgrad-skill-index-v1',
      entries: [
        {
          name: 'demo',
          version: '1.0.0',
          description: 'demo',
          source: 'https://example.org/demo',
          author: 'tester',
          license: 'MIT',
          file: 'demo-1.0.0.zip',
          sha256: '0'.repeat(64),
        },
      ],
    }),
  )
  const download = async (url: URL) => {
    fetched.push(url.pathname)
    // Flip outbound off right after index.json is fetched, BEFORE the ZIP download!
    allowed = false
    return url.pathname.endsWith('index.json') ? indexBody : blob
  }
  const checkOutbound = () => {
    if (!allowed) throw new Error('索引导入中途停用外发')
  }
  await assert.rejects(
    fromIndex(
      { kind: 'index', source: 'https://example.org/pub/index.json', name: 'demo', sha256: '0'.repeat(64) },
      false,
      download,
      checkOutbound,
    ),
    /索引导入中途停用外发/,
  )
  // Only index.json was fetched; demo-1.0.0.zip was NEVER requested!
  assert.deepEqual(fetched, ['/pub/index.json'])

  // Blocked before readIndex -> 0 downloads
  await assert.rejects(
    readIndex('https://example.org/pub/index.json', download, checkOutbound),
    /索引导入中途停用外发/,
  )
  assert.equal(fetched.length, 1)
})
