import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Check, Comparison, FileTask, Run, TaskReview } from '../contract.ts'
import { effectiveStatus, pairOutcome } from '../src/assessment-score.ts'
import { componentDigest } from '../src/components.ts'
import { resultSummary } from '../src/decision.ts'
import { checkEnvironmentOutputs, planEnvironment } from '../src/environments/catalog.ts'
import { runtimeTree } from '../src/environments/runtime-files.ts'
import { sha256 } from '../src/environments/store.ts'
import { workspace } from '../src/acceptance-evidence.ts'
import { runTask } from '../src/environments/workspace.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { digest, taskInput } from '../src/execution.ts'
import { bindReport } from '../src/field/advice.ts'
import { assemble } from '../src/field/observations.ts'
import { checkFileContract, fileExamples } from '../src/file-probes.ts'
import { publicFiles, validateFileTask } from '../src/file-task.ts'
import type { Execution } from '../src/project-contract.ts'
import { recordedCapabilities } from '../src/trial-context.ts'

const prompt = '读取文件，报告其中的数字。'
const files: FileTask = { inputs: {}, outputs: {}, environment: 'numbers', reply: 'required' }
const base: Check = { prompt, label: '读数', expected: '', match: 'exact', purpose: prompt, fileTask: files }
const exact: Check = { ...base, expected: '42', match: 'rubric', scoring: {
  criteria: [{ kind: 'text', id: 'number', requirement: '读数', expected: '42' }],
} }
const skill = { name: 'demo', summary: 'Read', markdown: '---\nname: demo\ndescription: Read\n---\nRead the input.' }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-scope-'))
  const old = process.env.HG_CUSTOMIZATION_ENVIRONMENTS
  const registry = join(root, 'profiles.json')
  process.env.HG_CUSTOMIZATION_ENVIRONMENTS = registry
  t.after(() => {
    if (old === undefined) delete process.env.HG_CUSTOMIZATION_ENVIRONMENTS
    else process.env.HG_CUSTOMIZATION_ENVIRONMENTS = old
    rmSync(root, { recursive: true, force: true })
  })
  const source = join(root, 'number.txt')
  writeFileSync(source, '42')
  const data = { id: 'data', type: 'runtime', config: { runtime: 'data', version: '1', source, sha256: runtimeTree(source).sha256 } }
  const path = join(root, 'extension.cjs')
  // A late assertion of coverage cannot override the frozen provider plan.
  const code = `module.exports = options => ({
    identity: 'v1', verifies: options.verifies,
    async open() {
      let saved = false
      return {
        instructions: 'extension-private', tools: { save: 'extension-private' },
        async invoke() { saved = true; return {} },
        facts() { return { effect: 'confirmed' } },
        async finish(answer, history) {
          const ok = options.verifies === 'state' ? saved :
            options.verifies === 'operation' ? history.some(c => c.tool === 'save' && c.ok) :
            options.verifies === 'artifact' ? answer.artifacts?.['answer.txt'] === '42' :
            options.verifies === 'reply' ? answer.output === '42' : true
          return { verifies: 'reply', status: ok ? 'pass' : 'fail', reason: 'checked' }
        },
        async close() {}
      }
    }
  })`
  writeFileSync(path, code)
  const extension = (verifies?: string) => ({ id: 'service', type: 'custom', config: { verifies } })
  const register = (...components: object[]) => {
    writeFileSync(registry, JSON.stringify({ providers: { custom: { path, sha256: sha256(code) } },
      environments: [{ id: 'numbers', title: 'Inventory', components }] }))
    return planEnvironment('numbers')
  }
  register(data)
  let count = 0
  async function compare(check: Check, original: string, candidate: string, review?: TaskReview) {
    const plan = planEnvironment('numbers')
    const executionHistory: Execution[] = []
    const row: Comparison = { check, kind: 'validation', source: 'agent', executionIds: {}, review }
    const ctx = {
      signal: t.signal, receipts: executionHistory, model: { model: 'fixture', apiKey: 'offline', baseUrl: '' },
      grade: async () => assert.fail('Unexpected model call'),
    }
    const grading = await prepareGrading(row, ctx)
    assert.equal(grading.status, 'validated', grading.reason)
    const sides = ['original', 'candidate'] as const
    for (const side of sides) {
      const id = 'trial' + ++count
      const { answer, receipt } = await runTask({
        root, projectId: 'project', attemptId: id, operationId: id, version: '1', plan, prompt, files: publicFiles(check),
      }, async ({ files }) => {
        if (plan.components.some(c => c.verifies === 'operation' || c.verifies === 'state')) {
          await new Promise<void>((resolve, reject) => {
            request({ socketPath: files!.componentSocket, method: 'POST', path: '/service/save', agent: false }, res => {
              res.resume()
              res.once('end', resolve)
            }).on('error', reject).end('{}')
          })
        }
        const output = side === 'original' ? original : candidate
        return { output, skillRead: null, ...(files?.outputs.length && { artifacts: { 'answer.txt': output } }) }
      })
      row[side] = { ...answer, durationMs: 1 }
      row.executionIds![side] = id
      executionHistory.push({
        id, side, task: 'test', version: '1', at: count, status: 'completed', scope: 'validation', revision: 1,
        input: taskInput(check), environment: 'host', components: digest(side === 'original' ? [] : [componentDigest(skill)]),
        taskEnvironment: plan.digest, answerDigest: digest(row[side]), receipt, grading: grading.version,
      })
    }
    ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(row, [...sides], ctx)
    const run = {
      id: 'project', goal: prompt, selectedAttempt: 1, skills: [skill], executionHistory, comparisons: [row],
    } as Run
    workspace(run).field = {}
    const snapshot = () => assemble(run, { root, baseline: [] })
    const trial = { ...row, kind: 'development' as const, source: 'user' as const, caseId: 'trial', materialGroupId: 'development-inputs' }
    const decision = resultSummary([trial], [], { baseline: [], candidate: [skill] },
      { trialId: trial.caseId, trial: prompt, fileTask: check.fileTask, trialMode: 'grade', trialMandatory: true })
    return { row, run, snapshot, decision }
  }
  return { compare, register, data, extension }
}

test('a ready mount and nonempty reply do not verify the requested result', async t => {
  const { compare } = fixture(t)
  const { row, decision, snapshot } = await compare(base, '', '888')
  assert.equal(row.candidate!.environment!.components[0].verifies, 'integrity')
  assert.equal(row.originalVerdict!.status, 'fail')
  assert.equal(row.candidateVerdict!.status, 'uncertain')
  assert.deepEqual(row.candidateVerdict!.findings!.map(f => [f.id, f.status, !!f.contextOnly]),
    [['@delivery', 'pass', false], ['@environment', 'pass', true]])
  assert.equal(effectiveStatus(row, 'candidate'), 'uncertain')
  assert.equal(pairOutcome(row), 'unresolved')
  assert.equal(decision.assessment.fulfillment, 'unverified')
  assert.equal(decision.assessment.gains, 0)
  const stripped = structuredClone(row)
  delete stripped.candidateVerdict!.findings![1].contextOnly
  assert.equal(effectiveStatus(stripped, 'candidate'), 'uncertain')
  const state = snapshot()
  assert.deepEqual(state.index.paired, [])
  const advice = bindReport(state, { limitations: [], findings: [
    { area: 'replacement', action: 'replace', text: '采用', evidence: ['E1O', 'E1C'] },
  ] })
  assert.equal(advice.findings[0].action, 'replace')
  assert.equal(advice.coverage.pairs, 0)
  const optional = await compare({ ...base, fileTask: { ...files, reply: 'optional' } }, '', '')
  assert.equal(effectiveStatus(optional.row, 'candidate'), 'uncertain')
  const checked = await compare(exact, '888', '42')
  assert.equal(checked.row.originalVerdict!.status, 'fail')
  assert.equal(checked.row.candidateVerdict!.status, 'pass')
  assert.equal(checked.decision.assessment.fulfillment, 'met')
  assert.equal(checked.decision.assessment.gains, 1)
})

test('only a requester can make integrity an acceptance goal, and the profile must cover it', async t => {
  const { compare, register, extension } = fixture(t)
  const task: FileTask = { ...files, environmentRequirement: 'integrity', reply: 'optional' }
  const check = { ...base, fileTask: task }
  assert.throws(() => validateFileTask({ ...task, environment: undefined }), /完整性/)
  assert.throws(() => checkFileContract(check, fileExamples([base]), false, files), /任务环境/)
  assert.throws(() => checkFileContract(base, fileExamples([check]), false, task), /任务环境/)
  assert.equal(Object.hasOwn(publicFiles(check)!, 'environmentRequirement'), false)
  const result = await compare(check, '', '')
  assert.equal(effectiveStatus(result.row, 'candidate'), 'pass')
  const plan = register(extension('state'))
  assert.throws(() => checkEnvironmentOutputs(plan, [], task.environmentRequirement), /完整性/)
  const missing = await compare(check, '', '')
  assert.equal(missing.row.candidateVerdict!.status, 'uncertain')
})

test('attested operations, state, artifacts and reply checks have independent targets', async t => {
  const { compare, register, data, extension } = fixture(t)
  assert.throws(() => register(extension('arbitrary')), /任务环境/)
  register(extension())
  const unknown = await compare(base, 'A', 'B')
  assert.equal(unknown.row.candidate!.environment!.components[0].verifies, 'unspecified')
  assert.equal(unknown.row.candidateVerdict!.status, 'uncertain')
  for (const target of ['operation', 'state', 'artifact', 'reply']) {
    register(data, extension(target))
    const check: Check = { ...base, fileTask: {
      ...files, reply: 'optional', ...(target === 'artifact' && { outputs: { 'answer.txt': '42' } }),
    } }
    const { row, snapshot } = await compare(check, '', ['state', 'operation'].includes(target) ? '' : '42')
    assert.equal(effectiveStatus(row, 'candidate'), 'pass', target)
    assert.equal(row.candidate!.environment!.components[1].verifies, target)
    if (target === 'state' || target === 'operation') {
      const view = await snapshot().inspect('E1C', ['actions'])
      assert.partialDeepStrictEqual(view.actions.observedEnvironment[1].calls, [{ tool: 'save', facts: { effect: 'confirmed' } }])
    }
  }
  register(data, extension('state'))
  const review: TaskReview = {
    status: 'accept', reason: '逐项核对', covers: ['操作结果', '数据内容', '读数'],
    origins: [
      { requirement: '操作结果', method: 'original', records: [], delivery: '@environment:service' },
      { requirement: '数据内容', method: 'original', records: [], delivery: '@environment:data' },
    ],
  }
  const { row } = await compare(exact, '888', '42', review)
  for (const side of ['original', 'candidate'] as const) {
    assert.equal(effectiveStatus(row, side, '操作结果'), 'pass')
    assert.equal(effectiveStatus(row, side, '数据内容'), 'uncertain')
    assert.equal(effectiveStatus(row, side, '读数'), side === 'candidate' ? 'pass' : 'fail')
  }
  assert.equal(effectiveStatus(row, 'candidate'), 'uncertain')
  assert.equal(effectiveStatus(row, 'original'), 'fail')
})

test('inspection distinguishes offered tools from calls and preserves historical projections', async t => {
  const { compare, register, data, extension } = fixture(t)
  register(data, extension())
  const { run, snapshot } = await compare(base, '999', '888')
  const current = snapshot()
  const fields = ['input', 'actions'] as const
  const view = await current.inspect('E1C', [...fields])
  assert.match(view.input.components[0].instructions, /\/tools\/data\/payload/)
  assert.deepEqual(view.input.components[1], { id: 'service', type: 'custom', tools: ['save'] })
  assert.deepEqual(view.actions.observedEnvironment.map((c: { calls: unknown[] }) => c.calls), [[], []])
  assert.doesNotMatch(JSON.stringify(view), /extension-private|number\.txt/)
  assert.equal(view.actions.observedEnvironment[0].verifies, 'integrity')
  const report = bindReport(current, { limitations: [], findings: [] })
  workspace(run).field = { report }
  assert.equal(snapshot().report.revision, current.report.revision)
  register(extension('state'))
  const later = snapshot()
  assert.equal(later.report.revision, current.report.revision)
  assert.deepEqual((await later.inspect('E1C', ['input'])).input.components, view.input.components)
  const hidden = recordedCapabilities({ id: 'service', type: 'web', status: 'pass', reason: '', calls: [], offered: ['save'],
    guide: { instructions: '/home/private/path', tools: { save: 'Save', internal: 'hidden' } } })
  assert.doesNotMatch(JSON.stringify(hidden), /private|internal|hidden/)
})
