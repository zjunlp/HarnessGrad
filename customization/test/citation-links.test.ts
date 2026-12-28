import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Comparison, Run } from '../contract.ts'
import { acceptanceChecks } from '../src/acceptance-checks.ts'
import { acceptanceResources } from '../src/acceptance-resources.ts'
import { api } from '../src/api.ts'
import { configuration } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { publicReviewData } from '../src/public-evidence.ts'
import { observationAssessmentsFor } from '../src/public-research.ts'
import { researchSession } from '../src/research.ts'
import { researchInputs, researchWorkspace } from '../src/research-workspace.ts'
import type { Workflow } from '../src/workflow.ts'

const model = { apiKey: 'local-fixture', model: 'fixture', baseUrl: 'http://127.0.0.1:1' }

function fixture() {
  const row: Comparison = {
    kind: 'development', source: 'agent', publicCase: { id: 'test', example: 1, revision: 1 },
    check: {
      label: 'Unit', prompt: 'Count observations.', expected: '3', match: 'exact', purpose: 'Record width',
      conditions: ['device B'], doubts: ['Verify device type'],
      trialMaterials: { evidenceIds: ['source-A'], criterionEvidence: [{ criterion: 'Q1', evidenceIds: ['source-A'] }] },
    },
  }
  const run: Run = {
    id: 'sample', title: 'Sample', mode: 'offline', goal: 'Verify record layout', stage: 'validating',
    actor: 'fixture', planner: 'fixture', harnessVersion: 'test', activities: [], createdAt: 1, updatedAt: 2,
    comparisons: [row],
    sources: [{ title: 'Guide', excerpt: 'A uses pairs', url: 'https://example.org/a' },
      { title: 'Update', excerpt: 'B uses triples', url: 'https://example.org/b' }],
    evidence: [],
    findings: [
      { id: 'old', at: 2, claim: 'Version A', relation: 'supports', rationale: 'Old spec', evidenceId: 'source-A' },
      { id: 'update', at: 3, claim: 'Version B', relation: 'supports', rationale: 'Correct model',
        evidenceId: 'source-B', supersedes: 'old' },
      { id: 'objection', at: 4, claim: 'Version B', relation: 'contradicts', rationale: 'Double-check calibration',
        evidenceId: 'source-B' },
      { id: 'unrelated', at: 5, claim: 'Version B.2', relation: 'gap', rationale: 'Different task' },
    ],
    materialGroups: [{ id: 'development-inputs', label: 'Samples', purpose: 'development',
      caseCount: 1, mandatory: false, allowDistribution: false, allowOutboundSearch: false }],
    acceptance: { id: 'review', candidate: 0, startedAt: 1, updatedAt: 2, status: 'running',
      conditions: [], notes: [], proofs: [], cases: [] },
  }
  run.evidence = run.sources!.map((item, i) => ({ ...item, kind: 'abstract', at: 1, id: i ? 'source-B' : 'source-A' }))
  return { run, row }
}

test('peer and delivery readers follow a rewritten claim and its counterevidence, rechecking current grants', async t => {
  const { run } = fixture()
  const tool = acceptanceChecks({ run, space: run.acceptance!, request: { model, signal: t.signal }, log() {} })
    .find(tool => tool.name === 'inspect_citation')!
  const inspect = () => tool.execute({ evidenceId: 'source-A' }) as Promise<{
    researchFindings: { id: string; replacedBy?: string }[]
  }>
  const peer = () => JSON.parse(publicReviewData(run, 0)).cases[0]
  const visible = peer()
  assert.deepEqual(visible.sourceEvidenceIds, ['source-A'])
  assert.equal(visible.trialMaterials.criterionEvidence[0].criterion, 'Q1')
  assert.deepEqual(visible.conditions, ['device B'])
  assert.deepEqual(visible.doubts, ['Verify device type'])
  assert.deepEqual(visible.researchFindings.map((f: { id: string }) => f.id), ['old', 'update', 'objection'])
  assert.deepEqual((await inspect()).researchFindings, visible.researchFindings)
  assert.equal(visible.researchFindings[0].replacedBy, 'update')
  run.evidence![1].developmentFiles = [{ groupId: 'development-inputs' }]
  run.materialGroups![0].revokedAt = 20
  const current = await inspect()
  assert.deepEqual(current.researchFindings.map(f => f.id), ['old'])
  assert.equal(current.researchFindings[0].replacedBy, undefined)
  assert.doesNotMatch(JSON.stringify(peer()), /source-B|Correct model|Double-check|Different task/)
  assert.ok('error' in (await tool.execute({ evidenceId: 'source-B' }) as object))
})

test('released criteria and opinion links retain public citations without private handles, even on replay', () => {
  const { run, row } = fixture()
  run.comparisons!.push({
    kind: 'validation', source: 'agent', check: { ...row.check, prompt: 'Private prompt',
      trialMaterials: {
        files: [{ name: 'unreleased.txt', use: 'expected', id: 'ace-secret' }],
        evidenceIds: ['ace-secret', 'source-A'],
        criterionEvidence: [{ criterion: 'width', evidenceIds: ['source-B', 'ace-secret'] }],
      } },
  })
  run.opinionRevisions = [{ id: 'note', author: 'user', basis: 'Check type', at: 3, limitations: [],
    originalRefs: [{ kind: 'source', id: 'source-A' }, { kind: 'source', id: 'ace-secret', label: 'Internal draft' }] }]
  const config = configuration({})
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(run, config)), /Private prompt|ace-secret|Internal draft/)
  run.stage = 'unchanged'
  run.acceptance!.status = 'completed'
  const view = consoleSnapshot(JSON.parse(JSON.stringify(run)), config)
  assert.deepEqual(view.comparisons![1].check.trialMaterials, {
    evidenceIds: ['source-A'], criterionEvidence: [{ criterion: 'width', evidenceIds: ['source-B'] }],
  })
  assert.deepEqual(view.opinions![0].originalRefs, [{ kind: 'source', id: 'source-A' }])
  assert.doesNotMatch(JSON.stringify(view), /unreleased.txt|ace-secret|Internal draft/)
  assert.equal(run.comparisons![1].check.trialMaterials?.files?.[0].id, 'ace-secret')
})

test('restricted originals and derivatives expose metadata to peers and reviewers unless the user chose internal trials', async t => {
  const { run } = fixture()
  const space = run.acceptance!
  const origin = { id: 'guide@1', version: '1', trialOnly: true as const }
  const original = { name: 'guide', markdown: 'restricted original', summary: 'Guide', origin }
  const derivative = { name: 'derived', markdown: 'restricted guide', summary: 'Variant',
    derivedFrom: origin, files: { 'note.md': 'restricted note' } }
  const pending = { name: 'other', markdown: 'pending text', summary: 'Other',
    origin: { id: 'other@1', version: '1', licensePending: true as const } }
  run.baselineId = 'start'
  run.attempts = [{ reason: 'test', changes: [], skills: [derivative, pending],
    citations: [{ component: 'derived', evidenceId: 'source-A', claim: 'restricted citation' }] }]
  run.steps = [{ tool: 'inspect_skill', summary: 'Read', startedAt: 1, endedAt: 2, outcome: 'done',
    catalogRead: { id: origin.id, path: 'SKILL.md' } }]
  space.candidate = 1
  const peer = () => publicReviewData(run, 1, undefined, [original])
  const inspect = () => acceptanceChecks({
    run, space, request: { model, signal: t.signal }, log() {}, readOriginal: () => original, baseline: [original],
  }).find(tool => tool.name === 'inspect_component')!.execute
  assert.match(peer(), /guide@1/)
  assert.match(peer(), /pending text/)
  assert.doesNotMatch(peer(), /restricted/)
  const read = inspect()
  const inventory = JSON.stringify(await read({}))
  assert.match(inventory, /内部试验/)
  assert.doesNotMatch(inventory, /restricted/)
  assert.match(JSON.stringify(await read({ component: 'other' })), /pending text/)
  for (const selection of [{ component: 'derived' }, { component: 'derived', path: 'note.md' },
    { catalogId: origin.id }, { catalogId: origin.id, component: 'other' }]) {
    assert.match(JSON.stringify(await read(selection)), /内部试验/)
  }
  assert.doesNotMatch(JSON.stringify(space.proofs), /restricted/)
  run.trialOnly = true
  assert.match(peer(), /restricted original/)
  assert.match(JSON.stringify(await inspect()({ component: 'derived', path: 'note.md' })), /restricted note/)
  assert.match(JSON.stringify(await inspect()({ catalogId: origin.id })), /restricted original/)
})

test('a supplemental judgment needs its own current grants and stays in the commissioning workspace', () => {
  const { run } = fixture()
  const space = run.acceptance!
  const assessment: NonNullable<Run['observationAssessments']>[number] = {
    request: 'basis', execution: 'case', sourceRunId: run.id, side: 'original', candidate: 0,
    postHocEvaluation: { attachedAt: 3, priorBlind: false, reason: 'Check result' },
    criteria: { expected: 'Reference from attachment', match: 'exact', trialMaterials: {
      files: [{ id: 'chosen', name: 'answer.txt', use: 'expected', developmentFiles: [{ groupId: 'development-inputs' }] }],
    } },
    grading: { methods: [], checks: [], version: 'v1', status: 'validated' },
    verdict: { status: 'pass', reason: 'Matches' },
  }
  run.observationAssessments = [assessment]
  const own = { ...assessment, criteria: { ...assessment.criteria, expected: 'Independent', trialMaterials: undefined } }
  space.field = { publicAssessments: [own] }
  assert.deepEqual(observationAssessmentsFor(run, 'case'), [assessment])
  assert.deepEqual(observationAssessmentsFor(run, 'case', undefined, space), [assessment, own])
  assert.deepEqual(observationAssessmentsFor(run, 'case', undefined, structuredClone(space)), [assessment])
  const revoked = structuredClone(run)
  revoked.materialGroups![0].revokedAt = 20
  const records = { get: () => revoked }
  assert.deepEqual(observationAssessmentsFor(run, 'case', records), [])
  assert.deepEqual(observationAssessmentsFor(run, 'case', records, space), [own])
})

test('a saved analysis output is readable by exact evidence/file pair and recomputable by the reviewer until revocation',
  { skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires Bubblewrap' }, async t => {
  const { run } = fixture()
  const home = await mkdtemp(join(tmpdir(), 'citation-links-'))
  const prev = process.env.HG_CUSTOMIZATION_DIR
  process.env.HG_CUSTOMIZATION_DIR = home
  t.after(async () => {
    if (prev === undefined) delete process.env.HG_CUSTOMIZATION_DIR
    else process.env.HG_CUSTOMIZATION_DIR = prev
    await rm(home, { recursive: true, force: true })
  })
  run.reference = '7'
  run.fileTask = { inputs: { 'value.txt': '7' }, outputs: {} }
  const workspace = researchInputs(run)
  const input = researchWorkspace({ runId: run.id, ...workspace }).list()[0]
  const session = researchSession({ runId: run.id, signal: t.signal, actor: 'planner', evidence: run.evidence,
    ...workspace, readMaterials: () => ({ reference: run.reference }), onSource() {}, onActivity() {} })
  t.after(() => session.close())
  const analysis = session.tools.find(tool => tool.name === 'analyze_python')!
  const result = await analysis.execute({
    code: 'from pathlib import Path\nPath("raw.dat").write_bytes(bytes([0,int(reference),255]))\nPath("zero.txt").touch()',
    materials: ['reference'], fileIds: [input.id], outputFiles: ['raw.dat', 'zero.txt'],
  }) as { evidenceId: string; files: { id: string }[] }
  assert.ok(result.evidenceId)
  const options = { run, space: run.acceptance!, request: { model, signal: t.signal }, log() {} }
  const check = acceptanceChecks(options).find(tool => tool.name === 'inspect_citation')!
  const read = () => check.execute({ evidenceId: result.evidenceId }) as
    Promise<{ files: { id: string }[]; inputs: { id: string }[]; error?: string }>
  const { files, inputs } = await read()
  assert.deepEqual(files.map(f => f.id), result.files.map(f => f.id))
  assert.deepEqual(inputs.map(f => f.id), [input.id])
  const resources = acceptanceResources(options)
  t.after(() => resources.close())
  const compute = () => resources.tools.find(tool => tool.name === 'analyze_python')!.execute({
    code: 'assert workspace["raw.dat"][1] == int(workspace["value.txt"])\nprint(workspace["raw.dat"][1])',
    fileIds: [files[0].id, inputs[0].id],
  }) as Promise<{ stdout?: string; error?: string }>
  assert.equal((await compute()).stdout, '7\n')
  const app = api({ records: { get: () => run } } as unknown as Workflow)
  t.after(() => app.close())
  const download = (i = 0, id = result.evidenceId) =>
    app.inject({ url: '/api/customization/runs/sample/research-outputs/' + id + '/' + files[i].id })
  const raw = await download()
  assert.equal(raw.statusCode, 200)
  assert.deepEqual(raw.rawPayload, Buffer.from([0, 7, 255]))
  assert.equal(raw.headers['cache-control'], 'no-store')
  const empty = await download(1)
  assert.equal(empty.statusCode, 200)
  assert.equal(empty.rawPayload.length, 0)
  assert.equal((await download(0, 'source-A')).statusCode, 404)
  run.materialGroups![0].revokedAt = Date.now()
  assert.ok((await read()).error)
  assert.ok((await compute()).error)
  assert.equal((await download()).statusCode, 404)
})
