import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ServiceEvidence, TaskService } from '../contract.ts'
import type { EnvironmentEvent } from '../src/environments/protocol.ts'
import { EnvironmentIntegrityError } from '../src/environments/protocol.ts'
import { checkServiceHistory, readWorkspace, recoverWorkspace, runTask } from '../src/environments/workspace.ts'
import { readEvidence } from '../src/environments/runner.ts'

const write = { method: 'POST' as const, path: '/z' }
const read = { method: 'GET' as const, path: '/a' }
function fixture() {
  const service: ServiceEvidence = { calls: [{ ...write, status: 200 }], events: [
    { ...write, sequence: 1, event: 'attempt' }, { ...write, sequence: 2, event: 'success' },
  ] }
  const events: EnvironmentEvent[] = [
    { id: 'service-open', data: { type: 'open' } },
    { id: 'service-event-1', data: service.events![0] },
    { id: 'service-call-1', data: service.calls[0] },
    { id: 'service-event-2', data: service.events![1] },
    { id: 'service-close', data: { type: 'close', reason: 'completed' } },
  ].map((e, i) => ({ ...e, seq: i + 1 }))
  return { events, service }
}

test('sealed service history validates event bytes, counts and interleaving before returning an answer', () => {
  const { events, service } = fixture()
  assert.doesNotThrow(() => checkServiceHistory(events, service, false))
  for (const corrupt of [
    (xs: EnvironmentEvent[]) => { xs.splice(1, 1) },
    (xs: EnvironmentEvent[]) => { xs[1].id = 'service-event-2' },
    (xs: EnvironmentEvent[]) => { [xs[1], xs[2]] = [xs[2], xs[1]] },
    (xs: EnvironmentEvent[]) => { [xs[3], xs[4]] = [xs[4], xs[3]] },
    (xs: EnvironmentEvent[]) => { xs[3].data = { ...service.events![1], path: '/other' } },
  ]) {
    const changed = structuredClone(events)
    corrupt(changed)
    assert.throws(() => checkServiceHistory(changed, service, false), EnvironmentIntegrityError)
  }
  assert.throws(() => checkServiceHistory(events, { ...service, events: [] }, false), EnvironmentIntegrityError)
  assert.throws(() => checkServiceHistory(events, { ...service, events: undefined }, false), EnvironmentIntegrityError)
})

function call(socketPath: string, method: string, path: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    request({ socketPath, method, path, agent: false }, response => {
      let body = ''
      response.setEncoding('utf8').on('data', chunk => { body += chunk })
      response.once('end', () => resolve({ status: response.statusCode!, body })).once('error', reject)
    }).once('error', reject).end()
  })
}

test('real Chromium preserves declared and explicit layouts through sealed reads and recovery without dispatch', {
  skip: !process.env.HG_CUSTOMIZATION_PLAYWRIGHT && 'Set HG_CUSTOMIZATION_PLAYWRIGHT for Chromium',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hg-service-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const receipts = []
  for (const explicit of [false, true]) {
    const layout = explicit ? [read, write] : [write, read]
    const service: TaskService = { initial: 'open', browser: { title: 'Fixture', ...(explicit && { layout }) }, routes: [
      { ...write, from: 'open', to: 'saved', response: 'saved', label: 'Save' },
      { ...read, response: 'read', label: 'Read' },
    ] }
    const id = String(explicit)
    const input = { root, projectId: 'fixture', version: 'v1', operationId: id, attemptId: id, prompt: 'run', service }
    const result = await runTask(input, async ({ files }) => {
      const socket = files!.serviceSocket!
      const page = JSON.parse((await call(socket, 'GET', '/browser')).body)
      assert.deepEqual(page.buttons, explicit ? [{ id: 1, label: 'Read' }, { id: 2, label: 'Save' }]
        : [{ id: 1, label: 'Save' }, { id: 2, label: 'Read' }])
      assert.equal((await call(socket, 'POST', '/browser/' + (explicit ? 2 : 1))).status, 200)
      assert.equal((await call(socket, 'POST', '/browser/' + (explicit ? 2 : 1))).status, 409)
      return { output: 'done', skillRead: null }
    })
    assert.deepEqual(result.answer.service!.browser!.layout, layout)
    assert.deepEqual(result.answer.service!.events!.map(e => e.event), ['attempt', 'success', 'attempt'])
    assert.deepEqual(readWorkspace(root, 'fixture', result.receipt), result.answer)
    assert.deepEqual(recoverWorkspace(root, 'fixture', id)?.answer, result.answer)
    assert.deepEqual((await runTask(input, () => assert.fail('re-dispatched'))).answer, result.answer)
    const manifest = readEvidence(root, 'fixture', result.receipt)
    assert.deepEqual(manifest.events.find(e => e.id === 'service-open')?.data,
      { type: 'open', browser: { driver: result.answer.service!.browser!.driver,
        chromium: result.answer.service!.browser!.chromium, layout } })
    const history = manifest.events.filter(e => !e.id.startsWith('interaction-'))
    const changed = structuredClone(result.answer.service!)
    changed.browser!.layout!.reverse()
    assert.throws(() => checkServiceHistory(history, changed, true), EnvironmentIntegrityError)
    receipts.push(result.receipt)
  }
  assert.notEqual(receipts[0].requestDigest, receipts[1].requestDigest)
})
