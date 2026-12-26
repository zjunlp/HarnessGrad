import { demoSkill, makeRuntime, makeEngines, passingDeliveryReport, tempDir } from './workflow-fixture.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Answer, Comparison, Run, Skill, Verdict } from '../contract.ts'
import { api } from '../src/api.ts'
import { componentDigest } from '../src/components.ts'
import { type Runtime } from '../src/config.ts'
import { consoleSnapshot, deliverySnapshot } from '../src/console-snapshot.ts'
import { deliverBundle } from '../src/delivery.ts'
import { applyDeliveryEvidence } from '../src/delivery-attempt.ts'
import { deliveryEvaluation, usageNotes } from '../src/delivery-field.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { regradeSavedComparison } from '../src/evaluation/regrade.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { digest, execution } from '../src/execution.ts'
import { experimentSummary } from '../src/experiment-summary.ts'
import { bindReport, fieldSummary } from '../src/field/advice.ts'
import { assemble } from '../src/field/observations.ts'
import { dailyGapReport, dailyLimitations } from '../src/field/publication.ts'
import { fieldSession, summarizeField } from '../src/field/session.ts'
import {
  computeOperationPermissions,
  isSameDeploymentRun,
  projectRunOpinions,
  resolveComparisonForRef,
  validateOpinionRevisionInput,
} from '../src/opinions.ts'
import { Records } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow } from '../src/workflow.ts'

async function sealedFieldFixture(
  t: TestContext,
  options: {
    baseline?: Skill[]
    candidate?: Skill[]
    runtime?: Runtime
    withGrading?: boolean
    withRow1Repeat?: boolean
  } = {},
) {
  const baseline = options.baseline ?? []
  const candidate = options.candidate ?? [demoSkill]
  const runtime = options.runtime ?? makeRuntime()
  const root = tempDir(t, 'hg-field-')
  const check1 = { label: 'ascii', purpose: 'standard', prompt: 'order-1', match: 'exact' as const, expected: 'yes' }
  const check2 = { label: 'binary', purpose: 'binary', prompt: 'order-2', match: 'exact' as const, expected: 'yes' }
  const row1: Comparison = {
    caseId: 'case-ascii',
    kind: 'validation',
    source: 'user',
    reservedIndex: 1,
    check: check1,
  }
  const row2: Comparison = {
    caseId: 'case-binary',
    kind: 'validation',
    source: 'user',
    reservedIndex: 2,
    check: check2,
  }
  const run: Run = {
    id: 'field-run',
    projectId: 'field-proj',
    title: 'Field Run',
    goal: 'Handle orders accurately',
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
    skills: candidate,
    skill: candidate[0],
    selectedAttempt: 1,
    comparisons: [row1, row2],
    validation: check1,
    executionHistory: [],
    acceptance: {
      id: 'acc-1',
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

  async function seal(row: Comparison, side: 'candidate' | 'original', output: string, status?: Verdict['status']) {
    const installed = side === 'candidate' ? candidate : baseline
    const ticket = execution(run, runtime, row, side, installed)
    const saved = await runWorkspace(
      {
        root,
        projectId: run.projectId!,
        version: ticket.version,
        operationId: ticket.id,
        attemptId: ticket.id,
        prompt: row.check.prompt,
      },
      () => ({ output, skillRead: side === 'candidate' }),
    )
    const submission: Answer = { ...saved.answer, durationMs: 2 }
    row[side] = submission
    if (status) {
      row[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = { status, reason: status }
    }
    row.executionIds = { ...row.executionIds, [side]: ticket.id }
    run.executionHistory!.push({
      ...ticket,
      status: 'completed',
      receipt: saved.receipt,
      answerDigest: digest(submission),
    })
  }

  await seal(row1, 'candidate', 'yes', 'pass')
  await seal(row1, 'original', 'no', 'fail')
  await seal(row2, 'candidate', 'no', 'fail')
  await seal(row2, 'original', 'yes', 'pass')

  if (options.withRow1Repeat) {
    const rep1: Comparison = {
      caseId: row1.caseId,
      kind: row1.kind,
      source: row1.source,
      check: structuredClone(row1.check),
    }
    await seal(rep1, 'candidate', 'yes', 'pass')
    await seal(rep1, 'original', 'no', 'fail')
    row1.repetitions = [rep1]
  }

  if (options.withGrading) {
    const ctx: GradingContext = {
      model: runtime.planner,
      signal: t.signal,
      receipts: run.executionHistory,
    }
    for (const row of [row1, row2]) {
      row.grading = await prepareGrading(row, ctx)
      const [origV, candV] = await evaluateAnswers(row, ['original', 'candidate'], ctx)
      row.originalVerdict = origV
      row.candidateVerdict = candV
      for (const rep of row.repetitions ?? []) {
        rep.grading = structuredClone(row.grading)
        const [rOrigV, rCandV] = await evaluateAnswers(rep, ['original', 'candidate'], ctx)
        rep.originalVerdict = rOrigV
        rep.candidateVerdict = rCandV
      }
    }
  }

  return { root, run, row1, row2, runtime, seal }
}

test('a rebuttal can coexist with the original opinion while an author can supersede their own', async (t) => {
  const { root, run, runtime } = await sealedFieldFixture(t)
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      {
        id: 'F-USE',
        area: 'reuse',
        action: 'use',
        condition: 'standard ASCII orders',
        text: 'Candidate passed on standard ASCII order.',
        evidence: ['E1C'],
      },
      {
        id: 'F-AVOID',
        area: 'reuse',
        action: 'avoid',
        condition: 'binary attachments',
        text: 'Candidate failed on binary attachment case.',
        evidence: ['E2C'],
      },
      {
        id: 'F-REPLACE-ASCII',
        area: 'replacement',
        action: 'replace',
        condition: 'standard ASCII orders',
        text: 'Replace on standard ASCII orders.',
        evidence: ['E1C', 'E1O'],
      },
      {
        id: 'F-RETAIN-BINARY',
        area: 'replacement',
        action: 'retain',
        condition: 'binary attachments',
        text: 'Retain baseline on binary attachments.',
        evidence: ['E2C', 'E2O'],
      },
    ],
    limitations: ['Scoped by input format.'],
  })

  const summary = fieldSummary(run, snapshot)
  assert.equal(summary.fieldResults?.choices?.reuse.length, 2)
  assert.equal(summary.fieldResults?.choices?.replacement.length, 2)
  assert.deepEqual(
    summary.fieldResults?.choices?.reuse.map((item) => [item.findingId, item.side, item.action, item.condition, item.validity]),
    [
      ['F-USE', 'candidate', 'use', 'standard ASCII orders', 'valid'],
      ['F-AVOID', 'candidate', 'avoid', 'binary attachments', 'valid'],
    ],
  )
  assert.deepEqual(
    summary.fieldResults?.choices?.replacement.map((item) => [item.findingId, item.action, item.condition, item.validity]),
    [
      ['F-REPLACE-ASCII', 'replace', 'standard ASCII orders', 'valid'],
      ['F-RETAIN-BINARY', 'retain', 'binary attachments', 'valid'],
    ],
  )
  const evaluation = deliveryEvaluation(summary)
  assert.equal(evaluation?.reuse, 'multiple')
  const notes = usageNotes(evaluation!)
  assert.match(notes.headline, /多条使用意见/)
  assert.match(notes.text.join('\n'), /standard ASCII orders/)
  assert.match(notes.text.join('\n'), /binary attachments/)

  // Cross-author supersedes is rejected.
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'planner',
      supersedes: 'F-USE',
      basis: 'Planner attempting to overwrite reviewer opinion.',
    }).ok,
    false,
  )

  // Same-author supersedes succeeds and marks F-USE superseded.
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'reviewer',
      supersedes: 'F-USE',
      area: 'reuse',
      action: 'trial',
      basis: 'Narrowing recommendation to trial only.',
    }).ok,
    true,
  )
  run.opinionRevisions = [
    {
      id: 'REV-1',
      at: 10,
      author: 'reviewer',
      area: 'reuse',
      action: 'trial',
      target: { kind: 'candidate', candidate: 1, side: 'candidate' },
      condition: 'narrowed ASCII subset',
      supersedes: 'F-USE',
      basis: 'Narrowing recommendation to trial only.',
      limitations: [],
    },
  ]

  // Already-superseded target cannot be superseded again.
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'reviewer',
      supersedes: 'F-USE',
      basis: 'Second supersede on already superseded F-USE.',
    }).ok,
    false,
  )

  // Cross-author rebuts succeeds and leaves original text & validity intact.
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'user',
      rebuts: 'F-AVOID',
      basis: 'User notes binary attachments are out of scope for this team.',
    }).ok,
    true,
  )
  run.opinionRevisions.push({
    id: 'REV-2',
    at: 11,
    author: 'user',
    area: 'note',
    rebuts: 'F-AVOID',
    basis: 'User notes binary attachments are out of scope for this team.',
    limitations: [],
  })

  const projected = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  const fUse = projected.opinions.find((o) => o.id === 'F-USE')
  const fAvoid = projected.opinions.find((o) => o.id === 'F-AVOID')
  const rev2 = projected.opinions.find((o) => o.id === 'REV-2')
  assert.equal(fUse?.validity, 'superseded')
  assert.equal(fUse?.supersededBy, 'REV-1')
  assert.equal(fAvoid?.validity, 'valid')
  assert.equal(fAvoid?.text, 'Candidate failed on binary attachment case.')
  assert.equal(rev2?.validity, 'valid')
  assert.equal(rev2?.rebuts, 'F-AVOID')
})

test('an explicit case identity cannot be replaced by position', async (t) => {
  const { run, row1, row2 } = await sealedFieldFixture(t)
  assert.equal(resolveComparisonForRef(run, { caseId: 'case-missing', comparison: 1 }), undefined)
  assert.equal(resolveComparisonForRef(run, { caseId: row2.caseId, comparison: 1 })?.index, 2)
  assert.equal(resolveComparisonForRef(run, { caseId: row1.caseId })?.row, row1)
  assert.equal(resolveComparisonForRef(run, { comparison: 1 })?.row, row1)

  // Validation rejects missing or mismatched caseId even when positional comparison exists.
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'user',
      area: 'note',
      basis: 'Non-existent caseId with valid positional comparison',
      evidenceRefs: [{ caseId: 'case-missing', comparison: 1, side: 'candidate' }],
    }).ok,
    false,
  )
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'user',
      area: 'note',
      basis: 'Mismatched caseId and positional comparison',
      evidenceRefs: [{ caseId: row2.caseId, comparison: 1, side: 'candidate' }],
    }).ok,
    false,
  )
})

async function replacementOpinion(t: TestContext) {
  const { root, run, row1, runtime } = await sealedFieldFixture(t, { withGrading: true })
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      { id: 'F-USE', area: 'reuse', action: 'use', text: 'Use on order-1.', evidence: ['E1C'] },
      { id: 'F-REP', area: 'replacement', action: 'replace', text: 'Replace on order-1.', evidence: ['E1C', 'E1O'] },
    ],
    limitations: [],
  })
  const summary = fieldSummary(run, snapshot)
  run.decision = summary.decision
  assert.equal(run.decision, 'adopt')
  return { run, row1, runtime }
}

async function regradeReplacement(t: TestContext, original: 'pass' | 'fail', candidate: 'pass' | 'fail') {
  const { run, row1, runtime } = await replacementOpinion(t)
  const before = row1.grading!.version
  await regradeSavedComparison(
    row1,
    {
      reason: 'Check under revised criterion',
      scoring: { criteria: [{ id: 'm1', kind: 'model', requirement: 'strict yes', expected: 'yes' }] },
    },
    {
      model: runtime.planner,
      signal: t.signal,
      receipts: run.executionHistory,
      grade: async ({ outputs }) => outputs.map((output) => ({ status: output === 'yes' ? candidate : original, reason: 'regraded' })),
    },
  )
  const previous = row1.revisions!.at(-1)!
  assert.equal(previous.grading?.version, before)
  assert.equal(previous.original?.status, 'fail')
  assert.equal(previous.candidate?.status, 'pass')
  assert.equal(row1.originalVerdict?.status, original)
  assert.equal(row1.candidateVerdict?.status, candidate)
  return { run, row1, runtime, before, after: row1.grading!.version }
}

for (const [original, candidate] of [
  ['fail', 'pass'],
  ['pass', 'pass'],
  ['fail', 'fail'],
] as const) {
  test(`regrading the cited pair preserves history and reports changes (original ${original}, candidate ${candidate})`, async (t) => {
    const { run, runtime } = await regradeReplacement(t, original, candidate)
    const projection = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
    const opinion = projection.opinions.find((o) => o.id === 'F-REP')
    assert.equal(opinion?.text, 'Replace on order-1.')
    const reuse = projection.opinions.find((o) => o.id === 'F-USE')
    assert.ok(reuse)
    if (candidate === 'fail') assert.notEqual(reuse.validity, 'valid')
    else assert.equal(reuse.validity, 'valid')
    if (original === 'fail' && candidate === 'pass') {
      assert.equal(opinion.validity, 'valid')
      assert.equal(projection.decision, 'adopt')
    } else {
      assert.notEqual(opinion.validity, 'valid')
    }
  })
}

test('overturned failures stop supporting negative advice while the cited history remains readable', async (t) => {
  const { root, run, row2, runtime } = await sealedFieldFixture(t, { withGrading: true })
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      { id: 'F-AVOID', area: 'reuse', action: 'avoid', text: 'Avoid candidate on order-2.', evidence: ['E2C'] },
      { id: 'F-RETAIN', area: 'replacement', action: 'retain', text: 'Retain baseline on order-2.', evidence: ['E2C', 'E2O'] },
      { id: 'F-VIOL', area: 'batch', assessment: 'violates', text: 'Order-2 candidate answer violated rule.', evidence: ['E2C'] },
    ],
    limitations: [],
  })

  await regradeSavedComparison(
    row2,
    {
      reason: 'Candidate format is actually valid',
      scoring: { criteria: [{ id: 'm2', kind: 'model', requirement: 'accept binary reply', expected: 'any' }] },
    },
    {
      model: runtime.planner,
      signal: t.signal,
      receipts: run.executionHistory,
      grade: async ({ outputs }) => outputs.map(() => ({ status: 'pass', reason: 'valid reply' })),
    },
  )
  assert.equal(row2.candidateVerdict?.status, 'pass')
  const proj = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  for (const finding of run.acceptance!.field!.report.findings) {
    const opinion = proj.opinions.find((op) => op.id === finding.id)
    assert.equal(opinion?.text, finding.text)
    assert.notEqual(opinion?.validity, 'valid')
  }
  assert.equal(row2.revisions?.at(-1)?.candidate?.status, 'fail')
})

test('an evidence reference must identify a single grading revision', async (t) => {
  const { run, row1, before, after } = await regradeReplacement(t, 'fail', 'pass')
  assert.notEqual(before, after)
  const accepted = (criteriaVersion: string, evaluationVersion: string) =>
    validateOpinionRevisionInput(run, {
      author: 'user',
      area: 'note',
      basis: 'Compare grades',
      evidenceRefs: [
        {
          caseId: row1.caseId,
          executionId: row1.executionIds!.candidate,
          side: 'candidate',
          criteriaVersion,
          evaluationVersion,
        },
      ],
    }).ok
  assert.equal(accepted(before, before), true)
  assert.equal(accepted(after, after), true)
  assert.deepEqual([accepted(before, after), accepted(after, before)], [false, false])
})

test('an upheld dispute preserves the original advice', async (t) => {
  const { run, row1, runtime } = await replacementOpinion(t)
  row1.revisions = [
    {
      at: 50,
      reason: 'Dispute reviewed and original grades upheld',
      status: 'upheld',
      original: { status: 'fail', reason: 'fail' },
      candidate: { status: 'pass', reason: 'pass' },
    },
  ]
  const proj = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  assert.equal(proj.opinions.find((o) => o.id === 'F-REP')?.validity, 'valid')
  assert.equal(proj.decision, 'adopt')
})

test('a repeat regrade affects only advice citing the repeat and keeps counterevidence visible', async (t) => {
  const { root, run, row1, runtime } = await sealedFieldFixture(t, { withGrading: true, withRow1Repeat: true })
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      {
        id: 'F-USE-REP',
        area: 'reuse',
        action: 'use',
        text: 'Candidate stayed consistent across repeat 1.',
        evidence: ['E1C', 'E1CR1'],
      },
      {
        id: 'F-FIRST-ONLY',
        area: 'replacement',
        action: 'replace',
        condition: 'First-answer behavior only',
        text: 'Candidate beat baseline on first answer.',
        evidence: ['E1C', 'E1O'],
      },
    ],
    limitations: [],
  })

  // Regrade flips ONLY repeat 1 candidate to fail while keeping first answer pass.
  let candCall = 0
  await regradeSavedComparison(
    row1,
    {
      reason: 'Re-evaluate primary and repeat under updated check',
      scoring: { criteria: [{ id: 'm-rep', kind: 'model', requirement: 'consistency check', expected: 'yes' }] },
    },
    {
      model: runtime.planner,
      signal: t.signal,
      receipts: run.executionHistory,
      grade: async ({ outputs }) =>
        outputs.map((out) => {
          if (out === 'yes') {
            candCall++
            return { status: candCall === 1 ? 'pass' : 'fail', reason: `call-${candCall}` }
          }
          return { status: 'fail', reason: 'no' }
        }),
    },
  )
  assert.equal(row1.candidateVerdict?.status, 'pass')
  assert.equal(row1.repetitions?.[0]?.candidateVerdict?.status, 'fail')
  const proj = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  const citedRep = proj.opinions.find((o) => o.id === 'F-USE-REP')
  assert.equal(citedRep?.validity, 'invalidated')
  assert.ok(citedRep?.invalidatedFacts?.includes('regrade_overturned'))
  const firstOnly = proj.opinions.find((o) => o.id === 'F-FIRST-ONLY')
  assert.equal(firstOnly?.validity, 'valid', 'uncited repeat flip must not mechanically invalidate a first-answer-only opinion')
  assert.equal(proj.decision, 'adopt')
  assert.ok(
    proj.limitations.some((l) => l.includes('F-FIRST-ONLY') && l.includes('复答')),
    'uncited repeat counterexample must still be surfaced',
  )
})

test('an incomplete regrade leaves affected opinions pending review', async (t) => {
  const { run, runtime } = await replacementOpinion(t)
  run.regradeSuspension = {
    at: 99,
    reason: 'Shared criterion update partially failed',
    affectedComparisons: [1],
    failedComparisons: [{ comparison: 1, reason: 'model timeout' }],
    gaps: ['案例 #1 重判失败：model timeout'],
  }
  const proj = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  const op = proj.opinions.find((o) => o.id === 'F-REP')
  assert.equal(op?.validity, 'pending_review')
  assert.ok(op?.invalidatedFacts?.includes('regrade_suspended'))
  assert.ok(proj.suspensionNotice)
  assert.equal(proj.decision, 'no_selection')
})

function opinionApi(t: TestContext) {
  const dir = tempDir(t, 'hg-editapi-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const runtime = makeRuntime()
  const flow = new Workflow(runtime, records, makeEngines(), { deferDispatch: true })
  const app = api(flow)
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })

  const origCheck = {
    label: 'base-check',
    purpose: 'check baseline',
    prompt: 'hello',
    expected: 'OLD',
    match: 'exact' as const,
  }
  const origRow: Comparison = {
    caseId: 'case-base-1',
    kind: 'development',
    source: 'user',
    check: origCheck,
    original: { output: 'OLD', durationMs: 2, skillRead: null },
    originalVerdict: { status: 'pass', reason: 'exact' },
    executionIds: { original: 'exec-base-1' },
  }
  const makeUnchangedRun = (id: string, decision?: Run['decision']): Run => ({
    id,
    projectId: 'proj-unchanged',
    title: 'Unchanged Baseline Run',
    goal: 'Evaluate baseline behavior',
    mode: 'offline',
    stage: 'unchanged',
    policy: decision ? 'specified' : 'trial',
    ...(decision && { decision }),
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    comparisons: [structuredClone(origRow)],
    executionHistory: [
      {
        ...execution(
          {
            id,
            projectId: 'proj-unchanged',
            title: 'Unchanged Baseline Run',
            goal: 'Evaluate baseline behavior',
            mode: 'offline',
            stage: 'unchanged',
            harness: 'codex',
            harnessVersion: '1.0.0',
            actor: runtime.actor.model,
            planner: runtime.planner.model,
            createdAt: 1,
            updatedAt: 2,
            activities: [],
          },
          runtime,
          origRow,
          'original',
          [],
        ),
        id: 'exec-base-1',
        status: 'completed',
      },
    ],
  })

  const postOpinion = (runId: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/customization/runs/${runId}/opinions`, payload })
  return { records, makeUnchangedRun, postOpinion }
}

test('opinion submissions must cite existing evidence and an available target', async (t) => {
  const { records, makeUnchangedRun, postOpinion } = opinionApi(t)
  const keepRun = makeUnchangedRun('unchanged-keep', 'keep')
  const trialRun = makeUnchangedRun('unchanged-trial', undefined)
  records.put(keepRun)
  records.put(trialRun)
  for (const invalid of [
    { decision: 'adopt' },
    { originalRefs: [{ kind: 'case', id: 'fabricated-case-id' }] },
    { evidenceRefs: [{ caseId: 'fabricated-case', side: 'original' }] },
    { evidenceRefs: [{ caseId: 'case-base-1', comparison: 1, side: 'original', executionId: 'fabricated-exec' }] },
    { evidenceRefs: [{ comparison: 99, side: 'original' }] },
    { area: 'reuse', action: 'avoid' },
    { area: 'replacement', action: 'replace' },
    { area: 'selection', decision: 'adopt' },
    { area: 'reuse', action: 'use', target: { kind: 'candidate', side: 'candidate' } },
    { target: { kind: 'comparison', sides: ['original', 'candidate'] } },
  ]) {
    const res = await postOpinion(keepRun.id, { author: 'user', area: 'note', basis: 'Audit', ...invalid })
    assert.equal(res.statusCode, 400, JSON.stringify(invalid))
  }
  const validKeepNote = await postOpinion(keepRun.id, {
    author: 'user',
    area: 'note',
    basis: 'Baseline output verified for internal audit.',
    evidenceRefs: [{ caseId: 'case-base-1', comparison: 1, side: 'original', executionId: 'exec-base-1' }],
    originalRefs: [{ kind: 'material', id: 'goal' }],
  })
  assert.equal(validKeepNote.statusCode, 200, validKeepNote.body)
  const keepBody = validKeepNote.json()
  assert.equal(keepBody.run.stage, 'unchanged')
  assert.equal(keepBody.run.decision, 'keep', 'valid note must preserve top-level decision unchanged')
  assert.equal(keepBody.run.opinionRevisions.length, 1)

  const validTrialNote = await postOpinion(trialRun.id, {
    author: 'user',
    area: 'note',
    basis: 'Observation note on trial-only unchanged run.',
    evidenceRefs: [{ caseId: 'case-base-1', comparison: 1, side: 'original', executionId: 'exec-base-1' }],
  })
  assert.equal(validTrialNote.statusCode, 200, validTrialNote.body)
  const trialBody = validTrialNote.json()
  assert.equal(trialBody.run.stage, 'unchanged')
  assert.equal(trialBody.run.decision, undefined, 'valid note must never flip undefined decision to adopt or no_selection')
})

test('a citation cannot mix observations and executions from opposite sides', async (t) => {
  const { records, postOpinion } = opinionApi(t)
  const { root: assocRoot, run: assocRun } = await sealedFieldFixture(t)
  const assocSnap = assemble(assocRun, { root: assocRoot, baseline: [] })
  assocRun.acceptance!.field!.report = bindReport(assocSnap, {
    findings: [{ id: 'F-ASSOC', area: 'replacement', action: 'replace', text: 'Replace on order-1.', evidence: ['E1C', 'E1O'] }],
    limitations: [],
  })
  const [candLink, origLink] = assocRun.acceptance!.field!.report.findings[0]!.links
  const assocArchive = Buffer.from('assoc-test-archive')
  assocRun.delivery = { status: 'ready', archiveSha256: createHash('sha256').update(assocArchive).digest('hex') }
  records.put(assocRun, assocArchive)

  for (const badPayload of [
    {
      author: 'user',
      area: 'note',
      basis: 'Cross-side observation + executionId mix',
      evidenceRefs: [{ ...candLink, observation: origLink.observation }],
    },
    {
      author: 'user',
      area: 'note',
      basis: 'Wrong side with candidate executionId and no caseId',
      evidenceRefs: [{ side: 'original', executionId: candLink.executionId }],
    },
    {
      author: 'user',
      area: 'note',
      basis: 'Non-existent candidate target',
      target: { kind: 'candidate', candidate: 4444, side: 'candidate' },
      evidenceRefs: [candLink],
    },
  ]) {
    const res = await postOpinion(assocRun.id, badPayload)
    assert.equal(res.statusCode, 400, JSON.stringify(badPayload))
  }
  const okAssoc = await postOpinion(assocRun.id, {
    author: 'user',
    area: 'note',
    basis: 'Valid matched candidate link',
    target: { kind: 'candidate', candidate: 1, side: 'candidate' },
    evidenceRefs: [candLink],
  })
  assert.equal(okAssoc.statusCode, 200, okAssoc.body)
})

test('selection conflicts are order independent and a rebuttal cannot override the decision', async (t) => {
  const { records, makeUnchangedRun, postOpinion } = opinionApi(t)
  const seqArchive = Buffer.from('seq-test-archive')
  const seqSha = createHash('sha256').update(seqArchive).digest('hex')
  const makeSeqRun = (id: string) => ({
    ...makeUnchangedRun(id, 'keep'),
    stage: 'ready' as const,
    skills: [demoSkill],
    selectedAttempt: 1,
    delivery: { status: 'ready' as const, archiveSha256: seqSha },
  })
  const seqA = makeSeqRun('seq-order-a')
  const seqB = makeSeqRun('seq-order-b')
  records.put(seqA, seqArchive)
  records.put(seqB, seqArchive)
  const plannerSel = { author: 'planner', area: 'selection', decision: 'keep', basis: '继续用原版' }
  const userSel = { author: 'user', area: 'selection', decision: 'no_selection', basis: '暂时没有建议' }

  const a1 = await postOpinion(seqA.id, plannerSel)
  assert.equal(a1.statusCode, 200)
  const a2 = await postOpinion(seqA.id, userSel)
  assert.equal(a2.statusCode, 200)

  const b1 = await postOpinion(seqB.id, userSel)
  assert.equal(b1.statusCode, 200)
  const b2 = await postOpinion(seqB.id, plannerSel)
  assert.equal(b2.statusCode, 200)

  assert.equal(a2.json().run.decision, 'no_selection')
  assert.equal(b2.json().run.decision, a2.json().run.decision, 'selection aggregation must not depend on submission order')
  assert.ok(a2.json().run.limitations.some((l: string) => l.includes('并列选版意见分歧')))
  assert.ok(b2.json().run.limitations.some((l: string) => l.includes('并列选版意见分歧')))

  // Rebutting an existing opinion with decision (even area='selection') must return 400.
  const firstOpId = a1.json().revision.id
  const rebutWithDecision = await postOpinion(seqA.id, {
    author: 'user',
    area: 'selection',
    rebuts: firstOpId,
    decision: 'keep',
    basis: 'Rebuttal cannot override decision',
  })
  assert.equal(rebutWithDecision.statusCode, 400)
})

test('disputes and limitations reach users through snapshots and downloaded reports', async (t) => {
  const { root, run, runtime } = await sealedFieldFixture(t)
  run.acceptance!.status = 'running'

  const customLimitation = 'Verified only on ASCII and binary fixture payloads.'
  const cleanDisputeReason = 'Candidate output satisfies the formatting requirement despite trailing newline.'

  await fieldSession(
    {
      run,
      environmentRoot: root,
      baseline: [],
      log() {},
      request: { model: runtime.planner, signal: t.signal },
      session: async (session) => {
        const res = await dispatchTool(session, {
          kind: 'tool',
          name: 'submit_assessment',
          args: {
            findings: [
              {
                id: 'F-ASCII',
                area: 'replacement',
                action: 'replace',
                condition: 'ASCII orders',
                text: 'Candidate passed ASCII order cleanly.',
                evidence: ['E1C', 'E1O'],
              },
              {
                id: 'F-BINARY',
                area: 'batch',
                text: 'Reviewed binary order candidate output.',
                evidence: ['E2C'],
              },
            ],
            limitations: [customLimitation],
            disputes: [
              {
                cite: 'E2C',
                criterion: '@result',
                reason: cleanDisputeReason,
              },
            ],
          },
        })
        assert.equal(res.isError, false, res.output)
        assert.equal(res.done, true, res.output)
      },
    },
    { execute: async () => assert.fail('unexpected runner execute') },
  )

  assert.equal(run.acceptance?.status, 'completed')
  assert.equal(run.acceptance?.field?.report?.disputes?.length, 1)
  assert.equal(run.acceptance?.field?.report?.disputes?.[0]?.cite, 'E2C')
  assert.equal(run.acceptance?.field?.report?.disputes?.[0]?.criterion, '@result')
  assert.equal(run.acceptance?.field?.report?.disputes?.[0]?.reason, cleanDisputeReason)
  assert.equal(run.acceptance?.field?.report?.disputes?.[0]?.receipt, undefined)

  const summary = summarizeField(run, root, [], runtime)
  run.decision = summary.decision
  run.assessment = summary.assessment
  run.conclusion = summary.conclusion

  // Add a secret-bearing stored dispute alongside the clean one to verify credential hygiene across all surfaces.
  const secretReason = `Leaked key ${runtime.planner.apiKey} must never surface`
  run.acceptance!.field!.report!.disputes!.push({
    link: { comparison: 2, side: 'original', observation: 'obs-secret-test' },
    cite: 'E2O',
    criterion: '@result',
    reason: secretReason,
  })

  const dir = tempDir(t, 'hg-disputes-api-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const archive = await deliverBundle([demoSkill], '1.0.0', t.signal, async () => {}, { harness: 'codex' })
  const sha = createHash('sha256').update(archive).digest('hex')
  run.delivery = {
    status: 'ready',
    archiveSha256: sha,
    install: 'pass',
    smoke: 'pass',
    remove: 'pass',
    report: passingDeliveryReport(sha),
    assessment: summary,
  }
  records.put(run, archive)

  const flow = new Workflow(runtime, records, makeEngines(), { deferDispatch: true })
  const app = api(flow)
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })

  const userView = consoleSnapshot(run, runtime, records)
  const deliveryView = deliverySnapshot(run, runtime, records)
  const reportRes = await app.inject(`/api/customization/runs/${run.id}/download?format=report`)
  assert.equal(reportRes.statusCode, 200, reportRes.body)
  const reportJson = reportRes.json()
  const scopeHeader = JSON.parse(decodeURIComponent(String(reportRes.headers['x-harnessgrad-scope']))) as {
    limitations: string[]
  }

  // Clean dispute prose preserved; API key stripped across every surface.
  const userDisputes = userView.acceptance && 'field' in userView.acceptance ? userView.acceptance.field?.report?.disputes : undefined
  const deliveryDisputes = deliveryView.acceptance && 'field' in deliveryView.acceptance ? deliveryView.acceptance.field?.report?.disputes : undefined
  for (const [label, disputes, rawPayload] of [
    ['consoleSnapshot', userDisputes, JSON.stringify(userView)],
    ['deliverySnapshot', deliveryDisputes, JSON.stringify(deliveryView)],
    ['?format=report', reportJson.disputes, reportRes.body],
  ] as const) {
    assert.ok(disputes && disputes.length === 2, label)
    assert.equal(disputes[0].cite, 'E2C', label)
    assert.equal(disputes[0].criterion, '@result', label)
    assert.equal(disputes[0].reason, cleanDisputeReason, label)
    assert.equal(disputes[0].receipt, undefined, label)
    assert.equal(disputes[1].reason, undefined, `${label}: secret-bearing dispute reason must be stripped`)
    assert.doesNotMatch(rawPayload, new RegExp(runtime.planner.apiKey), label)
  }

  // field.report.limitations (custom limitation + dispute notice) flow consistently everywhere.
  const disputeNotice = '验收者对第 2 题保留判分分歧。统计保留现有检查结果。'
  const expectedLimitations = [customLimitation, disputeNotice]
  const surfaces = [
    ['consoleSnapshot.limitations', userView.limitations ?? []],
    [
      'consoleSnapshot.delivery.assessment.limitations',
      userView.delivery?.assessment && 'checked' in userView.delivery.assessment ? userView.delivery.assessment.limitations : [],
    ],
    [
      'deliverySnapshot.delivery.assessment.limitations',
      deliveryView.delivery?.assessment && 'checked' in deliveryView.delivery.assessment ? deliveryView.delivery.assessment.limitations : [],
    ],
    ['?format=report limitations', reportJson.limitations as string[]],
    ['X-HarnessGrad-Scope limitations', scopeHeader.limitations],
  ] as const
  for (const [name, list] of surfaces) {
    for (const expected of expectedLimitations) {
      assert.ok(list.includes(expected), `${name} missing expected limitation "${expected}"; got: ${JSON.stringify(list)}`)
    }
  }
})

test('a repeated development input does not count as independent evidence', async (t) => {
  const runtime = makeRuntime()
  const root = tempDir(t, 'hg-overlap-')
  const sharedCheck = {
    label: 'shared',
    purpose: 'shared',
    prompt: 'same-input',
    expected: 'yes',
    match: 'exact' as const,
  }
  const unseenCheck = {
    label: 'unseen',
    purpose: 'unseen',
    prompt: 'brand-new-input',
    expected: 'yes',
    match: 'exact' as const,
  }
  const devRow: Comparison = { caseId: 'c-dev', kind: 'development', source: 'user', check: sharedCheck }
  const overlapVal: Comparison = {
    caseId: 'c-val-dup',
    kind: 'validation',
    source: 'agent',
    check: { ...sharedCheck, label: 'val-dup' },
  }
  const freshVal: Comparison = { caseId: 'c-val-fresh', kind: 'validation', source: 'agent', check: unseenCheck }
  const run: Run = {
    id: 'overlap-run',
    projectId: 'overlap-proj',
    title: 'Overlap Check',
    goal: 'Handle unseen inputs',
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
    comparisons: [devRow, overlapVal, freshVal],
    executionHistory: [],
    assessment: {
      fulfillment: 'notAssessed',
      comparison: 'gain',
      gains: 1,
      losses: 0,
      independentGains: 1,
      contribution: 'observed',
    },
    acceptance: {
      id: 'acc-ov',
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
  for (const row of [devRow, overlapVal, freshVal]) {
    for (const side of ['original', 'candidate'] as const) {
      const installed = side === 'candidate' ? [demoSkill] : []
      const ticket = execution(run, runtime, row, side, installed)
      const saved = await runWorkspace(
        {
          root,
          projectId: run.projectId!,
          version: ticket.version,
          operationId: ticket.id,
          attemptId: ticket.id,
          prompt: row.check.prompt,
        },
        () => ({ output: side === 'candidate' ? 'yes' : 'no', skillRead: side === 'candidate' }),
      )
      const answer: Answer = { ...saved.answer, durationMs: 2 }
      row[side] = answer
      row[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
        status: side === 'candidate' ? 'pass' : 'fail',
        reason: 'checked',
      }
      row.executionIds = { ...row.executionIds, [side]: ticket.id }
      run.executionHistory!.push({
        ...ticket,
        status: 'completed',
        receipt: saved.receipt,
        answerDigest: digest(answer),
      })
    }
  }

  const snap = assemble(run, { root, baseline: [] })
  const overlapEntry = snap.index.list.find((e) => e.comparison === 2 && e.side === 'candidate')
  const freshEntry = snap.index.list.find((e) => e.comparison === 3 && e.side === 'candidate')
  assert.equal(overlapEntry?.source, 'regression')
  assert.equal(overlapEntry?.canVerify, false)
  assert.equal(freshEntry?.canVerify, true)

  run.acceptance!.field!.report = bindReport(snap, {
    findings: [{ area: 'batch', text: 'Checked.', evidence: ['E2C', 'E3C'] }],
    limitations: [],
  })
  assert.deepEqual(run.acceptance!.field!.report.coverage.independent?.candidate, [3])

  const evReport = evidenceReport(run)!
  const itemOverlap = evReport.items?.find((i) => i.comparison === 2)
  const itemFresh = evReport.items?.find((i) => i.comparison === 3)
  assert.equal(itemOverlap?.bucket, 'regression')
  assert.equal(itemOverlap?.independent, false)
  assert.equal(itemFresh?.bucket, 'independent')
  assert.equal(itemFresh?.independent, true)
  assert.equal(evReport.independent.passed, 1)
})

test('the experiment summary distinguishes full pairs, criterion changes and reused executions', () => {
  const runtime = makeRuntime()
  const baseRun: Run = {
    id: 'sum-run',
    projectId: 'sum-proj',
    title: 'Summary',
    goal: 'Verify summary',
    mode: 'offline',
    stage: 'ready',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    skills: [demoSkill],
    selectedAttempt: 1,
  }
  const caseA: Comparison = {
    caseId: 'case-alpha',
    kind: 'development',
    source: 'user',
    check: { label: 'A', purpose: 'a', prompt: 'alpha', expected: 'A-OK', match: 'exact' },
  }
  const caseB: Comparison = {
    caseId: 'case-beta',
    kind: 'development',
    source: 'user',
    check: { label: 'B', purpose: 'b', prompt: 'beta', expected: 'B-OK', match: 'exact' },
    candidate: { output: 'B-OK', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'pass', reason: 'ok' },
  }
  const tFresh = { ...execution(baseRun, runtime, caseA, 'candidate', [demoSkill]), status: 'completed' as const }
  const tRep = { ...execution(baseRun, runtime, caseA, 'candidate', [demoSkill]), status: 'completed' as const }
  const tObs = { ...execution(baseRun, runtime, caseB, 'candidate', [demoSkill]), status: 'completed' as const }
  const freshWithFacts: Comparison = {
    ...caseA,
    candidateOnly: true,
    executionIds: { candidate: tFresh.id },
    candidate: {
      output: 'WRONG',
      durationMs: 3,
      skillRead: true,
      commands: [{ command: 'python3 check.py', exitCode: 0 }],
      artifacts: { 'out.txt': 'WRONG' },
    },
    candidateVerdict: { status: 'fail', reason: 'bad output' },
    repetitions: [
      {
        ...caseA,
        executionIds: { candidate: tRep.id },
        candidate: { output: 'A-OK', durationMs: 2, skillRead: true },
        candidateVerdict: { status: 'pass', reason: 'ok' },
      },
    ],
  }
  const reusedRow: Comparison = {
    ...caseB,
    candidateOnly: true,
    executionIds: { candidate: 'prior-exec-9' },
    reusedExecutions: {
      candidate: { sourceRunId: 'prior-run', executionId: 'prior-exec-9', reusedAt: 1, conditions: {} },
    },
  }
  const obsRow: Comparison = {
    kind: 'development',
    source: 'agent',
    observeOnly: true,
    candidateOnly: true,
    check: { label: 'obs', purpose: 'obs', prompt: 'obs-1', expected: '', match: 'rubric' },
    candidate: { output: 'observed', durationMs: 1, skillRead: true },
    executionIds: { candidate: tObs.id },
  }

  // Both-fail case fixing 1 of 2 sub-criteria -> comparablePairs.ties (NOT gains!), criterionChanges.fixed === 1.
  const partialFixBothFail: Comparison = {
    caseId: 'case-partial-fix',
    kind: 'development',
    source: 'user',
    check: {
      label: 'partial',
      purpose: 'two rules',
      prompt: 'p-partial',
      expected: 'OK',
      match: 'rubric',
      requirements: ['R1', 'R2'],
    },
    original: { output: 'orig-bad', durationMs: 1, skillRead: false },
    candidate: { output: 'cand-half', durationMs: 1, skillRead: true },
    originalVerdict: {
      status: 'fail',
      reason: 'both failed',
      findings: [
        { id: 'Q1', requirement: 'R1', status: 'fail', reason: 'R1 failed' },
        { id: 'Q2', requirement: 'R2', status: 'fail', reason: 'R2 failed' },
      ],
    },
    candidateVerdict: {
      status: 'fail',
      reason: 'R2 still failed',
      findings: [
        { id: 'Q1', requirement: 'R1', status: 'pass', reason: 'R1 fixed' },
        { id: 'Q2', requirement: 'R2', status: 'fail', reason: 'R2 failed' },
      ],
    },
  }
  // Mixed case: 1 sub-criterion fixed, 1 sub-criterion regressed (both overall fail) -> comparablePairs.mixed === 1.
  const mixedBothFail: Comparison = {
    caseId: 'case-mixed',
    kind: 'development',
    source: 'user',
    check: {
      label: 'mixed',
      purpose: 'two rules',
      prompt: 'p-mixed',
      expected: 'OK',
      match: 'rubric',
      requirements: ['R1', 'R2'],
    },
    original: { output: 'orig-half', durationMs: 1, skillRead: false },
    candidate: { output: 'cand-other-half', durationMs: 1, skillRead: true },
    originalVerdict: {
      status: 'fail',
      reason: 'R1 failed',
      findings: [
        { id: 'Q1', requirement: 'R1', status: 'fail', reason: 'R1 failed' },
        { id: 'Q2', requirement: 'R2', status: 'pass', reason: 'R2 passed' },
      ],
    },
    candidateVerdict: {
      status: 'fail',
      reason: 'R2 failed',
      findings: [
        { id: 'Q1', requirement: 'R1', status: 'pass', reason: 'R1 fixed' },
        { id: 'Q2', requirement: 'R2', status: 'fail', reason: 'R2 regressed' },
      ],
    },
  }

  const summary = experimentSummary({
    ...baseRun,
    comparisons: [freshWithFacts, reusedRow, obsRow, partialFixBothFail, mixedBothFail],
    executionHistory: [tFresh, tRep, tObs],
  })
  assert.equal(summary.observations.total, 1)
  assert.equal(summary.observations.completed, 1)
  assert.equal(summary.candidate.planned, 4, 'observeOnly must not inflate planned count')
  assert.equal(summary.candidate.reused, 1)
  assert.equal(summary.candidate.reusedPassed, 1)
  assert.equal(summary.candidate.completed, 3, 'reused row must not inflate fresh completed count')
  assert.equal(summary.candidate.first.passed, 1)
  assert.equal(summary.candidate.first.failed, 3)
  assert.equal(summary.candidate.repeats.passed, 1)
  assert.equal(summary.candidate.executionFacts.withCommands, 1)
  assert.equal(summary.candidate.executionFacts.commandSucceededButVerdictFailed, 1)
  assert.equal(summary.candidate.executionFacts.withArtifacts, 1)
  assert.equal(summary.candidate.executionFacts.recoveredArtifactCount, 1)
  assert.deepEqual(summary.comparablePairs, {
    total: 2,
    comparable: 2,
    gains: 0,
    losses: 0,
    ties: 1,
    mixed: 1,
    inconclusive: 0,
  })
  assert.deepEqual(summary.criterionChanges, {
    fixed: 2,
    regressed: 1,
    unchanged: 1,
    unknown: 0,
  })
})

test('the gap report distinguishes missing, unpaired, uncited and non-independent measurements', () => {
  const runtime = makeRuntime()
  const dailyPrompt = 'Please summarize today’s ledger'
  const makeDailyRun = (comparisons: Comparison[]): Run => ({
    id: 'daily-run',
    title: 'Daily',
    goal: 'Summarize ledger',
    dailyRequest: dailyPrompt,
    mode: 'offline',
    stage: 'ready',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    skills: [demoSkill],
    selectedAttempt: 1,
    comparisons,
  })
  const dailyRow = (kind: 'development' | 'validation', passed: boolean, paired = true): Comparison => ({
    kind,
    source: 'user',
    check: { label: 'daily', purpose: 'daily', prompt: dailyPrompt, expected: 'OK', match: 'exact' },
    candidate: { output: passed ? 'OK' : 'BAD', durationMs: 1, skillRead: true },
    candidateVerdict: { status: passed ? 'pass' : 'fail', reason: passed ? 'ok' : 'bad' },
    ...(paired && {
      original: { output: 'BAD', durationMs: 1, skillRead: false },
      originalVerdict: { status: 'fail', reason: 'bad' },
    }),
  })
  const otherRow: Comparison = {
    kind: 'validation',
    source: 'agent',
    check: { label: 'other', purpose: 'other', prompt: 'other prompt', expected: 'OK', match: 'exact' },
    candidate: { output: 'OK', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'pass', reason: 'ok' },
    original: { output: 'BAD', durationMs: 1, skillRead: false },
    originalVerdict: { status: 'fail', reason: 'bad' },
  }
  const makeReport = (overrides: Partial<NonNullable<NonNullable<Run['acceptance']>['field']>['report']> = {}) => ({
    version: 2 as const,
    revision: 'rev-1',
    selection: 'adopt' as const,
    recommendation: 'Use candidate.',
    choices: {
      batch: { ready: 1, reviewed: 0, hold: 0, open: 0 },
      reuse: [{ findingId: 'F1', side: 'candidate' as const, action: 'use' as const }],
      replacement: [{ findingId: 'F2', action: 'replace' as const }],
    },
    findings: [
      {
        id: 'F1',
        area: 'reuse' as const,
        action: 'use' as const,
        text: 'Use on other.',
        links: [{ comparison: 2, side: 'candidate' as const, observation: 'o1' }],
      },
      {
        id: 'F2',
        area: 'replacement' as const,
        action: 'replace' as const,
        text: 'Replace on other.',
        links: [
          { comparison: 2, side: 'candidate' as const, observation: 'o1' },
          { comparison: 2, side: 'original' as const, observation: 'o2' },
        ],
      },
    ],
    limitations: [],
    coverage: {
      cases: 2,
      inputs: 2,
      reserved: 0,
      reservedTotal: 0,
      unseen: 1,
      repeats: 0,
      pairs: 1,
      missing: [],
      exceptions: [],
      daily: { candidate: [], original: [] },
      independent: { candidate: [2], original: [2], paired: [2], gains: [2] },
    },
    ...overrides,
  })

  // 1) unmeasured
  const rUnmeasured = dailyGapReport(makeReport(), makeDailyRun([otherRow]))
  assert.deepEqual(
    rUnmeasured.items.map((i) => i.reason),
    ['unmeasured'],
  )
  assert.ok(dailyLimitations(makeReport(), makeDailyRun([otherRow]), 'candidate')[0].includes('实测 0 项'))

  // 2) not_independent (measured on development row, not in coverage.independent)
  const rNotIndep = dailyGapReport(makeReport(), makeDailyRun([dailyRow('development', true), otherRow]))
  assert.deepEqual(
    rNotIndep.items.map((i) => i.reason),
    ['not_independent'],
  )
  assert.ok(dailyLimitations(makeReport(), makeDailyRun([dailyRow('development', true), otherRow]), 'candidate')[0].includes('不具备独立验证资格'))

  // 3) not_passed (measured & independent, but failed so not in coverage.daily)
  const repNotPassed = makeReport({
    coverage: {
      ...makeReport().coverage,
      independent: { candidate: [1, 2], original: [1, 2], paired: [1, 2], gains: [2] },
      daily: { candidate: [], original: [] },
    },
  })
  const rNotPassed = dailyGapReport(repNotPassed, makeDailyRun([dailyRow('validation', false), otherRow]))
  assert.deepEqual(
    rNotPassed.items.map((i) => i.reason),
    ['not_passed'],
  )
  assert.ok(dailyLimitations(repNotPassed, makeDailyRun([dailyRow('validation', false), otherRow]), 'candidate')[0].includes('均未取得通过'))

  // 4) unpaired (candidate independent daily passed, NOT in independent.paired; reuse cites it so only replacement triggers unpaired)
  const repUnpaired = makeReport({
    findings: [
      {
        id: 'F1',
        area: 'reuse',
        action: 'use',
        text: 'Use on daily.',
        links: [{ comparison: 1, side: 'candidate', observation: 'o-d' }],
      },
      {
        id: 'F2',
        area: 'replacement',
        action: 'replace',
        text: 'Replace on other.',
        links: [
          { comparison: 2, side: 'candidate', observation: 'o1' },
          { comparison: 2, side: 'original', observation: 'o2' },
        ],
      },
    ],
    coverage: {
      ...makeReport().coverage,
      independent: { candidate: [1, 2], original: [2], paired: [2], gains: [2] },
      daily: { candidate: [1], original: [] },
    },
  })
  const rUnpaired = dailyGapReport(repUnpaired, makeDailyRun([dailyRow('validation', true, false), otherRow]))
  assert.deepEqual(
    rUnpaired.items.map((i) => i.reason),
    ['unpaired'],
  )
  assert.ok(
    dailyLimitations(repUnpaired, makeDailyRun([dailyRow('validation', true, false), otherRow]), 'candidate')[0].includes('缺少可比的同题双版对照'),
  )

  // 5) uncited (independent paired daily passed, but findings only cite comparison 2)
  const repUncited = makeReport({
    coverage: {
      ...makeReport().coverage,
      independent: { candidate: [1, 2], original: [1, 2], paired: [1, 2], gains: [1, 2] },
      daily: { candidate: [1], original: [] },
    },
  })
  const rUncited = dailyGapReport(repUncited, makeDailyRun([dailyRow('validation', true, true), otherRow]))
  assert.deepEqual(
    rUncited.items.map((i) => i.reason),
    ['uncited', 'uncited'],
  )
  assert.ok(
    dailyLimitations(repUncited, makeDailyRun([dailyRow('validation', true, true), otherRow]), 'candidate').every((m) => m.includes('尚未引用')),
  )
})

test('a failed required check leaves unrelated advice available', async (t) => {
  const runtime = makeRuntime()
  const { root, run } = await sealedFieldFixture(t)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      { id: 'F-CAND-USE', area: 'reuse', action: 'use', condition: 'ASCII', text: 'Use candidate.', evidence: ['E1C'] },
      {
        id: 'F-CAND-AVOID',
        area: 'reuse',
        action: 'avoid',
        condition: 'binary',
        text: 'Avoid candidate on binary.',
        evidence: ['E2C'],
      },
      {
        id: 'F-ORIG-USE',
        area: 'reuse',
        action: 'use',
        condition: 'binary',
        text: 'Keep original for binary.',
        evidence: ['E2O'],
      },
      {
        id: 'F-REPLACE',
        area: 'replacement',
        action: 'replace',
        condition: 'ASCII',
        text: 'Switch on ASCII.',
        evidence: ['E1C', 'E1O'],
      },
    ],
    limitations: [],
  })
  const bytes = Buffer.from('fake-zip-archive')
  const sha = createHash('sha256').update(bytes).digest('hex')
  run.delivery = { status: 'ready', archiveSha256: sha }
  records.put(run, bytes)
  const pass = { status: 'pass' as const, detail: 'ok' }
  const fail = { status: 'fail' as const, detail: 'missing entrypoint' }
  records.recordSupplement(run.id, {
    archiveSha256: sha,
    at: 20,
    status: 'fail',
    report: {
      archiveSha256: sha,
      format: 'lightweight',
      target: { harness: 'codex', version: '1.0.0', platform: 'linux', arch: 'x64' },
      formats: [],
      entries: [
        {
          component: 'order-router',
          entry: 'scripts/run.py',
          kind: 'python',
          required: true,
          permissions: pass,
          tool: fail,
        },
      ],
      build: pass,
      install: pass,
      terminal: pass,
      permissions: pass,
      tools: fail,
      task: pass,
      remove: pass,
    },
  })
  const proj = projectRunOpinions(run, records, runtime, { reader: 'user' })
  const byId = new Map(proj.opinions.map((o) => [o.id, o]))
  assert.equal(byId.get('F-CAND-USE')?.validity, 'invalidated')
  assert.ok(byId.get('F-CAND-USE')?.invalidatedFacts?.includes('required_entry_failed'))
  assert.equal(byId.get('F-REPLACE')?.validity, 'invalidated')
  assert.equal(byId.get('F-CAND-AVOID')?.validity, 'valid', 'candidate avoid warning must remain valid')
  assert.equal(byId.get('F-ORIG-USE')?.validity, 'valid', 'original reuse advice must remain valid')
})

test('an unverified delivery limits download without withdrawing business advice', async (t) => {
  const runtime = makeRuntime()
  const { root, run } = await sealedFieldFixture(t)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [{ id: 'F-1', area: 'replacement', action: 'replace', text: '正确交付且未下单。', evidence: ['E1C', 'E1O'] }],
    limitations: [],
  })
  const summary = fieldSummary(run, snapshot)
  const sha = createHash('sha256').update('unverified-offline-zip').digest('hex')
  const pass = { status: 'pass' as const, detail: 'ok' }
  const uncertain = { status: 'uncertain' as const, detail: 'no native probe' }
  run.delivery = {
    candidate: 1,
    status: 'unverified',
    install: 'pass',
    smoke: 'pass',
    archiveSha256: sha,
    assessment: summary,
    report: {
      archiveSha256: sha,
      format: 'lightweight',
      target: { harness: 'codex', version: '1.0.0', platform: 'linux', arch: 'x64' },
      formats: [],
      entries: [],
      build: pass,
      install: pass,
      terminal: uncertain,
      permissions: uncertain,
      tools: pass,
      task: pass,
      remove: uncertain,
    },
  }
  const constrained = applyDeliveryEvidence(run, summary)
  run.decision = constrained.decision
  run.conclusion = constrained.conclusion
  run.limitations = constrained.limitations
  records.put(run, Buffer.from('unverified-offline-zip'))

  const view = consoleSnapshot(run, runtime, records)
  const field = view.acceptance && 'field' in view.acceptance ? view.acceptance.field?.report : undefined
  assert.equal(view.opinions?.find((o) => o.id === 'F-1')?.validity, 'valid')
  assert.equal(field?.findings[0]?.validity, 'valid')
  assert.equal(field?.findings[0]?.invalidatedFacts, undefined)
  assert.equal(field?.choices?.replacement[0]?.validity, 'valid')
  assert.equal(field?.selection, 'adopt')
  assert.equal(view.delivery?.assessment?.decision, 'adopt')
  assert.equal(view.decision, 'no_selection')
  assert.equal(view.downloadUrl, undefined)
  assert.ok(view.limitations?.some((l) => l.includes('尚未全部核实')))
  assert.equal(field?.withdrawn, undefined)
})

test('reused parent and child executions can refer to the same deployment', async (t) => {
  const { run } = await sealedFieldFixture(t)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const sameComp = digest([demoSkill].map(componentDigest))
  const parentRun: Run = {
    ...run,
    id: 'parent-same-dep',
    executionHistory: [
      {
        ...run.executionHistory![0]!,
        id: 'parent-orig-exec',
        side: 'original',
        components: sameComp,
        status: 'completed',
      },
    ],
  }
  const childRun: Run = {
    ...run,
    id: 'child-same-dep',
    assessment: undefined,
    comparisons: [
      {
        ...run.comparisons![0]!,
        executionIds: { original: 'parent-orig-exec', candidate: 'child-cand-exec' },
        reusedExecutions: {
          original: {
            sourceRunId: parentRun.id,
            executionId: 'parent-orig-exec',
            reusedAt: 10,
            conditions: { componentsDigest: sameComp },
          },
        },
      },
    ],
    executionHistory: [
      {
        ...run.executionHistory![0]!,
        id: 'child-cand-exec',
        side: 'candidate',
        components: sameComp,
        status: 'completed',
      },
    ],
  }
  records.put(parentRun, Buffer.from('unverified-offline-zip'))
  records.put(childRun, Buffer.from('unverified-offline-zip'))
  assert.equal(isSameDeploymentRun(childRun, records), true)
})

test('the same deployment provides reuse evidence without demonstrating a switch', async (t) => {
  const runtime = makeRuntime()
  const { root, run } = await sealedFieldFixture(t, { baseline: [demoSkill], candidate: [demoSkill] })
  const snapshot = assemble(run, { root, baseline: [demoSkill] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [{ id: 'F-REUSE', area: 'reuse', action: 'use', text: 'Same deployment still passed order-1.', evidence: ['E1C'] }],
    limitations: [],
  })
  run.acceptance!.field!.report.findings.push({
    id: 'F-SWITCH',
    author: 'reviewer',
    area: 'replacement',
    action: 'replace',
    text: 'Claimed switch improvement text stays readable.',
    links: [snapshot.aliases.get('E1C')!, snapshot.aliases.get('E1O')!],
  })
  run.acceptance!.field!.report.choices!.replacement.push({ findingId: 'F-SWITCH', action: 'replace' })
  const proj = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  const byId = new Map(proj.opinions.map((o) => [o.id, o]))
  assert.equal(byId.get('F-SWITCH')?.validity, 'invalidated')
  assert.ok(byId.get('F-SWITCH')?.invalidatedFacts?.includes('same_deployment'))
  assert.equal(byId.get('F-SWITCH')?.text, 'Claimed switch improvement text stays readable.')
  assert.equal(byId.get('F-REUSE')?.validity, 'valid')
})

test('mandatory user-only verification constrains delivery even without an assessment', async (t) => {
  const runtime = makeRuntime()
  const { root, run } = await sealedFieldFixture(t)
  const records = new Records(':memory:')
  t.after(() => records.close())
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [{ id: 'F-ADOPT', area: 'replacement', action: 'replace', text: 'Adopt on ASCII.', evidence: ['E1C', 'E1O'] }],
    limitations: [],
  })
  const summary = fieldSummary(run, snapshot)
  run.decision = summary.decision
  run.assessment = { ...summary.assessment, fulfillment: 'notAssessed' }
  run.conclusion = summary.conclusion
  const bytes = Buffer.from('zip-bytes')
  run.delivery = {
    status: 'ready',
    archiveSha256: createHash('sha256').update(bytes).digest('hex'),
    assessment: summary,
  }
  records.enqueue(undefined, () => run, undefined, [
    {
      id: 'uv-1',
      groupId: 'validation-cases',
      index: 1,
      mandatory: true,
      case: { prompt: 'PRIVATE-USER-ONLY-PROMPT', expected: 'SECRET-EXP', exact: true },
    },
  ])
  records.put(run, bytes)

  const userMissing = consoleSnapshot(run, runtime, records)
  const deliveryMissing = deliverySnapshot(run, runtime, records)
  assert.equal(userMissing.decision, 'no_selection')
  assert.equal(userMissing.assessment?.fulfillment, 'unverified')
  assert.equal(userMissing.opinions?.find((o) => o.id === 'F-ADOPT')?.validity, 'pending_review')
  assert.equal(userMissing.developmentOpinion?.decision, 'adopt')
  assert.equal(deliveryMissing.decision, 'adopt')
  assert.equal(deliveryMissing.assessment?.fulfillment, 'notAssessed')
  assert.equal(deliveryMissing.opinions?.find((o) => o.id === 'F-ADOPT')?.validity, 'valid')
  assert.doesNotMatch(JSON.stringify(deliveryMissing), /PRIVATE-USER-ONLY-PROMPT|用户单独核验|必检核验/)

  records.saveUserVerificationReport(run.id, {
    runId: run.id,
    status: 'failed',
    targetKind: 'candidate',
    targetCandidate: 1,
    completedAt: 30,
    mandatoryPassed: 0,
    mandatoryFailed: 1,
    mandatoryUnmeasured: 0,
    recommendationConstrained: true,
    constraintReason: 'Mandatory user check failed.',
    results: [
      {
        caseId: 'uv-1',
        groupId: 'validation-cases',
        index: 1,
        mandatory: true,
        status: 'fail',
        reason: 'Mismatch on PRIVATE-USER-ONLY-PROMPT',
        targetKind: 'candidate',
        targetCandidate: 1,
        checkedAt: 30,
        method: 'deterministic',
      },
    ],
  })
  const userFailed = consoleSnapshot(run, runtime, records)
  const deliveryFailed = deliverySnapshot(run, runtime, records)
  assert.equal(userFailed.decision, 'no_selection')
  assert.equal(userFailed.opinions?.find((o) => o.id === 'F-ADOPT')?.validity, 'invalidated')
  assert.equal(deliveryFailed.decision, 'adopt')
  assert.equal(deliveryFailed.opinions?.find((o) => o.id === 'F-ADOPT')?.validity, 'valid')
  assert.doesNotMatch(JSON.stringify(deliveryFailed), /PRIVATE-USER-ONLY-PROMPT|Mandatory user check failed/)
})

test('blocking publication leaves local evaluation and use available', async (t) => {
  const runtime = makeRuntime()
  const dir = tempDir(t, 'hg-perms-')
  const records = new Records(join(dir, 'runs.sqlite'))
  const flow = new Workflow(runtime, records, makeEngines(), { deferDispatch: true })
  const app = api(flow)
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
  })

  const archive = await deliverBundle([demoSkill], '1.0.0', t.signal, async () => {}, { harness: 'codex' })
  const sha = createHash('sha256').update(archive).digest('hex')
  const devRow: Comparison = {
    kind: 'development',
    source: 'user',
    check: { label: 'dev', purpose: 'dev', prompt: 'p1', expected: 'p1 OK', match: 'exact' },
    candidate: { output: 'p1 OK', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'pass', reason: 'ok' },
  }
  const valOnlyRow: Comparison = {
    kind: 'validation',
    source: 'agent',
    check: { label: 'val', purpose: 'val', prompt: 'p2', expected: 'p2 OK', match: 'exact' },
    candidate: { output: 'p2 OK', durationMs: 1, skillRead: true },
    candidateVerdict: { status: 'pass', reason: 'ok' },
  }
  const readyBlocked: Run = {
    id: 'ready-blocked',
    projectId: 'proj-p',
    title: 'Blocked Ready',
    goal: 'Route orders',
    mode: 'offline',
    stage: 'ready',
    harness: 'codex',
    harnessVersion: '1.0.0',
    actor: runtime.actor.model,
    planner: runtime.planner.model,
    createdAt: 1,
    updatedAt: 2,
    activities: [],
    skill: demoSkill,
    skills: [demoSkill],
    comparisons: [devRow],
    delivery: {
      status: 'ready',
      archiveSha256: sha,
      install: 'pass',
      smoke: 'pass',
      remove: 'pass',
      report: passingDeliveryReport(sha),
    },
    publicationBlocked: { at: 5, reason: 'internal compliance hold', by: 'user' },
  }
  const valOnlyBlocked: Run = {
    ...readyBlocked,
    id: 'ready-blocked-val-only',
    comparisons: [valOnlyRow],
  }
  records.put(readyBlocked, archive)
  records.put(valOnlyBlocked, archive)

  for (const target of [readyBlocked, valOnlyBlocked]) {
    const perms = computeOperationPermissions(target, records)
    assert.equal(perms.selfDownload.allowed, false, target.id)
    assert.equal(perms.shareProject.allowed, false, target.id)
    assert.equal(perms.releasePublic.allowed, false, target.id)
    assert.equal(perms.isolatedUse.allowed, true, target.id)
    assert.equal(perms.selectForProject.allowed, true, target.id)
    assert.equal(perms.reportDownload.allowed, true, target.id)
    assert.equal(perms.regrade.allowed, true, `${target.id}: regrade must stay allowed on development AND validation-only runs`)
  }

  assert.equal((await app.inject('/api/customization/runs/ready-blocked/download')).statusCode, 409)
  const reportRes = await app.inject('/api/customization/runs/ready-blocked/download?format=report')
  assert.equal(reportRes.statusCode, 200, reportRes.body)
  assert.equal(reportRes.json().operationPermissions.selfDownload.allowed, false)
  assert.equal(reportRes.json().operationPermissions.isolatedUse.allowed, true)
  assert.equal(reportRes.json().operationPermissions.regrade.allowed, true)

  // reportDownload stays allowed across unchanged, bare, no-package, and snapshot-archived runs.
  const noPkgPerms = computeOperationPermissions({
    ...readyBlocked,
    delivery: undefined,
    publicationBlocked: undefined,
  })
  assert.equal(noPkgPerms.reportDownload.allowed, true)
  assert.equal(noPkgPerms.selfDownload.allowed, false)
  assert.equal(noPkgPerms.isolatedUse.allowed, false)

  const variants: Run[] = [
    {
      ...readyBlocked,
      id: 'unchanged-no-pkg',
      stage: 'unchanged',
      delivery: undefined,
      skills: undefined,
      skill: undefined,
      publicationBlocked: undefined,
    },
    {
      ...readyBlocked,
      id: 'bare-run',
      stage: 'unchanged',
      versionKind: 'bare',
      delivery: undefined,
      skills: undefined,
      skill: undefined,
      publicationBlocked: undefined,
    },
    {
      ...readyBlocked,
      id: 'archived-snap',
      restoreContinuity: {
        mode: 'snapshot',
        archived: true,
        backupId: 'bak-1',
        backupCreatedAt: 9,
        restoredAt: 10,
        unverifiedIndependence: true,
      },
    },
  ]
  for (const variant of variants) {
    records.put(variant, variant.id === 'archived-snap' ? archive : undefined)
    const p = computeOperationPermissions(variant, records)
    assert.equal(p.reportDownload.allowed, true, variant.id)
    if (variant.id === 'archived-snap') assert.equal(p.regrade.allowed, false)
    const res = await app.inject(`/api/customization/runs/${variant.id}/download?format=report`)
    assert.equal(res.statusCode, 200, `${variant.id}: ${res.body}`)
    assert.equal(res.json().runId, variant.id)
  }
})
