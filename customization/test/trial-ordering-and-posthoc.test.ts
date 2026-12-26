import { demoSkill, makeRuntime, makeEngines, tempDir } from './workflow-fixture.ts'
import { createOfflinePiSdkStub, startFakeOpenAIServer } from './trial-session-fixture.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Answer, Comparison, Run, Skill } from '../contract.ts'
import { requirementsForTests } from '../src/case-obligations.ts'
import { planGaps } from '../src/case-plan.ts'
import { componentDigest } from '../src/components.ts'
import { coordinate } from '../src/coordinator.ts'
import { resultSummary } from '../src/decision.ts'
import { bindDeliveryProbeTool } from '../src/delivery-bindings.ts'
import { deploymentComparison } from '../src/deployment-comparison.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { regradeScopedCriterion } from '../src/evaluation/regrade.ts'
import { digest, execution } from '../src/execution.ts'
import { runExperiment } from '../src/experiment.ts'
import { bindReport } from '../src/field/advice.ts'
import { assemble } from '../src/field/observations.ts'
import { probes } from '../src/field/probes.ts'
import { comparisonCaseId } from '../src/opinions.ts'
import { runSession } from '../src/planner.ts'
import { Records } from '../src/records.ts'
import { repeatTargets } from '../src/repeat-plan.ts'
import { attachCriterionToObservation } from '../src/sample-operations.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { createDirectComparison } from '../src/trials.ts'
import { Workflow } from '../src/workflow.ts'
import { publicRef } from './public-trial-fixture.ts'

test('an early author probe preserves the primary file task and development examples', async (t) => {
  const dir = tempDir(t, 'hg-order-probe-')
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()

  const userFileTask = {
    inputs: { 'in.txt': 'raw-order' },
    outputs: { 'out.txt': 'ROUTED-ORDER' },
    reply: 'optional' as const,
  }
  const run: Run = {
    id: 'order-probe-run',
    projectId: 'order-probe-proj',
    title: 'Add Probe Before Prepare',
    goal: 'Route orders from files cleanly',
    mode: 'offline',
    stage: 'planning',
    policy: 'specified',
    trial: 'Route in.txt into out.txt',
    expected: '',
    exact: true,
    fileTask: userFileTask,
    developmentCases: [
      {
        id: 'dev-extra-1',
        groupId: 'development-inputs',
        case: { prompt: 'extra-user-prompt', expected: 'extra-user-prompt OK', exact: true },
      },
    ],
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 1,
    activities: [],
  }
  records.put(run)

  let trialCalls = 0
  let extrasCalls = 0
  const outcome = await coordinate({
    run,
    records,
    log() {},
    request: { model: runtime.planner, signal: t.signal },
    engines: {
      ...makeEngines(),
      session: async (session) => {
        const call = async (name: string, args: Record<string, unknown> = {}) =>
          JSON.parse((await dispatchTool(session, { kind: 'tool', name, args })).output)

        // 1) Planner calls add_probe BEFORE prepare_trial -> occupies publicCases[0]!
        const earlyProbe = await call('add_probe', {
          prompt: 'agent-early-probe',
          expected: 'agent-early-probe OK',
          exact: true,
          side: 'original',
        })
        assert.equal(earlyProbe.error, undefined, JSON.stringify(earlyProbe))
        assert.equal(earlyProbe.example, 1)

        // 2) Attempting to overwrite unloaded user primary trial or developmentExtras via add_probe is rejected!
        const hijackPrimary = await call('add_probe', {
          prompt: run.trial,
          inputs: userFileTask.inputs,
          outputs: { 'out.txt': 'HIJACKED' },
          reply: 'optional',
        })
        assert.match(String(hijackPrimary.error), /主试用案例/)

        const hijackExtra = await call('add_probe', {
          prompt: 'extra-user-prompt',
          expected: 'HIJACKED-EXTRA',
          exact: true,
        })
        assert.match(String(hijackExtra.error), /研发补充案例/)

        // 3) Attempting unexpected prepare_trial overrides is rejected!
        const badPrepare = await call('prepare_trial', {
          prompt: 'override-prompt',
          expected: 'override-expected',
        })
        assert.match(String(badPrepare.error), /不接受改写题面或判据/)

        // 4) Attempting finish while user primary & developmentExtras are unloaded is refused!
        const earlyFinish = await call('finish', {
          candidate: 0,
          reason: 'Trying to skip user trials',
          recommendation: 'keep',
        })
        assert.match(String(earlyFinish.error), /主试用案例尚未加载/)

        // 5) Calling prepare_trial AFTER add_probe STILL loads primary trial + ALL developmentExtras!
        const prepared = await call('prepare_trial', {})
        assert.equal(prepared.error, undefined, JSON.stringify(prepared))
        assert.equal(prepared.example, 2, 'primary trial loaded after earlier probe at example 2')

        // 6) Propose candidate & finish cleanly.
        const proposed = await call('propose_candidate', {
          reason: 'Add order routing skill',
          author: [{ name: 'order-router', description: 'Route orders', summary: 'Route', body: 'Route orders.' }],
        })
        assert.equal(proposed.candidate, 1, JSON.stringify(proposed))
        const finished = await call('finish', {
          candidate: 1,
          reason: 'Verified primary fileTask and extra user case',
          recommendation: 'adopt',
        })
        assert.equal(finished?.error, undefined, JSON.stringify(finished))
      },
    },
    tasks: {
      history: [],
      trial: async () => {
        trialCalls++
        return {
          caseId: 'user-primary-case',
          kind: 'development',
          source: 'user',
          materialGroupId: 'development-inputs',
          check: {
            label: 'user-primary',
            purpose: 'primary file task',
            prompt: run.trial!,
            expected: '',
            match: 'exact',
            fileTask: structuredClone(userFileTask),
          },
        }
      },
      developmentExtras: async () => {
        extrasCalls++
        return [
          {
            caseId: 'dev-extra-1',
            kind: 'development',
            source: 'user',
            materialGroupId: 'development-inputs',
            check: {
              label: 'extra-1',
              purpose: 'user extra',
              prompt: 'extra-user-prompt',
              expected: 'extra-user-prompt OK',
              match: 'exact',
            },
          },
        ]
      },
      directProbe: async (spec) => createDirectComparison(run, spec),
      probe: async () => assert.fail('unexpected delegated probe'),
    },
    original: async (row) => {
      if (row.check.fileTask) {
        row.original = { output: '', artifacts: { 'out.txt': 'RAW' }, durationMs: 1, skillRead: false }
        row.originalVerdict = { status: 'fail', reason: 'wrong file' }
      } else {
        row.original = { output: 'OLD', durationMs: 1, skillRead: false }
        row.originalVerdict = { status: 'fail', reason: 'old' }
      }
    },
    candidate: async (row) => {
      if (row.check.fileTask) {
        row.candidate = { output: '', artifacts: { 'out.txt': 'ROUTED-ORDER' }, durationMs: 1, skillRead: true }
        row.candidateVerdict = { status: 'pass', reason: 'matched file' }
      } else {
        row.candidate = { output: row.check.prompt + ' OK', durationMs: 1, skillRead: true }
        row.candidateVerdict = { status: 'pass', reason: 'exact' }
      }
    },
  })

  assert.equal(trialCalls, 1)
  assert.ok(extrasCalls >= 1)
  assert.equal(run.primaryCaseId, 'user-primary-case', 'primaryCaseId must point to user primary trial, NOT publicCases[0]')
  assert.equal(run.comparisons?.length, 3)
  assert.equal(run.comparisons?.[0]?.check.prompt, 'agent-early-probe')
  assert.equal(run.comparisons?.[1]?.caseId, 'user-primary-case')
  assert.deepEqual(run.comparisons?.[1]?.check.fileTask?.outputs, userFileTask.outputs)
  assert.equal(run.comparisons?.[1]?.candidateVerdict?.status, 'pass')
  assert.equal(run.comparisons?.[2]?.caseId, 'dev-extra-1')
  assert.equal(run.comparisons?.[2]?.candidateVerdict?.status, 'pass')
  assert.deepEqual(run.candidate?.artifacts, { 'out.txt': 'ROUTED-ORDER' })
  assert.equal(run.selectedAttempt, 1)
  assert.equal(outcome.length, 3)
})

test('an early peer trial preserves the primary task and development examples', async (t) => {
  const dir = tempDir(t, 'hg-order-review-')
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => records.close())
  await createOfflinePiSdkStub(t, dir)

  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn }) => {
    if (!isPeer) {
      if (turn === 1) {
        return {
          tool: {
            name: 'request_review',
            args: { candidate: 0, question: 'Run an early baseline review trial before prepare_trial.' },
          },
        }
      }
      if (turn === 2) return { tool: { name: 'prepare_trial', args: {} } }
      if (turn === 3) {
        return {
          tool: {
            name: 'propose_candidate',
            args: {
              reason: 'Create skill after peer review + user trials',
              author: [{ name: 'order-router', description: 'route', summary: 'route', body: 'Route orders.' }],
            },
          },
        }
      }
      return {
        tool: {
          name: 'finish',
          args: {
            candidate: 1,
            reason: 'Passed user primary and extras',
            recommendation: 'adopt',
            allowUnmeasuredProbes: true,
          },
        },
      }
    }
    if (turn === 1) {
      return {
        tool: {
          name: 'run_review_trial',
          args: {
            candidate: 0,
            side: 'original',
            prompt: 'peer-before-prepare-prompt',
            expected: 'peer-before-prepare-prompt ORIG',
            exact: true,
          },
        },
      }
    }
    return { text: 'Completed early baseline review trial.' }
  })

  const model = {
    model: 'offline-model',
    baseUrl,
    apiKey: 'fixture-secret-key-9999',
    wireApi: 'openai-completions' as const,
    thinkingLevel: 'default' as const,
  }
  const runtime = makeRuntime({
    planner: model,
    actor: { ...model, wireApi: 'openai-responses' },
    status: {
      ...makeRuntime().status,
      harnesses: [{ id: 'codex', versions: ['1.0.0'], wireApis: ['openai-responses'] }],
    },
  })

  const run: Run = {
    id: 'order-review-run',
    projectId: 'order-review-proj',
    title: 'Review Before Prepare',
    goal: 'Handle user primary and extra trials after early peer review',
    mode: 'offline',
    stage: 'planning',
    policy: 'specified',
    trial: 'user-primary-prompt',
    expected: 'user-primary-prompt C1',
    exact: true,
    developmentCases: [
      {
        id: 'user-dev-extra-1',
        groupId: 'development-inputs',
        case: { prompt: 'user-extra-prompt', expected: 'user-extra-prompt C1', exact: true },
      },
    ],
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: model.model,
    planner: model.model,
    actorWireApi: 'openai-responses',
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    collaboration: { exchanges: [] },
  }
  records.put(run)

  const engines = makeEngines({
    session: runSession,
    actors: {
      codex: {
        answer: async ({ prompt, skills }) => ({
          output: prompt + (skills?.length ? ' C1' : ' ORIG'),
          skillRead: Boolean(skills?.length),
        }),
        verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
      },
    },
  })

  await runExperiment(run, undefined, runtime, engines, records, t.signal)
  const saved = records.get(run.id)!
  assert.equal(saved.stage, 'ready', saved.error)
  assert.ok(saved.comparisons && saved.comparisons.length >= 3)
  assert.equal(saved.comparisons[0]?.check.prompt, 'peer-before-prepare-prompt', 'peer trial sits at publicCases[0]')
  assert.equal(saved.comparisons[0]?.source, 'reviewer')

  const primaryRow = saved.comparisons.find((c) => c.check.prompt === 'user-primary-prompt')
  const extraRow = saved.comparisons.find((c) => c.check.prompt === 'user-extra-prompt')
  assert.ok(primaryRow, 'prepare_trial after request_review must still load user primary trial')
  assert.ok(extraRow, 'prepare_trial after request_review must still load developmentExtras')
  assert.equal(saved.primaryCaseId, comparisonCaseId(primaryRow))
  assert.notEqual(saved.primaryCaseId, comparisonCaseId(saved.comparisons[0]))
  assert.equal(primaryRow.originalVerdict?.status, 'fail')
  assert.equal(primaryRow.candidateVerdict?.status, 'pass')
  assert.equal(extraRow.originalVerdict?.status, 'fail')
  assert.equal(extraRow.candidateVerdict?.status, 'pass')
})

test('attaching criteria upgrades all repetitions atomically and checks their receipts', async (t) => {
  const root = tempDir(t, 'hg-posthoc-')
  const records = new Records(join(root, 'runs.sqlite'))
  t.after(() => records.close())
  const runtime = makeRuntime()

  const run: Run = {
    id: 'posthoc-rep-run',
    projectId: 'posthoc-rep-proj',
    title: 'Posthoc Repeats',
    goal: 'Observe then attach criterion across primary and repeats',
    mode: 'offline',
    stage: 'validating',
    policy: 'independent',
    deliveryReview: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    skills: [demoSkill],
    skill: demoSkill,
    selectedAttempt: 1,
    comparisons: [],
    executionHistory: [],
    acceptance: {
      id: 'acc-ph',
      candidate: 1,
      startedAt: 1,
      updatedAt: 2,
      status: 'running',
      conditions: [],
      proofs: [],
      cases: [],
      notes: [],
      field: {},
    },
  }

  async function sealObserveSide(entry: Comparison, side: 'original' | 'candidate', output: string) {
    if (entry[side]) return
    const installed = side === 'candidate' ? [demoSkill] : []
    const ticket = execution(run, runtime, entry, side, installed)
    const saved = await runWorkspace(
      {
        root,
        projectId: run.projectId!,
        version: ticket.version,
        operationId: ticket.id,
        attemptId: ticket.id,
        prompt: entry.check.prompt,
      },
      () => ({ output, skillRead: side === 'candidate' }),
    )
    const answer: Answer = { ...saved.answer, durationMs: 3 }
    entry[side] = answer
    entry.executionIds = { ...entry.executionIds, [side]: ticket.id }
    run.executionHistory!.push({
      ...ticket,
      status: 'completed',
      receipt: saved.receipt,
      answerDigest: digest(answer),
    })
  }

  const probeTools = probes(
    run,
    {
      environmentRoot: root,
      baseline: [],
      grading: {
        model: runtime.planner,
        signal: t.signal,
        receipts: run.executionHistory,
      },
      execute: async (row) => {
        await sealObserveSide(row, 'candidate', 'FINAL-OK')
        if (!row.candidateOnly) await sealObserveSide(row, 'original', 'ORIG-NO')
        const { total, pairs } = repeatTargets(row)
        row.repetitions ??= []
        for (let i = 0; i < total; i++) {
          let rep = row.repetitions[i]
          if (!rep) {
            rep = {
              caseId: row.caseId,
              kind: row.kind,
              source: row.source,
              observeOnly: row.observeOnly,
              check: structuredClone(row.check),
            }
            row.repetitions.push(rep)
          }
          await sealObserveSide(rep, 'candidate', i === 0 ? 'FINAL-OK' : 'FLAKY-BAD')
          if (i < pairs) await sealObserveSide(rep, 'original', 'ORIG-NO')
        }
      },
    },
    () => {},
    t.signal,
    { environmentRoot: root, baseline: [] },
  )

  const runProbe = probeTools.find((tool) => tool.name === 'run_probe')!
  const repeatProbe = probeTools.find((tool) => tool.name === 'repeat_probe')!
  const attachCriterion = probeTools.find((tool) => tool.name === 'attach_criterion')!

  // Step 1: Run observe-only probe + repeat_probe(total=2, paired=true).
  const obsRes = (await runProbe.execute({
    prompt: 'observe-repeated-input',
    observeOnly: true,
    paired: true,
  })) as { comparison?: number; error?: string }
  assert.equal(obsRes.error, undefined, JSON.stringify(obsRes))
  assert.equal(obsRes.comparison, 1)

  const repRes = (await repeatProbe.execute({
    comparison: 1,
    total: 2,
    paired: true,
    reason: 'Check repeatability before grading',
  })) as { repeats?: string[]; error?: string }
  assert.equal(repRes.error, undefined, JSON.stringify(repRes))
  assert.deepEqual(repRes.repeats, ['observed', 'observed'])

  const row = run.comparisons![0]!
  assert.equal(row.observeOnly, true)
  assert.equal(row.repetitions?.length, 2)
  assert.ok(row.repetitions.every((r) => r.observeOnly === true))

  // Step 2: Corrupt repetition 2's receipt -> attachCriterionToObservation MUST fail atomically WITHOUT mutating primary or rep 1!
  const rep2CandExecId = row.repetitions[1]!.executionIds!.candidate!
  const rep2Ticket = run.executionHistory!.find((e) => e.id === rep2CandExecId)!
  const originalAnswerDigest = rep2Ticket.answerDigest
  const snapshotBeforeFailure = structuredClone(row)
  rep2Ticket.answerDigest = digest('tampered-answer')

  await assert.rejects(
    () =>
      attachCriterionToObservation({
        run,
        space: run.acceptance,
        row,
        reason: 'Attach exact criterion after observing outputs',
        expected: 'FINAL-OK',
        match: 'exact',
        grading: { model: runtime.planner, signal: t.signal, receipts: run.executionHistory },
        environmentRoot: root,
        expectedComponents: {
          original: digest([]),
          candidate: digest([demoSkill].map(componentDigest)),
        },
      }),
    /摘要不一致/,
  )
  assert.deepEqual(row, snapshotBeforeFailure, 'failed repetition receipt check must not partially mutate primary or repetitions')

  // Restore valid digest, verify executionEnvironment pin check, then upgrade cleanly via real attach_criterion tool.
  rep2Ticket.answerDigest = originalAnswerDigest
  const priorExecEnv = run.executionEnvironment
  run.executionEnvironment = digest('drifted-execution-env')
  await assert.rejects(
    () =>
      attachCriterionToObservation({
        run,
        space: run.acceptance,
        row,
        reason: 'Attach under drifted execution environment',
        expected: 'FINAL-OK',
        match: 'exact',
        grading: { model: runtime.planner, signal: t.signal, receipts: run.executionHistory },
        environmentRoot: root,
      }),
    /执行环境已变更/,
  )
  run.executionEnvironment = priorExecEnv
  const attached = (await attachCriterion.execute({
    comparison: 1,
    reason: 'Attach exact criterion after observing outputs',
    expected: 'FINAL-OK',
    match: 'exact',
  })) as { error?: string; postHocEvaluation?: { priorBlind: boolean } }
  assert.equal(attached.error, undefined, JSON.stringify(attached))
  assert.equal(attached.postHocEvaluation?.priorBlind, false)

  // Verify primary row AND every repetition have observeOnly cleared, identical check & grading, and graded verdicts.
  assert.equal(row.observeOnly, undefined)
  assert.equal(row.check.expected, 'FINAL-OK')
  assert.equal(row.grading?.status, 'validated')
  assert.equal(row.candidateVerdict?.status, 'pass')
  assert.equal(row.originalVerdict?.status, 'fail')
  assert.equal(row.postHocEvaluation?.priorBlind, false)
  for (const [idx, rep] of row.repetitions.entries()) {
    assert.equal(rep.observeOnly, undefined, `rep ${idx}`)
    assert.deepEqual(rep.check, row.check, `rep ${idx} check must match primary`)
    assert.equal(rep.grading?.version, row.grading?.version, `rep ${idx} grading version must match primary`)
    assert.equal(rep.candidateVerdict?.status, idx === 0 ? 'pass' : 'fail', `rep ${idx} candidate verdict`)
    assert.equal(rep.originalVerdict?.status, 'fail', `rep ${idx} original verdict`)
    assert.equal(rep.postHocEvaluation?.priorBlind, false, `rep ${idx} postHocEvaluation`)
  }

  // Verify assemble() succeeds WITHOUT EnvironmentIntegrityError and exposes graded primary + all repeats!
  const assembled = assemble(run, { root, baseline: [], records })
  const byCite = new Map(assembled.index.list.map((item) => [item.cite, item]))
  assert.equal(byCite.get('E1C')?.status, 'pass')
  assert.equal(byCite.get('E1O')?.status, 'fail')
  assert.equal(byCite.get('E1CR1')?.status, 'pass')
  assert.equal(byCite.get('E1CR2')?.status, 'fail')
  assert.equal(byCite.get('E1OR1')?.status, 'fail')
  assert.equal(byCite.get('E1OR2')?.status, 'fail')
})

test('a repair stays bound to its case after reordering', () => {
  const caseA: Comparison = {
    caseId: 'case-alpha',
    kind: 'development',
    source: 'user',
    check: { label: 'A', purpose: 'a', prompt: 'alpha', expected: 'A-OK', match: 'exact' },
    original: { output: 'A-OK', durationMs: 1, skillRead: false },
    candidate: { output: 'A-OK', durationMs: 1, skillRead: true },
    originalVerdict: { status: 'pass', reason: 'ok' },
    candidateVerdict: { status: 'pass', reason: 'ok' },
  }
  const caseB: Comparison = {
    caseId: 'case-beta',
    kind: 'development',
    source: 'user',
    check: { label: 'B', purpose: 'b', prompt: 'beta', expected: 'B-OK', match: 'exact' },
    original: { output: 'WRONG', durationMs: 1, skillRead: false },
    candidate: { output: 'B-OK', durationMs: 1, skillRead: true },
    originalVerdict: { status: 'fail', reason: 'fail' },
    candidateVerdict: { status: 'pass', reason: 'pass' },
  }
  const order1 = resultSummary([caseA, caseB], 'repair', undefined, undefined, { repairTargetCaseId: 'case-beta' })
  const order2 = resultSummary([caseB, caseA], 'repair', undefined, undefined, { repairTargetCaseId: 'case-beta' })
  assert.equal(order1.assessment.repair?.status, 'verified')
  assert.equal(order2.assessment.repair?.status, 'verified')
  assert.equal(order1.assessment.repair?.preservedCases, 1)
  assert.equal(order2.assessment.repair?.preservedCases, 1)
})

test('verified coverage keeps measured counts without requirement annotations', async (t) => {
  const runtime = makeRuntime()
  const root = tempDir(t, 'hg-vcov-')
  const row1: Comparison = {
    caseId: 'vc-1',
    kind: 'validation',
    source: 'user',
    reservedIndex: 1,
    check: { label: 'c1', purpose: 'p1', prompt: 'v-prompt-1', expected: 'yes', match: 'exact' },
  }
  const row2: Comparison = {
    caseId: 'vc-2',
    kind: 'validation',
    source: 'user',
    reservedIndex: 2,
    check: { label: 'c2', purpose: 'p2', prompt: 'v-prompt-2', expected: 'yes', match: 'exact' },
  }
  const vRun: Run = {
    id: 'vc-run',
    projectId: 'vc-proj',
    title: 'VC',
    goal: 'Check coverage',
    mode: 'offline',
    stage: 'ready',
    policy: 'independent',
    deliveryReview: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    skills: [demoSkill],
    selectedAttempt: 1,
    comparisons: [row1, row2],
    executionHistory: [],
    acceptance: {
      id: 'acc-vc',
      candidate: 1,
      startedAt: 1,
      updatedAt: 2,
      status: 'completed',
      conditions: [],
      proofs: [],
      cases: [],
      notes: [],
      field: {},
    },
  }
  for (const [idx, row] of [row1, row2].entries()) {
    for (const side of ['candidate', 'original'] as const) {
      const ticket = execution(vRun, runtime, row, side, side === 'candidate' ? [demoSkill] : [])
      const ok = (idx === 0 && side === 'candidate') || (idx === 1 && side === 'original')
      const saved = await runWorkspace(
        {
          root,
          projectId: vRun.projectId!,
          version: ticket.version,
          operationId: ticket.id,
          attemptId: ticket.id,
          prompt: row.check.prompt,
        },
        () => ({ output: ok ? 'yes' : 'no', skillRead: side === 'candidate' }),
      )
      const answer: Answer = { ...saved.answer, durationMs: 2 }
      row[side] = answer
      row[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
        status: ok ? 'pass' : 'fail',
        reason: 'exact',
      }
      row.executionIds = { ...row.executionIds, [side]: ticket.id }
      vRun.executionHistory!.push({
        ...ticket,
        status: 'completed',
        receipt: saved.receipt,
        answerDigest: digest(answer),
      })
    }
  }
  const snap = assemble(vRun, { root, baseline: [] })
  const report = bindReport(snap, {
    findings: [{ area: 'batch', text: 'Checked.', evidence: ['E1C'] }],
    limitations: [],
  })
  assert.deepEqual(report.coverage.independent?.candidate, [1, 2])
  assert.deepEqual(report.coverage.independent?.original, [1, 2])
  assert.deepEqual(report.coverage.independent?.paired, [1, 2])
  assert.deepEqual(report.coverage.independent?.gains, [1])
})

test('a peer trial uses its own version and a revision reuses the original execution', async (t) => {
  const runtime = makeRuntime()
  const dir = tempDir(t, 'hg-peer-')
  const records = new Records(join(dir, 'runs.sqlite'))
  t.after(() => records.close())
  await createOfflinePiSdkStub(t, dir)
  const baseUrl = await startFakeOpenAIServer(t, ({ isPeer, turn }) => {
    if (!isPeer) {
      if (turn === 1) return { tool: { name: 'prepare_trial', args: {} } }
      if (turn === 2) {
        return {
          tool: {
            name: 'propose_candidate',
            args: {
              reason: 'Candidate 1',
              author: [{ name: 'cand-one', description: 'one', summary: 'one', body: 'One.' }],
            },
          },
        }
      }
      if (turn === 3) {
        return {
          tool: {
            name: 'propose_candidate',
            args: {
              reason: 'Candidate 2',
              test: false,
              author: [{ name: 'cand-two', description: 'two', summary: 'two', body: 'Two.' }],
            },
          },
        }
      }
      if (turn === 4) {
        return {
          tool: {
            name: 'request_review',
            args: { candidate: 2, question: 'Please test candidate 2 independently.' },
          },
        }
      }
      return {
        tool: {
          name: 'finish',
          args: { candidate: 1, reason: 'Choose candidate 1', recommendation: 'adopt', allowUnmeasuredProbes: true },
        },
      }
    }
    if (turn === 1) {
      return {
        tool: {
          name: 'run_review_trial',
          args: {
            candidate: 2,
            side: 'candidate',
            prompt: 'peer-only-prompt',
            expected: 'peer-only-prompt C2',
            exact: true,
          },
        },
      }
    }
    return { text: 'Checked candidate 2 independently.' }
  })
  const peerModel = {
    model: 'offline-model',
    baseUrl,
    apiKey: 'fixture-secret-key-9999',
    wireApi: 'openai-completions' as const,
    thinkingLevel: 'default' as const,
  }
  const peerRuntime = makeRuntime({
    planner: peerModel,
    actor: { ...peerModel, wireApi: 'openai-responses' },
    status: {
      ...runtime.status,
      harnesses: [{ id: 'codex', versions: ['1.0.0'], wireApis: ['openai-responses'] }],
    },
  })
  const run: Run = {
    id: 'peer-iso-run',
    projectId: 'peer-iso-proj',
    title: 'Peer Isolation',
    goal: 'Compare two candidates cleanly',
    mode: 'offline',
    stage: 'planning',
    policy: 'specified',
    trial: 'first-prompt',
    expected: 'first-prompt C1',
    exact: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: peerModel.model,
    planner: peerModel.model,
    actorWireApi: 'openai-responses',
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    collaboration: { exchanges: [] },
  }
  records.put(run)
  const peerActors = {
    codex: {
      answer: async ({ prompt, skills }: { prompt: string; skills?: Skill[] }) => ({
        output: prompt + (skills?.[0]?.name === 'cand-one' ? ' C1' : skills?.[0]?.name === 'cand-two' ? ' C2' : ' ORIG'),
        skillRead: Boolean(skills?.length),
      }),
      verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
    },
  }
  await runExperiment(run, undefined, peerRuntime, makeEngines({ session: runSession, actors: peerActors }), records, t.signal)
  const saved = records.get(run.id)!
  assert.equal(saved.stage, 'ready', saved.error)
  const cand1Row0 = saved.attempts?.[0]?.comparisons?.[0]
  const cand2Row0 = saved.attempts?.[1]?.comparisons?.[0]
  const cand2PeerRow = saved.attempts?.[1]?.comparisons?.find((c) => c.check.prompt === 'peer-only-prompt')
  assert.equal(cand1Row0?.candidate?.output, 'first-prompt C1')
  assert.equal(cand2Row0?.candidate, undefined, 'sibling slot must not inherit candidate 1 answer')
  assert.equal(cand2Row0?.candidateVerdict, undefined, 'sibling slot must not inherit candidate 1 verdict')
  assert.equal(cand2Row0?.executionIds?.candidate, undefined, 'sibling slot must not inherit candidate 1 executionId')
  assert.equal(cand2PeerRow?.candidate?.output, 'peer-only-prompt C2')

  // Revision reusing saved candidate 1 & original answer -> reusedExecutions without synthetic reused tickets.
  const child: Run = {
    id: 'peer-iso-child',
    projectId: saved.projectId,
    parentId: saved.id,
    title: 'Peer Isolation Child',
    goal: saved.goal,
    mode: 'offline',
    stage: 'planning',
    policy: 'specified',
    trial: saved.trial,
    expected: saved.expected,
    exact: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: peerModel.model,
    planner: peerModel.model,
    actorWireApi: 'openai-responses',
    createdAt: 2,
    updatedAt: 2,
    reuseSkill: true,
    skills: saved.skills,
    skill: saved.skill,
    attempts: [],
    conversation: { revision: 2, previousRunId: saved.id, messages: [] },
    activities: [],
  }
  records.put(child)
  await runExperiment(child, saved, peerRuntime, makeEngines({ actors: peerActors }), records, t.signal)
  const savedChild = records.get(child.id)!
  assert.equal(savedChild.stage, 'ready', savedChild.error)
  assert.equal(savedChild.executionHistory?.filter((e) => e.status === 'reused').length ?? 0, 0)
  assert.equal(savedChild.comparisons?.[0]?.reusedExecutions?.original?.sourceRunId, saved.id)
  assert.ok(savedChild.comparisons?.[0]?.reusedExecutions?.original?.conditions?.environmentDigest)
  assert.equal(savedChild.comparisons?.[0]?.reusedExecutions?.candidate?.sourceRunId, saved.id)
  assert.ok(savedChild.comparisons?.[0]?.reusedExecutions?.candidate?.conditions?.componentsDigest)
})

test('optional plans allow progress without counting ungrounded observations', () => {
  const passedPair: Comparison = {
    caseId: 'case-opt-1',
    kind: 'development',
    source: 'user',
    planId: 'P1',
    planSample: 1,
    check: { label: 'main', purpose: 'main', prompt: 'm1', expected: 'OK', match: 'exact' },
    original: { output: 'NO', durationMs: 1, skillRead: false },
    candidate: { output: 'OK', durationMs: 1, skillRead: true },
    originalVerdict: { status: 'fail', reason: 'fail' },
    candidateVerdict: { status: 'pass', reason: 'pass' },
  }
  const trialPlan = {
    rationale: 'Optional agent exploration',
    items: [
      {
        id: 'P1',
        capability: 'core',
        purpose: 'core',
        evidence: 'ok',
        category: 'routine' as const,
        method: 'paired' as const,
        count: 1,
      },
      {
        id: 'P2',
        capability: 'extra',
        purpose: 'optional extra',
        evidence: 'extra',
        category: 'exploratory' as const,
        method: 'selected' as const,
        count: 2,
        committed: false,
      },
    ],
  }
  const optionalVerdict = resultSummary([passedPair], 'independent', undefined, undefined, {
    deliveryReview: false,
    trialPlan,
  })
  assert.ok(optionalVerdict.eligible.includes('adopt'), 'unstarted optional plan group must not block adopt eligibility')
  assert.ok(optionalVerdict.limitations.some((line) => line.includes('自拟实验')))
  const gaps = planGaps(trialPlan, [passedPair], 1)
  assert.equal(gaps.committedRemaining, 0)
  assert.ok(gaps.advisoryGaps.some((line) => line.includes('可选样本')))
  assert.throws(
    () => requirementsForTests([{ quote: 'Agent invented extra 5 stress cases not mentioned by user', count: 5 }], 'Fix order formatting bug'),
    /不能将自拟计划转为硬性约束/,
  )
})

test('partial regrading keeps the completed result without its obsolete controls', async (t) => {
  const runtime = makeRuntime()
  const r0: Comparison = {
    caseId: 'rg-1',
    kind: 'development',
    source: 'user',
    check: { label: 'c1', purpose: 'p1', prompt: 'in1', expected: 'GOOD', match: 'exact' },
    original: { output: 'BAD', durationMs: 1, skillRead: false },
    candidate: { output: 'GOOD', durationMs: 1, skillRead: true },
    review: {
      status: 'accept',
      reason: 'ok',
      controls: [{ name: 'stale-control', output: 'OLD', expected: { c1: 'pass' } }],
    },
  }
  const r1: Comparison = {
    caseId: 'rg-2',
    kind: 'development',
    source: 'user',
    check: { label: 'c2', purpose: 'p2', prompt: 'in2', expected: 'GOOD', match: 'exact' },
    original: { output: 'BAD', durationMs: 1, skillRead: false },
    candidate: { output: 'GOOD', durationMs: 1, skillRead: true },
  }
  const scopedResult = await regradeScopedCriterion(
    [r0, r1],
    [0, 1],
    {
      reason: 'Replace criteria',
      scoring: { criteria: [{ id: 'm1', kind: 'model', requirement: 'check', expected: 'GOOD' }] },
    },
    {
      model: runtime.planner,
      signal: t.signal,
      grade: async ({ check, outputs }) => {
        if (check.prompt === 'in2') throw new Error('simulated failure on row 2')
        return outputs.map((o) => ({ status: o === 'GOOD' ? 'pass' : 'fail', reason: 'new criterion' }))
      },
    },
  )
  assert.equal(scopedResult.complete, false)
  assert.equal(scopedResult.suspended, true)
  assert.deepEqual(scopedResult.updatedIndices, [0])
  assert.equal(scopedResult.failedIndices.length, 1)
  assert.equal(scopedResult.failedIndices[0].index, 1)
  assert.equal(r0.review?.controls, undefined, 'stale review.controls must be stripped when replacing criteria')
  assert.equal(r0.candidateVerdict?.status, 'pass', 'completed row must be preserved despite partial failure')
})

test('regrading sealed answers accounts for repeated evaluations and records grading usage', async (t) => {
  const runtime = makeRuntime()
  const dir = tempDir(t, 'hg-rg-wf-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const wfRun: Run = {
    id: 'rg-wf-run',
    projectId: 'rg-wf-proj',
    title: 'Regrade Scoped Workflow',
    goal: 'Check scoped regrade with repeats and grading usage',
    mode: 'offline',
    stage: 'unchanged',
    decision: 'adopt',
    recommendation: 'adopt',
    policy: 'specified',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    skills: [demoSkill],
    selectedAttempt: 1,
    comparisons: [],
    executionHistory: [],
  }
  const check = {
    label: 'rep-case',
    purpose: 'repeat check',
    prompt: 'p-rep',
    expected: 'GOOD',
    match: 'exact' as const,
  }
  const valRow: Comparison = {
    caseId: 'val-rep-1',
    kind: 'validation',
    source: 'user',
    check,
    review: { status: 'accept', reason: 'ok' },
  }
  const repRow: Comparison = {
    caseId: 'val-rep-1',
    kind: 'validation',
    source: 'user',
    check: structuredClone(check),
    review: { status: 'accept', reason: 'ok' },
  }
  const ctrlCheck = {
    label: 'ctrl-case',
    purpose: 'controls check',
    prompt: 'p-ctrl',
    expected: 'GOOD',
    match: 'exact' as const,
  }
  const ctrlRow: Comparison = {
    caseId: 'val-ctrl-2',
    kind: 'validation',
    source: 'user',
    check: ctrlCheck,
    review: {
      status: 'accept',
      reason: 'ok',
      controls: [{ name: 'old-ctrl', output: 'GOOD', expected: { Q1: 'pass' } }],
    },
  }
  for (const [entryIdx, entry] of [valRow, repRow, ctrlRow].entries()) {
    for (const side of ['original', 'candidate'] as const) {
      const ticket = execution(wfRun, runtime, entry, side, side === 'candidate' ? [demoSkill] : [])
      const out = side === 'original' ? 'BAD' : entryIdx === 1 ? 'GOOD-FLAKY' : 'GOOD'
      const saved = await runWorkspace(
        {
          root: records.environmentRoot,
          projectId: wfRun.projectId!,
          version: ticket.version,
          operationId: ticket.id,
          attemptId: ticket.id,
          prompt: entry.check.prompt,
        },
        () => ({ output: out, skillRead: side === 'candidate' }),
      )
      const ans: Answer = { ...saved.answer, durationMs: 2 }
      entry[side] = ans
      entry.executionIds = { ...entry.executionIds, [side]: ticket.id }
      wfRun.executionHistory!.push({
        ...ticket,
        status: 'completed',
        receipt: saved.receipt,
        answerDigest: digest(ans),
      })
    }
  }
  const initCtx: GradingContext = {
    model: runtime.planner,
    signal: t.signal,
    receipts: wfRun.executionHistory,
    grade: async ({ outputs }) => outputs.map((o) => ({ status: o.startsWith('GOOD') ? 'pass' : 'fail', reason: 'initial' })),
  }
  const initScoring = {
    criteria: [{ id: 'Q1', kind: 'model' as const, requirement: 'starts with GOOD', expected: 'GOOD' }],
  }
  for (const entry of [valRow, repRow, ctrlRow]) {
    entry.check.scoring = structuredClone(initScoring)
  }
  valRow.grading = await prepareGrading(valRow, initCtx)
  assert.equal(valRow.grading.status, 'validated')
  const [oV, cV] = await evaluateAnswers(valRow, ['original', 'candidate'], initCtx)
  valRow.originalVerdict = oV
  valRow.candidateVerdict = cV
  repRow.grading = structuredClone(valRow.grading)
  const [roV, rcV] = await evaluateAnswers(repRow, ['original', 'candidate'], initCtx)
  repRow.originalVerdict = roV
  repRow.candidateVerdict = rcV
  valRow.repetitions = [repRow]

  ctrlRow.grading = await prepareGrading(ctrlRow, initCtx)
  assert.equal(ctrlRow.grading.status, 'validated')
  const [coV, ccV] = await evaluateAnswers(ctrlRow, ['original', 'candidate'], initCtx)
  ctrlRow.originalVerdict = coV
  ctrlRow.candidateVerdict = ccV

  wfRun.comparisons = [valRow, ctrlRow]
  records.put(wfRun)

  const flow = new Workflow(
    runtime,
    records,
    makeEngines({
      grade: async ({ outputs, onUsage }) => {
        onUsage?.({ input: 40, output: 10 })
        return outputs.map((o) => ({ status: o === 'GOOD' ? 'pass' : 'fail', reason: 'strict exact GOOD' }))
      },
    }),
  )
  t.after(async () => {
    await flow.close()
    records.close()
  })

  const res = await flow.regradeScoped(wfRun, {
    operationId: randomUUID(),
    comparisons: [1, 2],
    reason: 'Strict criterion fails flaky repeat and replaces old controls',
    scoring: { criteria: [{ id: 'strict1', kind: 'model', requirement: 'exact GOOD only', expected: 'GOOD' }] },
  })
  assert.equal(res.complete, true, JSON.stringify(res))
  assert.deepEqual(res.updatedComparisons, [1, 2])
  const updated = records.get(wfRun.id)!
  assert.equal(updated.comparisons?.[1]?.review?.controls, undefined)
  assert.equal(updated.comparisons?.[0]?.candidateVerdict?.status, 'pass')
  assert.equal(updated.comparisons?.[0]?.repetitions?.[0]?.candidateVerdict?.status, 'fail')
  assert.equal(updated.decision, 'no_selection', 'repeat flip to fail must degrade decision to no_selection')
  assert.ok((updated.usageByWork?.grading?.calls ?? 0) >= 3, 'grading calls must be tracked in usageByWork.grading')
  assert.ok((updated.usageByWork?.grading?.input ?? 0) >= 120)
  assert.ok((updated.usageByWork?.grading?.output ?? 0) >= 30)
})

test('a direct development trial can supply delivery files', async (t) => {
  const runtime = makeRuntime()
  const scriptSkill: Skill = {
    name: 'formatter',
    kind: 'skill',
    summary: 'format',
    markdown: '---\nname: formatter\ndescription: format\n---\nRun scripts/fmt.py in.txt out.txt\n',
    files: { 'scripts/fmt.py': 'import sys\n' },
  }
  const agentTrial: Comparison = {
    caseId: 'agent-dev-1',
    kind: 'development',
    source: 'agent',
    publicCase: publicRef(1),
    check: {
      label: 'fmt',
      purpose: 'format file',
      prompt: 'Format file',
      expected: '',
      match: 'exact',
      fileTask: { inputs: { 'in.txt': 'hello' }, outputs: { 'out.txt': 'HELLO' } },
    },
  }
  agentTrial.grading = await prepareGrading(agentTrial, { model: runtime.planner, signal: t.signal })
  const bindRun: Run = {
    id: 'bind-run',
    title: 'Bind',
    goal: 'Format',
    mode: 'offline',
    stage: 'planning',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 1,
    activities: [],
    attempts: [{ reason: 'init', changes: [], skills: [scriptSkill], comparisons: [agentTrial] }],
    comparisons: [agentTrial],
  }
  const bindTool = bindDeliveryProbeTool(bindRun, [agentTrial], { model: runtime.planner, signal: t.signal, runtime })
  const bound = (await bindTool.execute({
    candidate: 1,
    component: 'formatter',
    path: 'scripts/fmt.py',
    example: 1,
    argv: ['in.txt', 'out.txt'],
    mode: 'bind',
  })) as { bound?: boolean; error?: string }
  assert.equal(bound.bound, true, JSON.stringify(bound))
  assert.equal(bindRun.deliveryProbes?.length, 1)
})

test('deployment comparison detects version and wire protocol changes', () => {
  const runtime = makeRuntime()
  const baseDeployRun: Run = {
    id: 'dep-run',
    title: 'Deploy',
    goal: 'Test drift',
    mode: 'offline',
    stage: 'ready',
    harness: 'deepseek-harness',
    harnessVersion: '2.0.0',
    actor: 'offline-model',
    planner: 'offline-model',
    actorWireApi: 'openai-completions',
    actorThinkingLevel: 'default',
    modelRoute: 'offline-route',
    createdAt: 1,
    updatedAt: 2,
    activities: [],
  }
  const sameRt = makeRuntime({
    actor: { ...runtime.actor, wireApi: 'openai-completions' },
  })
  assert.equal(deploymentComparison(baseDeployRun, sameRt).status, 'same')

  const versionDriftRt = makeRuntime({
    actor: { ...runtime.actor, wireApi: 'openai-completions' },
    status: {
      ...runtime.status,
      harnesses: [{ id: 'deepseek-harness', versions: ['2.1.0'], wireApis: ['openai-completions'] }],
    },
  })
  const vDrift = deploymentComparison(baseDeployRun, versionDriftRt)
  assert.equal(vDrift.harness, 'changed')
  assert.equal(vDrift.status, 'changed')

  const wireDriftRt = makeRuntime({
    actor: { ...runtime.actor, wireApi: 'openai-responses' },
  })
  const wDrift = deploymentComparison(baseDeployRun, wireDriftRt)
  assert.equal(wDrift.status, 'changed')
  assert.equal(wDrift.current.wire, 'openai-responses')

  const unsetWireRt = makeRuntime({
    actor: { model: 'offline-model', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', thinkingLevel: 'default' },
    status: {
      ...runtime.status,
      harnesses: [{ id: 'deepseek-harness', versions: ['2.0.0'] }],
    },
  })
  const unsetCmp = deploymentComparison(baseDeployRun, unsetWireRt)
  assert.equal(unsetCmp.current.wire, undefined, 'must not silently copy tested wireApi onto multi-wire harness')
  assert.equal(unsetCmp.status, 'unknown')
})
