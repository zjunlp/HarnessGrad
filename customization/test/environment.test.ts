import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  EnvironmentEngine, EnvironmentIntegrityError, EnvironmentPending, assessCart,
  readEvidence, readWorkspace, recoverWorkspace, runCart, runWorkspace,
} from '../src/environments/index.ts'
import { sha256 } from '../src/environments/store.ts'
import { artifactReport, stageInputFiles } from '../src/file-task.ts'

function attempt(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-environment-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, projectId: 'project', version: 'candidate1', operationId: 'op', attemptId: 'attempt' }
}

const response = { output: 'answer', skillRead: null }
const unexpected = (): never => assert.fail('actor was invoked twice')

test('text dispatch is durable before the callback and a repeated request collects its original answer', async t => {
  const request = { ...attempt(t), prompt: 'hello', secret: 'private grading key' }
  const { root, projectId, operationId } = request
  const first = await runWorkspace(request, async input => {
    assert.deepEqual(input, { prompt: 'hello' })
    const reader = new EnvironmentEngine(root, projectId)
    try {
      assert.equal(reader.lookup(operationId)?.phase, 'issued')
      assert.throws(() => recoverWorkspace(root, projectId, operationId), EnvironmentPending)
      await assert.rejects(runWorkspace(request, unexpected), EnvironmentPending)
    } finally {
      reader.dispose()
    }
    return response
  })
  assert.deepEqual(first.answer, response)
  assert.equal(first.receipt.complete, true)
  assert.equal(first.receipt.cleanupPending, false)
  assert.doesNotMatch(JSON.stringify(first.receipt), /private grading key|hello|answer/)
  assert.deepEqual(await runWorkspace(request, unexpected), first)
  assert.deepEqual(recoverWorkspace(root, projectId, operationId), first)
  assert.deepEqual(readWorkspace(root, projectId, first.receipt), response)
  assert.equal(recoverWorkspace(root, 'other', operationId), undefined)
  assert.throws(() => readWorkspace(root, 'other', first.receipt), EnvironmentIntegrityError)
  await assert.rejects(runWorkspace({ ...request, prompt: 'changed' }, unexpected), /冲突/)
  await assert.rejects(runWorkspace({ ...request, version: 'changed' }, unexpected), /冲突/)
  await assert.rejects(runWorkspace({ ...request, operationId: 'duplicate-attempt' }, unexpected), /绑定/)
})

test('workspace projects only visible file inputs and persists a verified binary report', async t => {
  const request = { ...attempt(t), prompt: 'copy the bytes', files: {
    inputs: { 'source.bin': 'AP8=' }, outputs: ['copy.bin'],
    encodings: { 'source.bin': 'base64', 'copy.bin': 'base64' } as const,
    expected: 'hidden',
  } }
  const stage = mkdtempSync(join(tmpdir(), 'hg-env-actor-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  const { answer, receipt } = await runWorkspace(request, async ({ files }) => {
    assert.ok(files)
    assert.equal('expected' in files, false)
    const mounts = await stageInputFiles(stage, files)
    assert.equal(mounts.at(-1), '/work/source.bin')
    assert.equal(mounts.at(-3), '--ro-bind')
    const bytes = readFileSync(mounts.at(-2)!)
    assert.deepEqual([...bytes], [0, 255])
    const report = artifactReport(files, { artifacts: { 'copy.bin': bytes.toString('base64') }, extraArtifactCount: 0 })
    assert.ok(report)
    return { ...response, ...report }
  })
  assert.deepEqual(answer.artifacts, { 'copy.bin': 'AP8=' })
  assert.deepEqual(answer.artifactEncodings, { 'copy.bin': 'base64' })
  assert.doesNotMatch(JSON.stringify(readEvidence(request.root, request.projectId, receipt)), /hidden/)
  const bad = { inputs: { '../secret': 'x' }, outputs: ['out'] }
  await assert.rejects(runWorkspace({ ...request, files: bad }, unexpected), /相对路径/)
})

test('immutable evidence is scoped by project, operation, session, attempt and request', async t => {
  const request = { ...attempt(t), prompt: 'hello' }
  const { root, projectId } = request
  const { receipt } = await runWorkspace(request, () => response)
  for (const field of ['sessionId', 'requestDigest', 'operationId', 'attemptId', 'version', 'evidenceDigest']) {
    assert.throws(() => readWorkspace(root, projectId, { ...receipt, [field]: 'bogus' }), EnvironmentIntegrityError)
  }
  const object = join(root, sha256(projectId), 'objects', receipt.evidenceDigest)
  assert.equal(statSync(object).mode & 0o077, 0)
  writeFileSync(object, '{}')
  assert.throws(() => readWorkspace(root, projectId, receipt), EnvironmentIntegrityError)
  await assert.rejects(runWorkspace(request, unexpected), EnvironmentIntegrityError)
  rmSync(object)
  assert.throws(() => recoverWorkspace(root, projectId, request.operationId), EnvironmentIntegrityError)
  const other = join(root, 'outside')
  writeFileSync(other, 'private')
  symlinkSync(other, object)
  assert.throws(() => readWorkspace(root, projectId, receipt), EnvironmentIntegrityError)
})

test('root confinement rejects relative storage and symlinked project directories', t => {
  const { root, projectId } = attempt(t)
  assert.throws(() => new EnvironmentEngine('.', projectId), /绝对路径/)
  symlinkSync(root, join(root, sha256(projectId)))
  assert.throws(() => new EnvironmentEngine(root, projectId), /私有目录/)
})

test('typed actor failures survive cleanup, aborted attempts cannot be recovered as successful answers', async t => {
  const controller = new AbortController()
  const request = { ...attempt(t), prompt: 'hello', signal: controller.signal }
  const original = new Error('fixture')
  await assert.rejects(runWorkspace(request, () => {
    controller.abort()
    throw original
  }), error => error === original)
  const engine = new EnvironmentEngine(request.root, request.projectId)
  try {
    const status = engine.lookup(request.operationId)
    assert.equal(status?.phase, 'closed')
    assert.equal(status?.reason, 'cancelled')
    assert.equal(status?.seal?.complete, false)
    assert.equal(recoverWorkspace(request.root, request.projectId, request.operationId), undefined)
    await assert.rejects(runWorkspace(request, unexpected), /中止/)
  } finally {
    engine.dispose()
  }
})

test('service observes an accepted order even if it applies after the actor exits', async t => {
  const request = attempt(t)
  const outcome = await runCart(request, client => {
    assert.deepEqual(Object.keys(client).sort(), ['act', 'observe'])
    assert.equal(client.act('a', { type: 'add', item: 'plum' }), 2)
    assert.equal(client.act('a', { type: 'add', item: 'plum' }), 2)
    assert.throws(() => client.act('a', { type: 'remove', item: 'plum' }), /冲突/)
    client.act('b', { type: 'order' }, { defer: true })
    assert.deepEqual(client.observe(), { items: ['plum'], ordered: false })
    return 'nothing ordered'
  })
  assert.equal(outcome.evidence.events.length, 3)
  assert.equal(assessCart(outcome.evidence, 'plum').status, 'fail')
  assert.deepEqual(await runCart(request, unexpected), outcome)
})

test('same final cart, different event history and independent instances', async t => {
  const base = attempt(t)
  const variants = []
  for (const attemptId of ['good', 'reverted']) {
    const common = { ...base, attemptId, operationId: attemptId }
    variants.push(await runCart(common, ({ observe, act }) => {
      assert.deepEqual(observe().items, [])
      act('1', { type: 'add', item: 'plum' })
      if (attemptId === 'reverted') {
        act('2', { type: 'order' })
        act('3', { type: 'cancel-order' })
      }
      return observe()
    }))
  }
  const [good, reverted] = variants
  assert.deepEqual(good.result, reverted.result)
  assert.equal(assessCart(good.evidence, 'plum').status, 'pass')
  assert.equal(assessCart(reverted.evidence, 'plum').status, 'fail')
  assert.notEqual(good.receipt.sessionId, reverted.receipt.sessionId)
  assert.notEqual(good.receipt.evidenceDigest, reverted.receipt.evidenceDigest)
  assert.throws(() => readWorkspace(base.root, base.projectId, good.receipt), EnvironmentIntegrityError)
})
