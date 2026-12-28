import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  canExportEntry, canSelfDownload, componentSources,
} from '../src/controls.ts'
import { componentDigest } from '../src/components.ts'
import { Records } from '../src/records.ts'
import { Workflow } from '../src/workflow.ts'
import { demoSkill, makeEngines, makeRuntime } from './workflow-fixture.ts'

test('withdrawal restricts only explicit component reuse, including a second copy of those same bytes', t => {
  const records = new Records(':memory:')
  const runtime = makeRuntime()
  const flow = new Workflow(runtime, records, makeEngines())
  records.claimNext = () => undefined
  t.after(async () => {
    await flow.close()
    records.close()
  })
  const source = flow.start({ goal: 'label records', trial: 'example', expected: 'OK', policy: 'specified' })
  source.skills = [demoSkill]
  records.put(source)
  const copy = { ...source, id: 'copy', reusedComponentSources: componentSources(source.skills, source) }
  records.put(copy)
  const secondCopy = { ...copy, id: 'another', reusedComponentSources: componentSources(source.skills, copy) }
  const original = { ...structuredClone(source), id: 'authored', parentId: source.id, baselineId: source.id }
  assert.equal(canSelfDownload(secondCopy, records).allowed, true)
  const other = { ...demoSkill, name: 'other', origin: { id: 'other', version: '1', trialOnly: true as const } }
  source.skills = [demoSkill, other]
  records.put(source)
  assert.equal(canSelfDownload(source, records).allowed, false)
  assert.equal(canSelfDownload(secondCopy, records).allowed, true)
  assert.equal(canExportEntry(source, records, 'self', componentDigest(demoSkill), false).allowed, true)
  const dependent = { ...demoSkill, requires: [{ name: other.name, sha256: componentDigest(other) }] }
  assert.equal(canExportEntry({ ...source, skills: [dependent, other] }, records, 'self',
    componentDigest(dependent), false).allowed, false)
  source.materialGroups![0].revokedAt = Date.now()
  records.put(source)
  assert.equal(canSelfDownload(copy, records).allowed, true)
  assert.equal(canSelfDownload(secondCopy, records).allowed, true)
  source.publicationBlocked = { at: Date.now(), by: 'user', reason: 'stop' }
  records.put(source)
  assert.equal(canSelfDownload(copy, records).allowed, false)
  assert.equal(canSelfDownload(secondCopy, records).allowed, false)
  assert.equal(canSelfDownload(original, records).allowed, true)
})
