import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Run } from '../contract.ts'
import { modelJSON } from '../src/planner-data.ts'
import { authorEvidence } from '../src/planner-evidence.ts'
import { resumeProjection } from '../src/planner-checkpoint.ts'
import { diagnosticObservations } from '../src/diagnostic-observations.ts'
import { projectRunOpinions } from '../src/opinions.ts'
import { api } from '../src/api.ts'
import { Workflow } from '../src/workflow.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { selectionReview } from '../src/selection-review.ts'
import { publicReviewData } from '../src/public-evidence.ts'
import { runExperiment } from '../src/experiment.ts'
import { Records } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { makeRuntime, makeEngines, tempDir } from './workflow-fixture.ts'

test('the author can repeat a measured side and grade a saved observation before selecting a version', async t => {
  const records = new Records(join(tempDir(t, 'hg-author-measure-'), 'runs.sqlite'))
  const runtime = makeRuntime()
  const flow = new Workflow(runtime, records, makeEngines(), { deferDispatch: true })
  const app = api(flow)
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })
  const run: Run = {
    id: 'author-measure', title: 'Confirm a finding', goal: 'Check measurements', mode: 'offline',
    createdAt: 1, updatedAt: 1, activities: [], stage: 'planning', phase: 'agent', policy: 'specified',
    actor: runtime.actor.model, planner: runtime.planner.model, harness: 'codex', harnessVersion: '1.0.0',
    trial: 'user input', trialSide: 'both', trialMode: 'grade', expected: 'user input OK', exact: true,
  }
  records.put(run)
  let failure: unknown
  const engines = makeEngines({
    session: async session => {
      try {
        const call = async (name: string, args: Record<string, unknown> = {}) => {
          const value = JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
          assert.ok(!value?.error, name + ' ' + JSON.stringify(value))
          return value
        }
        const prepared = await call('prepare_trial')
        const [baseline] = prepared.outcomes
        const proposal = await call('propose_candidate', {
          reason: 'Add a formatting instruction',
          author: [{ name: 'formatter', description: 'Format records', summary: 'Format', body: 'Apply the requested format.' }],
        })
        const primary = proposal.outcomes.find((o: { candidate: number }) => o.candidate === proposal.candidate)
        const repeat = (execution: string, total = 1) =>
          call('repeat_probe', { execution, total, reason: 'Measure stability' })
        const b = await repeat(primary.execution)
        const a = await repeat(baseline.execution)
        assert.equal(a.outcomes[0].candidate, 0)
        assert.equal(b.outcomes[0].candidate, 1)
        assert.notEqual(b.outcomes[0].execution, primary.execution)
        assert.deepEqual((await repeat(primary.execution)).outcomes, b.outcomes)
        const other = await call('propose_candidate', {
          reason: 'Try a second version',
          author: [{ name: 'normalizer', description: 'Normalize', summary: 'Normalize', body: 'Normalize whitespace.' }],
        })
        assert.equal(other.candidate, 2)
        const extra = await repeat(primary.execution, 2)
        assert.equal(extra.outcomes[1].candidate, 1)
        assert.equal(run.selectedAttempt, undefined)
        const before = structuredClone(run.attempts![0].comparisons![0])
        const countBefore = run.executionHistory!.length
        const review = await call('attach_criterion', {
          execution: b.outcomes[0].execution, expected: 'alternate reading', exact: true, reason: 'Challenge a scored repeat',
        })
        assert.equal(review.repeat, 1)
        assert.equal(review.candidate, 1)
        assert.equal(review.sourceRunId, run.id)
        assert.equal(review.priorVersion, before.grading!.version)
        assert.equal(review.verdict.status, 'fail')
        assert.deepEqual(run.attempts![0].comparisons![0], before)
        assert.equal(run.executionHistory!.length, countBefore)
        const prior = await call('inspect_trial_execution', { execution: review.execution, view: 'check' })
        assert.deepEqual(prior.assessments, [review])
        assert.equal(extra.outcomes.length, 2)
        assert.equal(extra.outcomes[0].execution, b.outcomes[0].execution)
        const request = { prompt: 'other input', observeOnly: true, candidate: 1 }
        const { execution } = await call('add_probe', request)
        const observed = await repeat(execution)
        assert.notEqual(observed.repeats[0], execution)
        assert.deepEqual(await repeat(execution), observed)
        assert.equal((await call('add_probe', request)).execution, execution)
        const count = run.executionHistory!.length
        const attach = (expected: string) =>
          call('attach_criterion', { execution, expected, exact: true, reason: 'Check a different interpretation' })
        const first = await attach('other input OK')
        assert.equal(first.verdict.status, 'pass')
        assert.equal(first.postHocEvaluation.priorBlind, false)
        assert.deepEqual(await attach('other input OK'), first)
        assert.equal((await attach('different')).verdict.status, 'fail')
        assert.equal(run.executionHistory!.length, count)
        assert.equal((await call('inspect_trial_execution', { execution, view: 'answer' })).output, 'other input OK')
        const details = await call('inspect_trial_execution', { execution, view: 'check' })
        assert.equal(details.assessments.length, 2)
        const authorized = authorEvidence(run, records, session).check()
        const readable = (tool: string, body: unknown) => authorized({ sequence: 1, tool, body: modelJSON(body) })
        for (const result of [a, b, extra, observed]) assert.equal(readable('repeat_probe', result), true)
        assert.equal(readable('attach_criterion', first), true)
        assert.equal(readable('attach_criterion', { ...first, verdict: { status: 'fail' } }), false)
        assert.equal(readable('repeat_probe', { ...observed, repeats: [execution] }), false)
        assert.equal(readable('inspect_trial_execution', details), true)
        const finish = { candidate: 1, reason: 'Keep the measured version', recommendation: 'adopt' }
        const alternative = other.outcomes.find((o: { candidate: number }) => o.candidate === 2).execution
        const wrong = await dispatchTool(session, { kind: 'tool', name: 'finish', args: {
          ...finish, evidenceRefs: [{ executionId: 'no-such-execution' }],
        } })
        assert.match(wrong.output, /引用字段/)
        assert.equal(session.isDone(), false)
        await call('finish', { ...finish, evidenceRefs: [
          { executionId: primary.execution }, { executionId: a.outcomes[0].execution },
          { executionId: execution }, { executionId: alternative },
        ] })
      } catch (error) { failure = error; throw error }
    },
  })
  await runExperiment(run, undefined, runtime, engines, records, t.signal)
  if (failure) throw failure
  const saved = records.get(run.id)!
  assert.equal(saved.stage, 'ready', saved.error ?? saved.activities?.at(-1)?.text)
  assert.equal(saved.comparisons?.length, 1)
  assert.deepEqual(saved.selectionRationale?.evidenceRefs?.map(ref => [ref.comparison, ref.side, ref.repeat]),
    [[1, 'candidate', undefined], [1, 'original', 1], [undefined, 'candidate', undefined], [undefined, 'candidate', undefined]])
  assert.equal(saved.selectionRationale?.evidenceRefs?.at(-1)?.candidate, 2)
  assert.equal(saved.comparisons?.[0].repetitions?.length, 2)
  assert.ok(saved.comparisons?.[0].repetitions?.[0].executionIds?.original)
  assert.equal(saved.publicObservations?.length, 2)
  assert.equal(saved.observationAssessments?.length, 3)
  const diagnostics = diagnosticObservations(saved, records)
  const view = consoleSnapshot(saved, runtime, records)
  assert.deepEqual(view.diagnosticObservations, diagnostics)
  assert.deepEqual(view.observationAssessments?.map(a => a.verdict.status), ['fail', 'pass', 'fail'])
  assert.equal(view.evidenceReport?.items?.[0].scope, 'specified')
  const route = '/api/customization/runs/' + run.id
  const detail = (await app.inject(route)).json()
  const download = await app.inject(route + '/download?format=report')
  assert.equal(download.statusCode, 200)
  const exported = download.json()
  assert.deepEqual(detail.diagnosticObservations, diagnostics)
  const signed = (detail as Run).opinions!.find(op => op.author === 'planner')!
  const observation = diagnostics[0].executionId
  assert.equal(signed.evidenceRefs?.find(ref => ref.executionId === observation)?.candidate, 1)
  assert.ok(!signed.notices?.some(note => /无法核对|无法对应|待核实/.test(note)))
  assert.ok(!signed.measurements?.some(item => item.executionId === observation))
  assert.equal(signed.measurements?.at(-1)?.candidate, 2)
  assert.ok(signed.counterexamples?.some(ref => ref.postHoc && ref.sameCase && ref.repeat === 1 && ref.status === 'fail'))
  assert.ok(signed.counterexamples?.every(ref => ref.side === 'candidate'))
  const retained = projectRunOpinions({ ...saved, selectionRationale: { ...saved.selectionRationale!, decision: 'keep' } }, records)
  assert.ok(retained.opinions[0].counterexamples?.every(ref => ref.side === 'original'))
  const comment = await app.inject({ method: 'POST', url: route + '/opinions', payload: {
    basis: 'Check the second candidate.', target: { kind: 'candidate', candidate: 2 }, evidenceRefs: signed.evidenceRefs,
  } })
  assert.equal(comment.statusCode, 200)
  const other = comment.json().run.opinions.at(-1)
  assert.deepEqual(other.measurements, signed.measurements)
  assert.equal(other.counterexamples, undefined)
  assert.deepEqual(exported.opinions, detail.opinions)
  assert.deepEqual(exported.diagnosticObservations, diagnostics)
  assert.equal(exported.observationAssessments, undefined)
  assert.deepEqual(exported.postHocAssessments, detail.postHocAssessments)
  assert.deepEqual(exported.postHocAssessments.map((a: { status: string }) => a.status), ['fail', 'pass', 'fail'])
  assert.equal(exported.postHocAssessments[0].repeat, 1)
  assert.equal(exported.postHocAssessments[0].author, 'planner')
  assert.equal(exported.evidenceReport.items.length, 1)
  assert.deepEqual(exported.commissionProgress, detail.commissionProgress)
  assert.equal(exported.goal, detail.goal)
  assert.deepEqual(exported.evidenceReport.items[0].readings, detail.evidenceReport.items[0].readings)
  assert.deepEqual(exported.assessment.observations, detail.assessment.observations)
  const masked = consoleSnapshot({ ...saved, stage: 'paused', diagnosticObservations: diagnostics }, runtime, records)
  assert.equal(masked.diagnosticObservations, undefined)
  assert.equal(masked.observationAssessments, undefined)
  assert.equal(masked.postHocAssessments, undefined)
  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[0].candidate, 1)
  assert.deepEqual(diagnostics[0].postHoc?.map(r => r.status), ['pass', 'fail'])
  assert.equal(diagnostics[1].firstAttempt, diagnostics[0].executionId)
  assert.equal(diagnostics[1].firstScored, undefined)
  assert.deepEqual(diagnosticObservations(saved, records, { candidate: 2 }), [])
  const selected = selectionReview(saved, { allowed: true, selected: saved, bare: false }, null, records)
  assert.ok(selected.limitations.some(note => note.includes(diagnostics[0].executionId) && note.includes('事后补判未通过')))
  assert.equal(saved.publicObservations?.[0].candidateVerdict, undefined)
  assert.equal(saved.executionHistory?.filter(item => item.scope === 'development').length, 8)
  const sibling = saved.attempts![1].comparisons![0].repetitions!
  assert.ok(sibling[0].executionIds?.original)
  assert.ok(sibling.every(r => !r.candidate))
})

test('retaining the original can cite the failed candidate without changing the object being selected', async t => {
  const records = new Records(join(tempDir(t, 'hg-keep-original-'), 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()
  const run: Run = {
    id: 'retained', title: 'Review two outputs', goal: 'Check the result', mode: 'offline',
    createdAt: 1, updatedAt: 1, activities: [], stage: 'planning', phase: 'agent', policy: 'specified',
    actor: runtime.actor.model, planner: runtime.planner.model, harness: 'codex', harnessVersion: '1.0.0',
    trial: 'order', trialSide: 'both', trialMode: 'grade', expected: 'OLD', exact: true,
  }
  records.put(run)
  let executionId: string | undefined
  const engines = makeEngines({
    session: async session => {
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
      await call('prepare_trial')
      const proposal = await call('propose_candidate', {
        reason: 'Try a formatter',
        author: [{ name: 'formatter', description: 'Format records', summary: 'Format', body: 'Format the field.' }],
      })
      executionId = proposal.outcomes.find((o: { candidate: number }) => o.candidate === 1).execution
      await call('finish', { candidate: 0, reason: 'The candidate failed.', recommendation: 'keep',
        evidenceRefs: [{ executionId }] })
    },
  })
  await runExperiment(run, undefined, runtime, engines, records, t.signal)
  const saved = records.get(run.id)!
  assert.equal(saved.stage, 'unchanged', saved.error ?? saved.activities?.at(-1)?.text)
  assert.equal(saved.comparisons?.[0]?.originalVerdict?.status, 'pass')
  const view = consoleSnapshot(saved, runtime, records)
  assert.equal(view.commissionProgress?.requirements[0].failed, 1)
  assert.equal(view.commissionProgress?.requirements[0].missing, 0)
  assert.equal(saved.assessment?.fulfillment, 'met')
  assert.equal(saved.assessment?.gapDetails?.selected.length, 0)
  const opinion = view.opinions![0]
  assert.equal(opinion.target?.kind, 'baseline')
  assert.equal(opinion.decision, 'keep')
  assert.equal(opinion.evidenceRefs?.[0].candidate, 1)
  assert.equal(opinion.evidenceRefs?.[0].comparison, undefined)
  assert.ok(opinion.measurements?.some(item => item.executionId === executionId && item.status === 'fail'))
  assert.equal(opinion.counterexamples, undefined)
})

test('a public trial can be checked after the fact without changing the commission or its original grade', async t => {
  const records = new Records(join(tempDir(t, 'hg-saved-answer-'), 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()
  const run: Run = {
    id: 'saved-answer', title: 'Observe a request', goal: 'See the answer', mode: 'offline',
    createdAt: 1, updatedAt: 1, activities: [], stage: 'planning', phase: 'agent', policy: 'trial',
    actor: runtime.actor.model, planner: runtime.planner.model, harness: 'codex', harnessVersion: '1.0.0',
    trial: 'public input', trialSide: 'original', trialMode: 'observe',
  }
  records.put(run)
  let failure: unknown
  const engines = makeEngines({
    session: async session => {
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
      try {
        const { outcomes: [{ execution, grade }] } = await call('prepare_trial')
        assert.equal(grade, 'ungraded')
        const request = { execution, expected: 'OLD', exact: true, reason: 'Recheck the visible answer' }
        const assessment = await call('attach_criterion', request)
        assert.equal(assessment.verdict?.status, 'pass', JSON.stringify(assessment))
        assert.equal((await call('prepare_trial')).outcomes[0].grade, 'ungraded')
        const row = run.comparisons![0]
        const saved = row.original!
        row.original = { ...saved, output: 'changed' }
        assert.ok((await call('attach_criterion', { ...request, expected: 'changed' })).error)
        row.original = saved
        await call('finish', { candidate: 0, reason: 'Record only the result' })
      } catch (error) { failure = error; throw error }
    },
  })
  await runExperiment(run, undefined, runtime, engines, records, t.signal)
  if (failure) throw failure
  assert.equal(run.stage, 'unchanged', run.error ?? run.activities?.at(-1)?.text)
  assert.equal(run.observationAssessments?.length, 1)
  assert.equal(diagnosticObservations(run, records)[0].postHoc?.[0].status, 'pass')
  const view = consoleSnapshot(run, runtime, records)
  assert.equal(view.diagnosticObservations?.[0].postHoc?.[0].status, 'pass')
  assert.equal(view.diagnosticObservations?.[0].executionId, view.comparisons?.[0].executionIds?.original)
  assert.equal(view.assessment?.fulfillment, 'notAssessed')
  assert.equal(view.evidenceReport?.items?.length, 1)
  assert.equal(view.evidenceReport?.items?.[0].readings[0].status, 'observed')
  assert.equal(view.assessment?.observations?.selected.first.unverified, 0)
  assert.equal(run.executionHistory?.filter(item => item.scope === 'development').length, 1)
})

test('a failed retrospective reading is visible alongside a later scored pass without scoring the observation', async t => {
  const records = new Records(join(tempDir(t, 'hg-order-'), 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()
  const run: Run = {
    id: 'diagnostic-review', title: 'Check an interpretation', goal: 'Describe the version', mode: 'offline',
    createdAt: 1, updatedAt: 1, activities: [], stage: 'planning', phase: 'agent', policy: 'independent',
    actor: runtime.actor.model, planner: runtime.planner.model, harness: 'codex', harnessVersion: '1.0.0',
    deliveryReview: true,
  }
  records.put(run)
  let failure: unknown
  let first: string
  let scored: string
  let inspected = false
  const engines = makeEngines({
    session: async session => {
      try {
        const call = async (name: string, args: Record<string, unknown>) => {
          const result = JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
          assert.ok(!result?.error, name + ' ' + JSON.stringify(result))
          return result
        }
        const prompt = 'Which version?'
        first = (await call('add_probe', { prompt, observeOnly: true })).execution
        const later = await call('attach_criterion', { execution: first, expected: 'NEW', exact: true, reason: 'Verify revision' })
        assert.equal(later.verdict.status, 'fail')
        const trial = await call('add_probe', { prompt, expected: 'OLD', exact: true })
        scored = trial.outcomes[0].execution
        assert.notEqual(scored, first)
        const list = await call('list_candidates', {})
        assert.partialDeepStrictEqual(list.diagnosticObservations[0], {
          firstAttempt: first, firstScored: scored, executionId: first, postHoc: [{ status: 'fail' }],
        })
        const resumed = resumeProjection(run, 'author', session, records).context as typeof list
        assert.deepEqual(resumed.resume.diagnosticObservations, list.diagnosticObservations)
        assert.equal(JSON.parse(publicReviewData(run, 0, first, [], undefined, records)).assessments[0].verdict.status, 'fail')
        await call('finish', { candidate: 0, reason: 'Report both readings.',
          evidenceRefs: [{ executionId: first }, { executionId: scored }] })
      } catch (error) { failure = error; throw error }
    },
    acceptanceSession: async session => {
      try {
        const ctx = session.context as Record<string, any>
        assert.ok(!('policy' in ctx))
        assert.equal(ctx.diagnosticObservations[0].firstAttempt, first)
        assert.equal(ctx.diagnosticObservations[0].firstScored, scored)
        const [counter] = ctx.knownCounterexamples
        assert.partialDeepStrictEqual(counter, {
          source: 'postHoc', diagnosticOnly: true, execution: first, side: 'original', status: 'fail',
        })
        const call = async (name: string, args: Record<string, unknown>) =>
          JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)
        const original = await call('acceptance_state', { publicObservation: counter.observation })
        assert.equal(original.answer.output, 'OLD')
        assert.equal(original.assessments[0].verdict.status, 'fail')
        assert.equal(original.graded, false)
        await call('submit_assessment', { findings: [], limitations: ['Different readings of the same input.'] })
        inspected = true
      } catch (error) { failure = error; throw error }
    },
  })
  await runExperiment(run, undefined, runtime, engines, records, t.signal)
  if (failure) throw failure
  assert.equal(inspected, true, run.error)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(run.comparisons?.length, 1)
  assert.equal(run.comparisons?.[0].originalVerdict?.status, 'pass')
  assert.equal(run.publicObservations?.[0].originalVerdict, undefined)
  assert.equal(run.acceptance?.field?.report?.coverage.cases, 1)
  const planner = (source: Run) => projectRunOpinions(source, records).opinions.find(op => op.author === 'planner')!
  const cited = planner(run)
  assert.deepEqual(cited.evidenceRefs?.map(ref => ref.side), ['original', 'original'])
  assert.deepEqual(cited.measurements?.map(m => m.executionId), [scored!])
  assert.ok(cited.counterexamples?.some(m => m.executionId === first && m.postHoc))
  const changed = structuredClone(run)
  changed.publicObservations![0].original!.output = 'tampered'
  assert.deepEqual(diagnosticObservations(changed, records), [])
  assert.match(planner(changed).notices?.join(' ') ?? '', /待核实/)
  const revoked = structuredClone(run)
  revoked.materialGroups = [{ id: 'development-inputs', label: 'primary', purpose: 'development',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false,
    caseCount: 0, revokedAt: 2 }]
  records.put(revoked)
  assert.deepEqual(diagnosticObservations(run, records), [])
  assert.match(planner(run).notices?.join(' ') ?? '', /不可访问|待核实/)
})
