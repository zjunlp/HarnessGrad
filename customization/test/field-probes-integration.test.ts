import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { text } from 'node:stream/consumers'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { example, type Runtime } from '../src/config.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { readInteractionEvidence } from '../src/environments/interaction-evidence.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { assemble } from '../src/field/observations.ts'
import { calculationEvidence } from '../src/field/recompute.ts'
import { Records } from '../src/records.ts'
import { SubmissionIssue } from '../src/planner.ts'
import { reviewTask } from '../src/task-review.ts'
import { replayable } from '../src/trials.ts'

type Index = ReturnType<typeof assemble>['index']

const fixture = (id: string) => ({
  inputs: { 'input.txt': id },
  outputs: { 'id.json': JSON.stringify({ id }), 'summary.txt': 'ID ' + id },
})

for (const scenario of ['probes', 'observation'] as const) test({
  probes: 'real field execution preserves receipts through a new trial, later baselines and a fresh repeat',
  observation: 'a private ungraded probe captures answers, operations and repeats without a reference, review or grade',
}[scenario], async t => {
  const observing = scenario === 'observation'
  const resume = false
  const mixed = false
  const dir = mkdtempSync(join(tmpdir(), 'field-experiment-'))
  const store = new Records(join(dir, 'runs.sqlite'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const model = { model: 'fixture', apiKey: 'offline-fixture', baseUrl: 'https://example.invalid' }
  const runtime: Runtime = {
    actor: model, planner: model, status: {
      mode: 'offline', planner: model.model, actor: model.model, example, available: true,
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
    },
  }
  const skill = { name: 'ids', summary: 'ids', markdown: '---\nname: ids\ndescription: Keep IDs\n---\nPreserve leading zeros.' }
  const prompt = 'Extract the identifier.'
  // Start at the service's locked handoff. Only the model, installation and
  // answer adapters are synthetic. The experiment owns dispatch and evidence.
  const run: Run = {
    id: 'field-example', title: 'Identifiers', goal: 'Keep all digits in both files.', reference: 'private-reference',
    createdAt: 1, updatedAt: 1, mode: 'offline', policy: 'independent', deliveryReview: true,
    stage: 'validating', phase: 'evaluation', pendingSelection: 1, selectedAttempt: 1,
    harness: 'codex', harnessVersion: 'fixture', actor: model.model, planner: model.model, activities: [],
    skill, skills: [skill], attempts: [{ skills: [skill], reason: 'formatting', changes: [] }],
    trial: prompt, fileTask: fixture('012'),
    comparisons: [{
      kind: 'development', source: 'user', candidateOnly: true,
      check: { label: 'public', purpose: 'public', prompt, match: 'exact', expected: 'public', fileTask: fixture('012') },
    }],
  }
  if (resume) run.validation = { prompt: prompt + ' Please retain all digits in 023.', expected: '023' }
  let reviews = 0
  const asked: string[] = []
  let proofIds: string[] | undefined
  const unexpected = (): never => assert.fail('unexpected model or author call')
  let failure: unknown
  const engines: Engines = {
    designTool: unexpected, designChecks: unexpected, createTask: unexpected, session: unexpected,
    grade: observing ? unexpected : async ({ outputs }) => outputs.map(output => ({ status: output === '023' ? 'pass' : 'fail', reason: 'digits' })),
    reviewTask: async input => {
      if (observing) unexpected()
      if (!resume) return reviewTask(input, async () => ({ issues: [] }))
      if (++reviews === 1) throw new SubmissionIssue('missing review')
      return { status: 'accept', reason: 'verified' }
    },
    actors: { codex: {
      verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
      async answer({ files, skills, prompt }) {
        assert.doesNotMatch(JSON.stringify({ files, prompt }), /private-|ID 0|expected/)
        const selected = !!skills?.length
        if (resume && !files) {
          asked.push(prompt)
          return { output: selected ? '023' : '23', skillRead: selected }
        }
        const id = files!.inputs['input.txt']
        if (observing && id === '034') {
          assert.ok(files!.serviceSocket)
          const response = await new Promise<string>((resolve, reject) => {
            request({ socketPath: files!.serviceSocket, path: '/marker', agent: false }, res =>
              text(res).then(resolve, reject)).on('error', reject).end()
          })
          assert.equal(response, 'green')
        }
        if (mixed && id === '023') {
          const artifacts = fixture(id).outputs
          artifacts[selected ? 'summary.txt' : 'id.json'] = 'wrong'
          return { output: '', artifacts, skillRead: selected }
        }
        asked.push(id + (selected ? '/candidate' : '/original'))
        return { output: '', artifacts: fixture(selected ? id : String(Number(id))).outputs, skillRead: selected }
      },
    } },
    async acceptanceSession(session) {
      const call = async (name: string, args: Record<string, unknown>) => {
        session.onModelActivity?.('started')
        session.onModelActivity?.('completed')
        const result = await session.tools.find(t => t.name === name)!.execute(args) as Record<string, unknown>
        assert.ok(!result.error, String(result.error))
        return result
      }
      try {
        if (session.tools.some(t => t.name === 'review_scope')) {
          assert.equal(asked.length, 0)
          await call('submit_assessment', { focus: 'Both files', disconfirm: 'Dropped zeros', paired: mixed, rationale: 'Check first.' })
          return
        }
        assert.ok(session.tools.some(t => t.name === 'plan_cases'))
        if (observing) {
          const args = {
            observeOnly: true, purpose: 'private-probe', prompt, inputs: fixture('034').inputs,
            service: { routes: [{ method: 'GET', path: '/marker', response: 'green' },
              { method: 'GET', path: '/other', response: 'unvisited-marker' }] },
          }
          const probe = await call('run_probe', args)
          assert.partialDeepStrictEqual(probe, { comparison: 2, observeOnly: true, selected: 'candidate',
            candidate: 'observed', original: 'unmeasured' })
          const first = (probe.evidence as Index).list.find(i => i.cite === 'E2C')
          assert.partialDeepStrictEqual(first, { observeOnly: true, inspectable: true })
          await call('run_probe', { ...args, purpose: 'same input' })
          await call('compare_probe', { comparison: 2 })
          const repeat = { comparison: 2, total: 1, reason: 'private-repeat' }
          await call('repeat_probe', repeat)
          assert.deepEqual((await call('repeat_probe', repeat)).repeats, ['observed'])
          const cites = ['E2C', 'E2O', 'E2CR1']
          const details = await call('inspect_records', { cites, sections: ['input', 'answer', 'check', 'reference'] })
          const entries = details.records as Record<string, any>[]
          assert.deepEqual(entries.map(r => r.answer.artifacts['summary.txt']), ['ID 034', 'ID 34', 'ID 034'])
          assert.ok(entries.every(r => r.check.ungraded && r.check.status === 'unknown' && r.reference.observeOnly))
          const evidence = (await call('acceptance_state', {})).evidence as Index
          assert.deepEqual(evidence.paired, [])
          assert.equal(evidence.coverage.reviewablePairs, undefined)
          assert.equal(evidence.coverage.unseen, 0)
          const trial = { area: 'reuse', action: 'trial', text: 'Trial only on similarly formatted records.', evidence: ['E2C'] }
          const advice = { findings: [trial], limitations: ['Unscored synthetic record.'], disputes: [] }
          const missing = await call('submit_assessment', advice)
          assert.equal(missing.saved, false)
          assert.match(JSON.stringify(missing), /green/)
          assert.doesNotMatch(JSON.stringify(missing), /unvisited-marker/)
          if (process.env.HG_BWRAP_BIN) {
            const code = 'for r in records.values():\n' +
              '    assert r["observeOnly"]\n' +
              '    print(r["actions"]["observedService"]["calls"][0]["body"], r["artifacts"]["summary.txt"])'
            const calc = await call('recompute_records', { cites, code })
            assert.equal(calc.ok, true)
            assert.equal(String(calc.stdout).trim(), 'green ID 034\ngreen ID 34\ngreen ID 034')
            assert.equal(calc.proofIds, undefined)
          }
          const reject = async (args: Record<string, unknown>, tool = 'submit_assessment') => {
            const value = await session.tools.find(t => t.name === tool)!.execute(args) as { error?: string }
            assert.ok(value.error)
          }
          assert.ok(!session.tools.some(t => t.name === 'challenge_criterion'))
          await reject({ ...advice, findings: [{ ...trial, action: 'use' }] })
          await reject({ ...advice, findings: [{ ...trial, area: 'replacement', action: 'replace', evidence: cites.slice(0, 2) }] })
          await reject({ ...advice, repair: [{ cite: 'E2C', requirement: run.goal, cause: 'incorrect' }] })
          await reject({ ...advice, disputes: [{ cite: 'E2C', criterion: '@result', reason: 'ungraded' }] })
          assert.deepEqual(await call('submit_assessment', advice), { saved: true })
          return
        }
        const args = { purpose: 'private-probe', prompt, ...fixture('034') }
        const probe = await call('run_probe', args)
        assert.equal(probe.comparison, 2)
        const candidate = (probe.evidence as Index).list.find(e => e.comparison === 2)!
        assert.equal(candidate.source, 'exploration')
        assert.equal(candidate.status, 'pass')
        assert.equal(candidate.inspectable, true)
        await call('run_probe', args)
        await call('compare_probe', { comparison: 2 })
        await call('compare_probe', { comparison: 2 })
        const repeat = { comparison: 2, total: 1, reason: 'private-repeat' }
        await call('repeat_probe', repeat)
        const index = (await call('repeat_probe', repeat)).evidence as Index
        assert.deepEqual(index.paired, [2])
        const cites = index.list.filter(e => e.comparison === 2).map(e => e.cite)
        assert.equal(cites.length, 3)
        assert.ok(cites.includes(candidate.cite))
        if (process.env.HG_BWRAP_BIN) {
          const code = 'print("private-computation", sorted(r["inputs"]["input.txt"] for r in records.values()))\n'
          const computed = await call('recompute_records', { cites, code })
          assert.equal(computed.ok, true, String(computed.error))
          assert.match(String(computed.stdout), /034.*034.*034/)
          assert.ok(Array.isArray(computed.proofIds) && computed.proofIds.length === 1)
          proofIds = computed.proofIds
          const saved = await call('read_calculation', { index: computed.index })
          assert.equal(saved.current, true)
          assert.equal(saved.code, code)
          assert.deepEqual(saved.proofIds, proofIds)
          const status = await call('acceptance_state', {})
          assert.partialDeepStrictEqual(status.calculations, [{ proofIds }])
          const batch = await call('recompute_records', { cites: [...cites, 'E1C'], code })
          assert.equal(batch.ok, true)
          assert.equal(batch.proofIds, undefined)
          assert.equal((await call('recompute_records', { cites, code: 'pass' })).proofIds, undefined)
        }
        const result = await call('inspect_records', { cites: [candidate.cite], sections: ['answer', 'reference'] })
        assert.partialDeepStrictEqual(result, {
          records: [{ cite: candidate.cite, answer: { artifacts: args.outputs }, reference: { outputs: args.outputs } }],
        })
        await call('inspect_records', { cites: ['E2C'], sections: ['input', 'check'] })
        await call('submit_assessment', {
          requirementEvidence: [{ cite: 'E2C', source: 'attachment', fact: '034', independent: true,
            criterion: '@file:id.json', requirement: 'Keep all digits', provenance: 'Distinct reserved input.',
            basis: 'This new identifier exercises preservation of the initial zero.' }],
          findings: [{ area: 'replacement', action: 'defer', text: 'Only the candidate kept all digits in both files.', evidence: cites }],
          limitations: ['The repeat uses the same input.'], disputes: [],
        })
      } catch (error) {
        failure = error
        throw error
      }
    },
  }
  await runExperiment(run, undefined, runtime, engines, store, t.signal)
  if (failure) throw failure
  const saved = store.get(run.id)!
  assert.equal(saved.stage, 'ready', saved.error)
  const tools = saved.acceptance?.field?.report?.recordedTools
  if (observing) {
    assert.deepEqual(asked.filter(id => id.startsWith('034/')), ['034/candidate', '034/original', '034/candidate'])
    const observation = saved.comparisons![1]
    assert.equal(replayable(observation), undefined)
    assert.equal(observation.grading, undefined)
    assert.equal(observation.review, undefined)
    assert.ok(observation.observeOnly && observation.repetitions![0].observeOnly)
    assert.ok(observation.candidateVerdict?.ungraded && observation.originalVerdict?.ungraded)
    assert.equal(saved.acceptance?.proofs.some(p => p.comparison === 2), false)
    assert.equal(saved.decision, 'no_selection')
    assert.partialDeepStrictEqual(saved.acceptance?.field?.report?.choices, {
      batch: { ready: 0, reviewed: 0, open: 2 },
      reuse: [{ side: 'candidate', action: 'trial' }],
    })
    assert.partialDeepStrictEqual(saved.assessment, {
      gains: 0, paired: 0, independentPairs: 0, observations: {
        selected: { first: { passed: 1, unverified: 1 }, repeats: { passed: 0, unverified: 1 } },
        baseline: { first: { passed: 0, unverified: 1 } },
      },
    })
    assert.doesNotMatch(JSON.stringify(saved.activities), /private-|green|ID 034/)
    return
  }
  if (!process.env.HG_BWRAP_BIN) {
    assert.deepEqual(tools, { requestedAnswers: 1, computations: 0, currentResults: 0, includedAnswers: 0 })
  } else {
    assert.deepEqual(tools, { requestedAnswers: 1, computations: 3, currentResults: 2, includedAnswers: 4 })
    const details = saved.acceptance!.field!.report!.observations!
    assert.equal(details.filter(d => d.calculationIds.length > 0).length, 4)
    assert.equal(new Set(details.flatMap(d => d.calculationIds)).size, 2)
    assert.equal(details.filter(d => d.delivered.includes('answer')).length, 1)
    assert.doesNotMatch(JSON.stringify(details), /stdout|\.(txt|json|csv)/)
  }
  assert.deepEqual(asked.filter(call => !call.startsWith('012/')), [
    '034/candidate', '034/original', '034/candidate',
  ])
  const attempts = saved.executionHistory!.filter(receipt => receipt.scope === 'validation')
  assert.equal(attempts.length, 3)
  assert.equal(new Set(attempts.map(receipt => receipt.id)).size, 3)
  assert.ok(attempts.every(receipt => receipt.status === 'completed' && receipt.receipt?.complete))
  assert.partialDeepStrictEqual(saved.acceptance?.field?.report?.coverage, {
    cases: 2, inputs: 2, unseen: 0, pairs: 1, repeats: 1,
  })
  assert.equal(saved.assessment?.independentPairs, 1)
  assert.doesNotMatch(JSON.stringify(saved.activities), /private-|ID 0/)
  if (proofIds) {
    const space = saved.acceptance!
    const proofs = space.proofs.filter(p => p.kind === 'recompute_records')
    assert.equal(proofs.length, 1)
    const [proof] = proofs
    assert.doesNotMatch(JSON.stringify(proof), /private-computation|print|stdout|input\.txt/)
    assert.doesNotMatch(JSON.stringify(consoleSnapshot(saved, runtime).acceptance), /private-computation|calculations/)
    const current = () => assemble(saved, { root: store.environmentRoot, baseline: [], interaction: readInteractionEvidence })
    const evidence = calculationEvidence(space, current)
    assert.deepEqual(evidence.summary(1), { current: true, proofIds })
    const execution = saved.comparisons![1].executionIds!
    const ticket = saved.executionHistory!.find(e => e.id === execution.candidate)!
    const id = 'different-ticket'
    saved.executionHistory!.push({ ...ticket, id, reusedFrom: { runId: saved.id, id: ticket.id }, status: 'reused' })
    execution.candidate = id
    assert.deepEqual(evidence.summary(1), { current: false })
    execution.candidate = ticket.id
    saved.executionHistory!.pop()
    const item = space.field!.calculations![0]
    item.truncated = true
    assert.equal(evidence.verify(proof), undefined)
    delete item.truncated
    const savedOutput = item.stdout
    item.stdout = 'substituted'
    assert.equal(evidence.verify(proof), undefined)
    item.stdout = savedOutput
    assert.deepEqual(evidence.summary(1), { current: true, proofIds })
  }
})

test('an ungraded text probe on the starting version survives interruption without fresh grading or double dispatch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'field-observe-'))
  const store = new Records(join(dir, 'runs.sqlite'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const model = { model: 'fixture', apiKey: 'offline-fixture', baseUrl: 'https://example.invalid' }
  const runtime: Runtime = {
    actor: model, planner: model, status: {
      mode: 'offline', planner: model.model, actor: model.model, example, available: true,
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
    },
  }
  const run: Run = {
    id: 'observe-starting', title: 'Choose', goal: 'Pick any offered option.',
    createdAt: 1, updatedAt: 1, mode: 'offline', policy: 'independent', deliveryReview: true,
    stage: 'validating', phase: 'evaluation', pendingSelection: 0, selectedAttempt: 0,
    harness: 'codex', harnessVersion: 'fixture', actor: model.model, planner: model.model, activities: [],
    trial: 'Only A', comparisons: [{ kind: 'development', source: 'user',
      check: { label: 'public', purpose: 'public', prompt: 'Only A', match: 'exact', expected: 'A' } }],
  }
  const fail = (): never => assert.fail('unexpected model or author invocation')
  const controller = new AbortController()
  const attempts: string[] = []
  const args = { purpose: 'Unordered choices', prompt: 'Pick either B or C.', observeOnly: true }
  let visits = 0
  let failure: unknown
  const engines: Engines = {
    designTool: fail, designChecks: fail, createTask: fail, session: fail, reviewTask: fail,
    async grade({ outputs }) {
      assert.deepEqual(outputs, ['A'])
      return [{ status: 'pass', reason: 'public only' }]
    },
    actors: { codex: {
      verify: async () => {},
      async answer({ prompt, skills }) {
        assert.equal(skills?.length ?? 0, 0)
        attempts.push(prompt)
        return { output: prompt === 'Only A' ? 'A' : attempts.length === 2 ? 'B' : 'C', skillRead: null }
      },
    } },
    async acceptanceSession(session) {
      const call = async (name: string, data: Record<string, unknown>) => {
        session.onModelActivity?.('started')
        session.onModelActivity?.('completed')
        return await session.tools.find(t => t.name === name)!.execute(data) as Record<string, any>
      }
      try {
        if (session.tools.some(t => t.name === 'review_scope')) {
          await call('submit_assessment', { focus: 'Choice', disconfirm: 'Invalid', paired: false, rationale: 'Starting version' })
          return
        }
        const probe = await call('run_probe', args)
        assert.partialDeepStrictEqual(probe, { selected: 'original', original: 'observed', candidate: 'unmeasured' })
        if (!visits++) {
          const raw = await call('inspect_records', { cites: ['E2O'] })
          assert.equal(raw.records[0].answer.output, 'B')
          assert.equal(raw.records[0].check?.ungraded, true)
          controller.abort(new DOMException('pause', 'PauseError'))
          return
        }
        assert.ok((await call('compare_probe', { comparison: 2 })).error)
        const repeat = await call('repeat_probe', { comparison: 2, total: 1, reason: 'Other valid choices' })
        assert.deepEqual(repeat.repeats, ['observed'])
        const cites = ['E2O', 'E2OR1']
        const { records } = await call('inspect_records', { cites })
        assert.deepEqual(records.map((r: any) => r.answer.output), ['B', 'C'])
        assert.ok(records.every((r: any) => r.check?.ungraded && r.reference?.observeOnly))
        await call('inspect_records', { cites: ['E1O'] })
        assert.deepEqual(await call('submit_assessment', {
          findings: [{ area: 'reuse', action: 'trial', text: 'Both proposed options were allowed.', evidence: cites }],
          limitations: ['Only this synthetic choice.'], disputes: [],
        }), { saved: true })
      } catch (error) {
        failure = error
        throw error
      }
    },
  }
  await runExperiment(run, undefined, runtime, engines, store, controller.signal)
  if (failure) throw failure
  const paused = store.get(run.id)!
  assert.equal(paused.stage, 'paused', paused.error)
  const id = paused.comparisons![1].executionIds!.original
  await runExperiment(paused, undefined, runtime, engines, store, t.signal)
  if (failure) throw failure
  const saved = store.get(run.id)!
  assert.equal(saved.stage, 'unchanged', saved.error)
  assert.deepEqual(attempts, ['Only A', args.prompt, args.prompt])
  const observed = saved.comparisons![1]
  assert.equal(observed.executionIds!.original, id)
  assert.notEqual(observed.repetitions![0].executionIds!.original, id)
  assert.equal(observed.grading, undefined)
  assert.equal(observed.originalVerdict!.ungraded, true)
  assert.equal(saved.acceptance!.field!.report!.choices!.reuse.find(item => item.side === 'original')?.action, 'trial')
  assert.equal(saved.decision, 'no_selection')
})
