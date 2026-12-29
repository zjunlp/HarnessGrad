import { demoSkill, makeRuntime, makeEngines, passingDeliveryReport, tempDir } from './workflow-fixture.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Answer, Comparison, Run, Skill, Verdict } from '../contract.ts'
import { api } from '../src/api.ts'
import { conditionTitle } from '../src/acceptance-contract.ts'
import { componentDigest } from '../src/components.ts'
import { type Runtime } from '../src/config.ts'
import { consoleSnapshot, deliverySnapshot } from '../src/console-snapshot.ts'
import { deliverBundle } from '../src/delivery.ts'
import { runWorkspace } from '../src/environments/index.ts'
import { evaluateAnswers, prepareGrading, type GradingContext } from '../src/evaluation/engine.ts'
import { evidenceReport } from '../src/evidence-report.ts'
import { digest, execution } from '../src/execution.ts'
import { experimentSummary } from '../src/experiment-summary.ts'
import { bindReport, fieldSummary } from '../src/field/advice.ts'
import { disputeState, statusForReview } from '../src/field/disputes.ts'
import { assemble } from '../src/field/observations.ts'
import { dailyLimitations } from '../src/field/publication.ts'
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

function reviewedCriteria(row: Comparison, covers: string[]): Comparison['review'] {
  return {
    status: 'accept', reason: 'Reviewed each criterion against the order prompt.', covers, independentCoverage: covers,
    origins: covers.map(requirement => ({
      requirement, method: 'original',
      records: [{ source: 'prompt', lines: [1], digest: digest(['prompt', row.check.prompt]) }],
    })),
  }
}

async function sealedFieldFixture(
  t: TestContext,
  options: {
    baseline?: Skill[]
    candidate?: Skill[]
    runtime?: Runtime
    withGrading?: boolean
    userInput?: boolean
    separateCriteria?: boolean
    row1Repeat?: 'yes' | 'no'
    root?: string
  } = {},
) {
  const baseline = options.baseline ?? []
  const candidate = options.candidate ?? [demoSkill]
  const runtime = options.runtime ?? makeRuntime()
  const root = options.root ?? tempDir(t, 'hg-field-')
  const check1 = { label: 'ascii', purpose: 'standard', prompt: 'order-1', match: 'exact' as const, expected: 'yes' }
  const check2 = { label: 'binary', purpose: 'binary', prompt: 'order-2', match: 'exact' as const, expected: 'yes' }
  const row1: Comparison = {
    caseId: 'case-ascii',
    kind: 'validation',
    source: 'agent',
    check: check1,
  }
  const row2: Comparison = {
    caseId: 'case-binary',
    kind: 'validation',
    source: 'agent',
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

  if (options.userInput) for (const row of [row1, row2]) row.check.inputSource = 'user'
  if (options.separateCriteria) {
    for (const row of [row1, row2]) {
      row.check.scoring = {
        criteria: ['terms', 'layout'].map(id => ({ id, requirement: id, kind: 'text', expected: row === row1 ? 'yes' : 'no' })),
      }
    }
  }

  async function seal(row: Comparison, side: 'candidate' | 'original', output: string, status?: Verdict['status']) {
    if (options.withGrading || options.separateCriteria)
      await prepareGrading(row, { model: runtime.planner, signal: t.signal, receipts: run.executionHistory })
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

  if (options.row1Repeat) {
    const rep1: Comparison = {
      caseId: row1.caseId,
      kind: row1.kind,
      source: row1.source,
      check: structuredClone(row1.check),
    }
    await seal(rep1, 'candidate', options.row1Repeat)
    await seal(rep1, 'original', 'no', 'fail')
    row1.repetitions = [rep1]
  }

  if (options.withGrading || options.separateCriteria) {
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
  assert.equal('decision' in summary, false)
  assert.deepEqual(projectRunOpinions(run).opinions.map(item => [item.id, item.action, item.condition]), [
    ['F-USE', 'use', 'standard ASCII orders'],
    ['F-AVOID', 'avoid', 'binary attachments'],
    ['F-REPLACE-ASCII', 'replace', 'standard ASCII orders'],
    ['F-RETAIN-BINARY', 'retain', 'binary attachments'],
  ])

  assert.equal(validateOpinionRevisionInput(run, {
    author: 'user', supersedes: 'F-USE', basis: 'Cannot overwrite reviewer opinion.',
  }).ok, false)
  const report = run.acceptance!.field!.report!
  report.findings.push({ id: 'REV-1', author: 'reviewer', area: 'reuse', action: 'trial',
    supersedes: 'F-USE', text: 'Narrowing recommendation to trial only.', links: report.findings[0].links })
  assert.equal(validateOpinionRevisionInput(run, {
    author: 'user', rebuts: 'F-AVOID', basis: 'User notes binary attachments are out of scope for this team.',
  }).ok, true)
  run.opinionRevisions = []
  run.opinionRevisions.push({
    id: 'REV-2',
    at: 11,
    author: 'user',
    rebuts: 'F-AVOID',
    basis: 'User notes binary attachments are out of scope for this team.',
    limitations: [],
  })

  const projected = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  const fUse = projected.opinions.find((o) => o.id === 'F-USE')
  const fAvoid = projected.opinions.find((o) => o.id === 'F-AVOID')
  const rev2 = projected.opinions.find((o) => o.id === 'REV-2')
  assert.equal(fUse?.supersededBy, 'REV-1')
  assert.deepEqual(fAvoid?.rebuttedBy, ['REV-2'])
  assert.equal(fAvoid?.text, 'Candidate failed on binary attachment case.')
  assert.equal(rev2?.rebuts, 'F-AVOID')
})

test('an explicit case identity cannot be replaced by position', async (t) => {
  const { run, row1, row2 } = await sealedFieldFixture(t)
  assert.equal(resolveComparisonForRef(run, { caseId: 'case-missing', comparison: 1 }), undefined)
  assert.equal(resolveComparisonForRef(run, { caseId: row2.caseId, comparison: 1 }), undefined)
  assert.equal(resolveComparisonForRef(run, { caseId: row1.caseId })?.row, row1)
  assert.equal(resolveComparisonForRef(run, { comparison: 1 })?.row, row1)

  // Validation rejects missing or mismatched caseId even when positional comparison exists.
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'user',
      basis: 'Non-existent caseId with valid positional comparison',
      evidenceRefs: [{ caseId: 'case-missing', comparison: 1, side: 'candidate' }],
    }).ok,
    false,
  )
  assert.equal(
    validateOpinionRevisionInput(run, {
      author: 'user',
      basis: 'Mismatched caseId and positional comparison',
      evidenceRefs: [{ caseId: row2.caseId, comparison: 1, side: 'candidate' }],
    }).ok,
    false,
  )
})

test('a failed answer supports negative advice alongside the original verdict', async t => {
  const { root, run, runtime } = await sealedFieldFixture(t, { withGrading: true })
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      { id: 'F-AVOID', area: 'reuse', action: 'avoid', text: 'Avoid candidate on order-2.', evidence: ['E2C'] },
      { id: 'F-RETAIN', area: 'replacement', action: 'retain', text: 'Retain baseline on order-2.', evidence: ['E2C', 'E2O'] },
      { id: 'F-VIOL', area: 'batch', assessment: 'violates', text: 'Order-2 candidate answer violated rule.', evidence: ['E2C'] },
    ],
    limitations: [],
  })

  const { opinions } = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  assert.deepEqual(opinions.map(op => op.action ?? op.assessment), ['avoid', 'retain', 'violates'])
  for (const opinion of opinions) {
    assert.equal('validity' in opinion, false)
    assert.ok(opinion.measurements?.some(m => m.comparison === 2 && m.side === 'candidate' && m.status === 'fail'))
  }
})

test('an evidence reference must identify the sealed grading and verdict versions', async t => {
  const { run, row1, row2 } = await sealedFieldFixture(t, { separateCriteria: true })
  const criteria = row1.grading!.version
  const evaluation = row1.candidateVerdict!.version
  assert.ok(evaluation)
  const other = row2.grading!.version
  assert.notEqual(criteria, other)
  const accepted = (criteriaVersion: string, evaluationVersion: string) =>
    validateOpinionRevisionInput(run, {
      author: 'user',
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
  assert.equal(accepted(criteria, evaluation), true)
  assert.equal(accepted(criteria, other), false)
  assert.equal(accepted(other, evaluation), false)
})

test('a whole-answer dispute on an exact check applies to the cited side', async t => {
  const { row1, run, root } = await sealedFieldFixture(t, { withGrading: true })
  const report = bindReport(assemble(run, { root, baseline: [] }), {
    findings: [{ area: 'batch', text: 'Recheck this answer.', evidence: ['E1O'] }], limitations: [],
  })
  const link = report.findings[0].links[0]
  const dispute = { cite: 'E1O', link, execution: link.executionId!, reason: 'Wrong reference.' }
  const status = statusForReview([row1], { disputes: [dispute] })
  assert.equal(row1.originalVerdict?.status, 'fail')
  assert.equal(row1.originalVerdict?.findings, undefined)
  assert.equal(status(row1, 'original'), 'uncertain')
  assert.equal(status(row1, 'candidate'), 'pass')
  assert.equal(disputeState(run, dispute), 'current')
  assert.equal(disputeState(run, { ...dispute, execution: row1.executionIds!.candidate! }), 'historical')
})

test('a failed repeat remains visible beside advice scoped to the first answer', async t => {
  const { root, run, row1, runtime } = await sealedFieldFixture(t, { separateCriteria: true, row1Repeat: 'no' })
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      {
        id: 'F-USE-REP',
        area: 'reuse',
        action: 'use',
        text: 'Use for the first format despite a failed repeat.',
        evidence: ['E1C', 'E1CR1'],
      },
      {
        id: 'F-FIRST-ONLY',
        area: 'replacement',
        action: 'replace',
        condition: 'First-answer behavior only',
        text: 'Candidate beat baseline on the first-answer check.',
        evidence: [{ cite: 'E1C', criterion: 'terms' }, { cite: 'E1O', criterion: 'terms' }],
      },
    ],
    limitations: [],
  })

  assert.equal(row1.candidateVerdict?.status, 'pass')
  assert.equal(row1.repetitions?.[0]?.candidateVerdict?.status, 'fail')
  const proj = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  const citedRep = proj.opinions.find((o) => o.id === 'F-USE-REP')
  assert.equal(citedRep?.action, 'use')
  assert.deepEqual(citedRep.measurements?.map(m => [m.repeat, m.status]), [[undefined, 'pass'], [1, 'fail']])
  const firstOnly = proj.opinions.find((o) => o.id === 'F-FIRST-ONLY')
  assert.equal(firstOnly?.action, 'replace')
  assert.ok(firstOnly?.counterexamples?.some(item => item.repeat === 1 && item.side === 'candidate'))
  assert.ok(firstOnly?.counterexamples?.some(item => item.repeat === 1 && item.sameCase))
})

test('a citation preserves both sides of a fix without making the other version a counterexample', async t => {
  const { root, run, row1, row2 } = await sealedFieldFixture(t, { withGrading: true })
  run.selectionRationale = { revision: 1, candidate: 1, decision: 'adopt', reason: 'Use the candidate.',
    evidenceRefs: [{ executionId: row1.executionIds!.candidate }] }
  run.acceptance!.field!.report = bindReport(assemble(run, { root, baseline: [] }), {
    findings: [
      { area: 'reuse', action: 'use', target: 'candidate', text: 'Use the fix.', evidence: ['E1C', 'E1O'] },
      { area: 'reuse', action: 'use', target: 'baseline', text: 'Use the original.', evidence: ['E2O'] },
      { area: 'replacement', action: 'replace', text: 'Switch.', evidence: ['E1C', 'E1O'] },
      { area: 'replacement', action: 'retain', text: 'Keep.', evidence: ['E2C', 'E2O'] },
      { area: 'replacement', action: 'split', text: 'Both have limits.', evidence: ['E1C'] },
    ],
  })
  const [lead, use, baseline, replace, retain, split] = projectRunOpinions(run).opinions
  assert.deepEqual(lead.measurements?.map(m => m.status), ['pass'])
  assert.deepEqual(use.measurements?.map(m => [m.side, m.status]), [['candidate', 'pass'], ['original', 'fail']])
  for (const op of [lead, use, replace])
    assert.deepEqual(op.counterexamples?.map(m => m.executionId), [row2.executionIds!.candidate])
  for (const op of [baseline, retain])
    assert.deepEqual(op.counterexamples?.map(m => m.executionId), [row1.executionIds!.original])
  assert.deepEqual(split.counterexamples?.map(m => [m.side, m.sameCase]), [['original', undefined], ['candidate', undefined]])
})

test('a later failure is marked beside the affected version without inventing citations or changing the advice', async t => {
  const { run, row2 } = await sealedFieldFixture(t, { withGrading: true })
  const at = Date.now()
  const newer = run.executionHistory!.find(item => item.id === row2.executionIds!.candidate)!
  newer.at = at + 1
  run.selectionRationale = { at, candidate: 1, revision: 1, reason: 'Try the candidate.', decision: 'adopt' }
  run.opinionRevisions = [{ id: 'separate', at, author: 'user',
    target: { kind: 'baseline', side: 'original' }, basis: 'Check the original.', limitations: [] }]
  const before = structuredClone(run.selectionRationale)
  const [lead, separate] = projectRunOpinions(run).opinions
  assert.equal(lead.counterexamples?.find(m => m.executionId === newer.id)?.at, newer.endedAt ?? newer.at)
  assert.equal(lead.text, before.reason)
  assert.equal(lead.decision, 'adopt')
  assert.equal(lead.evidenceRefs, undefined)
  assert.equal(lead.links, undefined)
  assert.ok(lead.counterexamples?.some(item => item.executionId === newer.id))
  assert.ok(!separate.counterexamples?.some(m => m.executionId === newer.id))
  assert.deepEqual(run.selectionRationale, before)
  run.selectionRationale.evidenceRefs = [{ comparison: 1, side: 'candidate' }]
  const different = projectRunOpinions(run).opinions[0]
  assert.equal(different.counterexamples?.find(m => m.executionId === newer.id)?.sameCase, undefined)
  row2.historyOf = run.comparisons![0].caseId
  const linked = projectRunOpinions(run).opinions[0]
  const later = linked.counterexamples?.find(m => m.executionId === newer.id)
  assert.ok(later?.sameCase)
  assert.ok(later.changed?.includes('输入'))
  assert.equal(linked.evidenceRefs!.length, 1)
  run.delivery = { trials: [row2], trialLinks: [{ sample: 1, caseId: run.comparisons![0].caseId!, repetition: 1,
    originalExecutionId: run.comparisons![0].executionIds!.candidate, reinstallExecutionId: newer.id,
    status: 'fail', origin: 'fresh' }] }
  const installed = projectRunOpinions(run).opinions[0].counterexamples?.find(m => m.installation)
  assert.ok(installed?.sameCase)
  assert.deepEqual(installed.installation, { attempt: 1, sample: 1 })
  run.selectionRationale.decision = 'keep'
  assert.ok(!projectRunOpinions(run).opinions[0].counterexamples?.some(m => m.installation))
})

test('a selection cannot turn a reused answer into a new pair', async t => {
  const { run, row1 } = await sealedFieldFixture(t, { withGrading: true })
  run.selectionRationale = { candidate: 1, revision: 1, reason: 'For the first case.', decision: 'adopt',
    evidenceRefs: [{ comparison: 1 }] }
  assert.equal(projectRunOpinions(run).opinions[0].decision, 'adopt')
  const original = run.executionHistory!.find(t => t.id === row1.executionIds!.original)!
  original.status = 'reused'
  original.reusedFrom = { runId: 'parent', id: 'old-answer' }
  const current = projectRunOpinions(run)
  assert.match(current.opinions[0].notices?.join(' ') ?? '', /沿用既有答卷/)
  assert.equal(current.opinions[0].decision, 'adopt')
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
  const makeUnchangedRun = (id: string, decision?: 'keep'): Run => ({
    id,
    projectId: 'proj-unchanged',
    title: 'Unchanged Baseline Run',
    goal: 'Evaluate baseline behavior',
    mode: 'offline',
    stage: 'unchanged',
    policy: decision ? 'specified' : 'trial',
    ...(decision && { selectionRationale: { decision, revision: 1, candidate: 0, reason: 'Retain original.' } }),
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
  return { records, makeUnchangedRun, postOpinion, app }
}

test('reports preserve the archive and show separate opinions and their updates', async t => {
  const { records, postOpinion, app } = opinionApi(t)
  const { run, root } = await sealedFieldFixture(t, { root: records.environmentRoot, withGrading: true })
  const snapshot = assemble(run, { root, baseline: [] })
  const finding = { id: 'initial', area: 'replacement', action: 'replace', condition: 'initial scope',
    text: 'Check the first pair.', evidence: ['E1C', 'E1O'] }
  assert.throws(() => bindReport(snapshot, { findings: [{ ...finding, supersedes: 'unknown' }], limitations: [] }), /意见编号/)
  run.acceptance!.field!.report = bindReport(snapshot, { findings: [finding], limitations: [] })
  const initial = fieldSummary(run, snapshot)
  assert.equal('decision' in initial, false)
  const archive = Buffer.from('original archive')
  const archiveSha256 = createHash('sha256').update(archive).digest('hex')
  Object.assign(run, { conclusion: initial.conclusion, assessment: initial.assessment,
    limitations: initial.limitations, delivery: { status: 'ready', archiveSha256, assessment: initial } })
  records.put(run, archive)
  const correction = { audience: 'shared', supersedes: 'initial',
    condition: 'new scope', basis: 'Same direction, narrower use.', limitations: ['new caution'], evidenceRefs: [{ comparison: 1 }] }
  for (const author of ['reviewer', 'planner', 'service', 'user', undefined])
    assert.equal((await postOpinion(run.id, { ...correction, author })).statusCode, 400)
  const own = await postOpinion(run.id, { ...correction, supersedes: undefined, rebuts: 'initial' })
  assert.equal(own.statusCode, 200, own.body.slice(0, 300))
  const retryable = { ...correction, supersedes: own.json().revision.id, operationId: 'c0a97d98-4a39-4810-8171-ff9d4eba7929' }
  const corrected = await postOpinion(run.id, retryable)
  assert.equal(corrected.statusCode, 200, corrected.body.slice(0, 300))
  const replay = await postOpinion(run.id, retryable)
  assert.equal(replay.statusCode, 200)
  assert.deepEqual(replay.json().revision, corrected.json().revision)
  assert.equal(replay.json().run.opinionOperationDigests, undefined)
  assert.equal(replay.json().run.opinions.filter((op: { author: string }) => op.author === 'user').length, 2)
  assert.equal((await postOpinion(run.id, { ...retryable, basis: 'different' })).statusCode, 409)
  assert.equal((await postOpinion(run.id, { ...correction, supersedes: own.json().revision.id })).statusCode, 400)
  const url = '/api/customization/runs/' + run.id + '/download?format=report'
  const report = (await app.inject(url)).json()
  const current = corrected.json().run
  for (const view of [current, report]) {
    assert.equal('decision' in view, false)
    assert.deepEqual(view.opinions.find((op: { id: string }) => op.id === 'initial').rebuttedBy, [own.json().revision.id])
    assert.equal(view.opinions.at(-2).supersededBy, corrected.json().revision.id)
    assert.equal(view.opinions.at(-1).author, 'user')
    assert.equal(view.opinions[0].condition, 'initial scope')
    assert.doesNotMatch(view.conclusion, /new scope/)
    assert.ok(view.opinions.at(-1).limitations.includes('new caution'))
  }
  assert.equal(report.selectedAttempt, 1)
  assert.equal(report.archiveSha256, archiveSha256)
  assert.equal(current.delivery.assessment.conclusion, initial.conclusion)
  assert.equal(report.evaluation.passed, 1)
  assert.equal(report.evaluation.failed, 1)
  const another = { author: 'user', audience: 'shared', basis: '  Second format.  ', condition: 'second format' }
  const other = await postOpinion(run.id, { ...another, evidenceRefs: [{ comparison: 2, side: 'candidate' }] })
  assert.equal(other.statusCode, 200)
  assert.ok(other.json().run.opinions.at(-1).counterexamples.some((m: { status: string }) => m.status === 'fail'))
  const unresolved = (await app.inject(url)).json()
  assert.equal('choices' in unresolved, false)
  assert.equal(unresolved.opinions.at(-1).text, another.basis)
  assert.equal(unresolved.opinions.at(-1).action, undefined)
  assert.equal(unresolved.archiveSha256, archiveSha256)
  assert.equal(records.get(run.id)!.acceptance!.field!.report!.findings[0].action, 'replace')
})

test('comments keep cited answers separate from the reviewer and appear in the personal report', async t => {
  const { records, postOpinion, app } = opinionApi(t)
  const { run, root } = await sealedFieldFixture(t, { root: records.environmentRoot, withGrading: true })
  const snapshot = assemble(run, { root, baseline: [] })
  const report = run.acceptance!.field!.report = bindReport(snapshot, { findings: [], limitations: [] })
  const summary = fieldSummary(run, snapshot)
  const archive = Buffer.from('current batch')
  run.delivery = { status: 'ready', archiveSha256: createHash('sha256').update(archive).digest('hex'), assessment: summary }
  records.put(run, archive)
  const opinion = { author: 'user', basis: 'Judge each delivered answer.' }
  assert.equal((await postOpinion(run.id, opinion)).statusCode, 200)
  const response = await postOpinion(run.id, { ...opinion,
    evidenceRefs: [{ comparison: 1, side: 'candidate' }, { comparison: 2, side: 'candidate' }] })
  assert.equal(response.statusCode, 200, response.body.slice(0, 300))
  const { revision, run: visible } = response.json()
  assert.deepEqual(visible.opinions.at(-1).measurements.map((item: { status: string }) => item.status), ['pass', 'fail'])
  assert.ok(visible.opinions.at(-1).counterexamples.some((m: { status: string }) => m.status === 'fail'))
  const correction = await postOpinion(run.id, { ...opinion, audience: 'private', supersedes: revision.id,
    basis: 'private caution', evidenceRefs: [{ comparison: 1, side: 'candidate' }] })
  assert.equal(correction.statusCode, 200)
  assert.equal(correction.json().run.delivery.assessment.passed, 1)
  const download = await app.inject('/api/customization/runs/' + run.id + '/download?format=report')
  assert.match(download.body, /private caution/)
  assert.doesNotMatch(JSON.stringify(deliverySnapshot(records.get(run.id)!, makeRuntime(), records)), /private caution|Judge each delivered answer/)
  assert.equal(download.json().passed, 1)
  assert.deepEqual(report.findings, [])
})

test('joint advice and grouped answers preserve the cited criterion, grading version and side', async t => {
  const { records, postOpinion, app } = opinionApi(t)
  const { run, root, row1 } = await sealedFieldFixture(t, { root: records.environmentRoot, separateCriteria: true })
  const snapshot = assemble(run, { root, baseline: [] })
  const report = run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      { id: 'both', area: 'batch', assessment: 'meets', text: 'Both ready.', evidence: ['E1C', 'E2C'] },
      { id: 'joint', area: 'reuse', action: 'use', text: 'Both formats.', evidence: ['E1C', 'E2C'] },
      { id: 'layout', area: 'reuse', action: 'use', text: 'Layout only.', evidence: [{ cite: 'E1C', criterion: 'layout' }] },
    ], limitations: [],
  })
  const initial = fieldSummary(run, snapshot)
  run.assessment = initial.assessment
  const archive = Buffer.from('opinion-fixture')
  run.delivery = { status: 'ready', archiveSha256: createHash('sha256').update(archive).digest('hex'), assessment: initial }
  records.put(run, archive)
  const url = '/api/customization/runs/' + run.id
  const ref = { executionId: row1.executionIds!.original, criterion: 'terms' }
  const submit = (citation: object) => postOpinion(run.id, { author: 'user', basis: 'Check terms.', evidenceRefs: [citation] })
  assert.equal((await submit({ ...ref, criterion: 'other' })).statusCode, 400)
  const grouped = await postOpinion(run.id, {
    author: 'user', basis: 'Check these answers individually.',
    evidenceRefs: [{ comparison: 1, side: 'candidate' }, { comparison: 2, side: 'candidate' }],
  })
  assert.equal(grouped.statusCode, 200, grouped.body.slice(0, 300))
  const response = await submit(ref)
  assert.equal(response.statusCode, 200, response.body.slice(0, 300))
  const { revision, run: view } = response.json()
  assert.equal(revision.evidenceRefs[0].criteriaVersion, row1.grading!.version)
  assert.equal(revision.evidenceRefs[0].side, 'original')
  const opinion = (id: string) => (view as Run).opinions!.find(op => op.id === id)!
  assert.equal(view.comparisons![0].originalVerdict!.status, 'fail')
  assert.equal(opinion(revision.id).measurements?.[0].criterion, 'terms')
  for (const id of ['both', 'joint', grouped.json().revision.id])
    assert.deepEqual(opinion(id).measurements?.map(v => v.comparison), [1, 2])
  const downloaded = (await app.inject(url + '/download?format=report')).json()
  assert.deepEqual(downloaded.opinions.find((op: { id: string }) => op.id === 'both').measurements, opinion('both').measurements)
  const damaged = records.get(run.id)!
  damaged.comparisons![0].candidate!.output = 'unverified change'
  const projected = projectRunOpinions(damaged, records).opinions
  const checked = (id: string) => projected.find(op => op.id === id)!
  assert.equal(checked(revision.id).measurements?.[0].criterion, 'terms')
  for (const id of ['both', 'joint', grouped.json().revision.id]) {
    assert.deepEqual(checked(id).measurements?.map(m => m.comparison), [2])
    assert.match(checked(id).notices?.join(' ') ?? '', /#1 候选版首答.*封存答卷待核实/)
  }

  const link = report.findings[0].links[0]
  assert.equal((await submit({ observation: link.observation, criteriaVersion: run.comparisons![1].grading!.version })).statusCode, 400)
  assert.equal((await submit({ observation: link.observation, criterion: 'terms' })).json()
    .revision.evidenceRefs[0].criteriaVersion, link.criteriaVersion)
})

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
    const res = await postOpinion(keepRun.id, { author: 'user', basis: 'Audit', ...invalid })
    assert.equal(res.statusCode, 400, JSON.stringify(invalid))
  }
  const validKeepNote = await postOpinion(keepRun.id, {
    author: 'user',
    basis: 'Baseline output verified for internal audit.',
    evidenceRefs: [{ caseId: 'case-base-1', comparison: 1, side: 'original', executionId: 'exec-base-1' }],
    originalRefs: [{ kind: 'material', id: 'goal' }],
  })
  assert.equal(validKeepNote.statusCode, 200, validKeepNote.body)
  const keepBody = validKeepNote.json()
  assert.equal(keepBody.run.stage, 'unchanged')
  assert.equal(keepBody.run.opinions[0].decision, 'keep')
  assert.equal(keepBody.run.opinions.at(-1).author, 'user')

  const validTrialNote = await postOpinion(trialRun.id, {
    author: 'user',
    basis: 'Observation note on trial-only unchanged run.',
    evidenceRefs: [{ caseId: 'case-base-1', comparison: 1, side: 'original', executionId: 'exec-base-1' }],
  })
  assert.equal(validTrialNote.statusCode, 200, validTrialNote.body)
  const trialBody = validTrialNote.json()
  assert.equal(trialBody.run.stage, 'unchanged')
  assert.equal(trialBody.run.opinions[0].decision, undefined)
})

test('revoked original references are no longer offered but the signed wording is kept', async t => {
  const { records, makeUnchangedRun, postOpinion, app } = opinionApi(t)
  const run = makeUnchangedRun('changing-original', 'keep')
  run.trialId = 'main'
  run.trial = 'Prior order'
  run.materialGroups = [{ id: 'development-inputs', label: 'Case inputs', purpose: 'development',
    mandatory: true, allowOutboundSearch: false, allowDistribution: false, caseCount: 1 }]
  records.put(run)
  const opinion = { author: 'user', basis: 'Review these inputs.',
    originalRefs: [{ kind: 'case', id: 'main' }, { kind: 'material', id: 'trial', label: 'withdrawn-original' }] }
  const response = await postOpinion(run.id, opinion)
  assert.equal(response.statusCode, 200, response.body.slice(0, 250))
  assert.deepEqual(response.json().run.opinions.at(-1).originalRefs, opinion.originalRefs)
  const saved = records.get(run.id)!
  saved.materialGroups![0].revokedAt = Date.now()
  records.put(saved)
  const view = (await app.inject('/api/customization/runs/' + run.id)).json()
  const op = view.opinions.at(-1)
  assert.equal(op.text, opinion.basis)
  assert.equal(op.originalRefs, undefined)
  assert.match(op.notices.join(' '), /原件当前不可访问/)
  assert.doesNotMatch(JSON.stringify(view), /withdrawn-original/)
  assert.equal((await postOpinion(run.id, opinion)).statusCode, 400)
  assert.deepEqual(records.get(run.id)!.opinionRevisions![0].originalRefs, opinion.originalRefs)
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
      basis: 'Cross-side observation + executionId mix',
      evidenceRefs: [{ ...candLink, observation: origLink.observation }],
    },
    {
      author: 'user',
      basis: 'Wrong side with candidate executionId and no caseId',
      evidenceRefs: [{ side: 'original', executionId: candLink.executionId }],
    },
    {
      author: 'user',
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
    policy: 'independent' as const,
    selectionRationale: { at: 1, decision: 'keep' as const, candidate: 1, revision: 1, reason: '保留起始版' },
    stage: 'ready' as const,
    skills: [demoSkill],
    selectedAttempt: 1,
    delivery: { status: 'ready' as const, archiveSha256: seqSha },
  })
  const seqA = makeSeqRun('seq-order-a')
  const seqB = makeSeqRun('seq-order-b')
  records.put(seqA, seqArchive)
  records.put(seqB, seqArchive)
  const userSel = { basis: '暂时没有建议' }
  const observation = { basis: '缺少第二版实测' }
  const a1 = await postOpinion(seqA.id, observation)
  const a2 = await postOpinion(seqA.id, userSel)
  const b1 = await postOpinion(seqB.id, userSel)
  const b2 = await postOpinion(seqB.id, observation)
  for (const response of [a1, a2, b1, b2]) {
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().run.opinions[0].decision, 'keep')
    assert.equal(response.json().revision.author, 'user')
  }

  // A rebuttal can state the user's own preference.
  const firstOpId = a1.json().revision.id
  const rebutWithDecision = await postOpinion(seqA.id, {
    author: 'user',
    rebuts: firstOpId,
    basis: 'Rebuttal cannot override decision',
  })
  assert.equal(rebutWithDecision.statusCode, 200)
  assert.equal(rebutWithDecision.json().run.opinions.at(-1).rebuts, firstOpId)
  assert.equal(rebutWithDecision.json().run.opinions[0].author, 'planner')
})

test('a dispute follows the cited side, repeat and individual check in the snapshot and report', async t => {
  const { records, app } = opinionApi(t)
  const { run, root, runtime, row1 } = await sealedFieldFixture(t, {
    root: records.environmentRoot, separateCriteria: true, row1Repeat: 'yes',
  })
  row1.review = reviewedCriteria(row1, ['terms', 'layout'])
  run.acceptance!.status = 'running'
  await fieldSession({
    run, environmentRoot: root, baseline: [], log() {},
    request: { model: runtime.planner, signal: t.signal },
    session: async session => {
      const submit = session.tools.find(tool => tool.name === 'submit_assessment')!
      const findings = [
        { area: 'replacement', action: 'replace', text: 'Layout was correct.', evidence: ['E1C', 'E1O', 'E1CR1'] },
        { area: 'batch', text: 'Check the second answer.', evidence: ['E2C', 'E2O'] },
        { id: 'local', area: 'batch', text: 'Layout only.', evidence: [{ cite: 'E2O', criterion: 'layout' }] },
      ]
      const disputes = [
        { cite: 'E1O', criterion: 'terms', reason: 'Independent layout failure remains.' },
        { cite: 'E1CR1', reason: 'Repeat only.' },
        { cite: 'E2C', criterion: 'terms', reason: 'Terms only.' },
        { cite: 'E2C', criterion: 'layout', reason: 'Layout only.' },
        { cite: 'E2O', reason: 'Whole answer.' },
      ]
      const args = { findings, limitations: [], disputes }
      const bad = await submit.execute({ ...args, disputes: [{ ...disputes[0], criterion: 'missing' }] }) as { error: string }
      assert.match(bad.error, /criterion/)
      const whole = await submit.execute({ ...args, findings: [
        ...findings,
        { area: 'batch', assessment: 'meets', text: 'Pass under review.', evidence: ['E2C'] },
        { area: 'replacement', action: 'replace', text: 'Both.', evidence: ['E2C', 'E2O'] },
      ] })
      assert.partialDeepStrictEqual(whole, { saved: true, disputes: disputes.length })
    },
  }, { execute: async () => assert.fail('unexpected runner execute') })
  const saved = run.acceptance!.field!.report!
  // Even when public summaries omit multiple IDs on the same answer, each
  // private reference remains tied to its actual criterion and receipt.
  for (const dispute of saved.disputes!) delete dispute.criterion
  const summary = summarizeField(run, root, [])
  assert.equal(summary.assessment.observations?.selected.repeats.unverified, 1)
  assert.deepEqual(saved.coverage.measured, { candidate: [1], original: [1] })
  assert.deepEqual(summary.assessment.checks, { fixed: 1, regressed: 0, unchanged: 0, unknown: 1 })
  run.assessment = summary.assessment
  const alias = consoleSnapshot({ ...run, attempts: [{
    reason: 'review', skills: run.skills!, changes: [], comparisons: structuredClone(run.comparisons),
  }] }, runtime).attempts![0].comparisons!
  assert.equal(alias[0].originalVerdict?.disputed, undefined)
  assert.equal(alias[0].repetitions?.[0].candidateVerdict?.disputed, true)
  assert.equal(alias[1].candidateVerdict?.disputed, true)
  const archive = Buffer.from('field-disputes')
  run.delivery = { status: 'ready', archiveSha256: createHash('sha256').update(archive).digest('hex'), assessment: summary }
  records.put(run, archive)
  const url = '/api/customization/runs/' + run.id
  const response = await app.inject(url)
  assert.equal(response.statusCode, 200, response.body.slice(0, 300))
  const view = response.json() as Run
  const current = view.acceptance!.field!.report!
  assert.deepEqual(current.disputes!.map(d => [d.criterion, d.state]), [
    ['terms', 'current'], [undefined, 'current'], ['terms', 'current'], ['layout', 'current'], [undefined, 'current'],
  ])
  assert.equal(current.findings.find(f => f.id === 'local')?.withheld, undefined)
  const [first, second] = view.comparisons!
  assert.equal(first.originalVerdict?.disputed, undefined)
  assert.equal(first.originalVerdict?.findings?.find(f => f.id === 'terms')?.disputed, true)
  assert.equal(first.repetitions?.[0]?.candidateVerdict?.disputed, true)
  assert.equal(second.originalVerdict?.disputed, true)
  assert.equal(second.candidateVerdict?.disputed, true)
  assert.deepEqual(second.candidateVerdict?.findings?.map(f => f.disputed), [true, true])
  assert.deepEqual(current.coverage.measured, { candidate: [1], original: [1] })
  assert.equal(view.assessment?.observations?.selected.first.unverified, 1)
  assert.equal(view.assessment?.observations?.baseline?.first.unverified, 1)
  assert.deepEqual(view.evidenceReport?.pairedCases, [1])
  assert.equal(view.evidenceReport?.repeats?.unverified, 1)
  const downloaded = (await app.inject(url + '/download?format=report')).json()
  assert.deepEqual(downloaded.disputes, current.disputes)
  assert.deepEqual(downloaded.evidenceReport.items, view.evidenceReport?.items)
  assert.deepEqual(downloaded.evidenceReport.pairedCases, [1])
  assert.deepEqual(downloaded.evidenceReport.coverage.measured, current.coverage.measured)
  assert.deepEqual(records.get(run.id)?.acceptance?.field?.report?.coverage, saved.coverage)
})

test('a registered condition keeps its proof when another check is disputed', async t => {
  const { records, app } = opinionApi(t)
  const { run, root, runtime, row1, row2 } = await sealedFieldFixture(t, { root: records.environmentRoot })
  // This is a real local identifier in the stored findings, not a whole-answer alias.
  row1.candidateVerdict!.findings = [
    { id: 'main', requirement: 'required', status: 'pass', reason: 'checked' },
    { id: '@result', requirement: 'optional', status: 'uncertain', outcome: 'not_applicable', reason: 'omitted' },
  ]
  const space = run.acceptance!
  space.status = 'running'
  space.conditions = ['terms', 'layout'].map((requirement, i) => ({
    id: 'C' + (i + 1), kind: 'behavior', status: 'missing', method: 'check', description: 'translation', requirement,
  }))
  const covers = space.conditions.map(conditionTitle)
  space.cases.push({ id: 'T1', purpose: row2.check.purpose, conditionIds: space.conditions.map(c => c.id), draft: {}, comparison: 2 })
  row2.review = reviewedCriteria(row2, covers)
  row2.check.scoring = { criteria: covers.map((requirement, i) => ({
    id: space.conditions[i].requirement, kind: 'text', requirement, expected: 'no',
  })) }
  const context = { model: runtime.planner, signal: t.signal, receipts: run.executionHistory }
  row2.grading = await prepareGrading(row2, context)
  const [original, candidate] = await evaluateAnswers(row2, ['original', 'candidate'], context)
  row2.candidateVerdict = candidate
  row2.originalVerdict = original
  await fieldSession({
    run, environmentRoot: root, baseline: [], log() {}, request: context,
    session: async session => {
      const submit = session.tools.find(tool => tool.name === 'submit_assessment')!
      assert.partialDeepStrictEqual(await submit.execute({
        findings: [{ area: 'batch', text: 'Check these answers.', evidence: ['E1C', 'E2C'] }],
        limitations: [], disputes: [
          { cite: 'E1C', criterion: '@result', reason: 'Optional note.' },
          { cite: 'E2C', criterion: 'terms', reason: 'The expected terminology changed.' },
        ],
        results: space.conditions.map(c => ({ id: c.id, status: 'passed', reason: 'Checked the submitted answer.' })),
      }), { saved: true })
    },
  }, { execute: async () => assert.fail('unexpected runner execute') })
  const summary = summarizeField(run, root, [])
  run.assessment = summary.assessment
  const inspect = (view: Run) => {
    assert.equal(view.acceptance?.field?.report?.disputes?.[0].ungraded, true)
    assert.equal(view.comparisons![0].candidateVerdict?.disputed, undefined)
    assert.equal(view.evidenceReport?.items?.[0].status, 'pass')
    assert.deepEqual(view.coverage?.map(c => c.status), ['unverified', 'passed'])
    assert.deepEqual(view.acceptance?.conditions.map(c => c.status), ['unverified', 'passed'])
    assert.deepEqual(view.evidenceReport?.claims.map(c => c.status), ['unverified', 'passed'])
    assert.deepEqual(space.conditions.map(c => c.status), ['passed', 'passed'])
  }
  inspect(consoleSnapshot(run, runtime) as Run)
  const archive = Buffer.from('registered')
  run.delivery = { status: 'ready', archiveSha256: createHash('sha256').update(archive).digest('hex'), assessment: summary }
  records.put(run, archive)
  const response = await app.inject('/api/customization/runs/' + run.id)
  assert.equal(response.statusCode, 200, response.body.slice(0, 220))
  inspect(response.json())
})

test('disputes and limitations reach users through snapshots and downloaded reports', async (t) => {
  const { root, run, runtime } = await sealedFieldFixture(t, { withGrading: true, userInput: true })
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
  assert.equal(run.acceptance?.field?.report?.disputes?.[0]?.criterion, undefined)
  assert.equal(run.acceptance?.field?.report?.disputes?.[0]?.scope, 'answer')
  assert.equal(run.acceptance?.field?.report?.disputes?.[0]?.reason, cleanDisputeReason)

  const summary = summarizeField(run, root, [])
  run.assessment = summary.assessment
  run.conclusion = summary.conclusion

  assert.deepEqual(run.acceptance.field!.report!.coverage.measured, {
    candidate: [1], original: [1, 2],
  })
  assert.equal(summary.assessment.paired, 1)
  assert.equal(summary.assessment.losses, 0)
  assert.equal(summary.assessment.observations?.selected.first.unverified, 1)
  assert.equal(summary.assessment.observations?.baseline?.first.passed, 1)
  assert.partialDeepStrictEqual(evidenceReport(run)?.items?.[1], {
    status: 'uncertain', recorded: 'fail', disputed: true, paired: false,
  })

  // Add a secret-bearing stored dispute alongside the clean one to verify credential hygiene across all surfaces.
  const secretReason = `Leaked key ${runtime.planner.apiKey} must never surface`
  run.acceptance!.field!.report!.findings[1].links[0].criterion = secretReason
  run.acceptance!.field!.report!.disputes!.push({
    link: { comparison: 2, side: 'original', observation: 'obs-secret-test' },
    cite: 'E2O',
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
    assert.equal(disputes[0].criterion, undefined, label)
    assert.equal(disputes[0].scope, 'answer', label)
    assert.equal(disputes[0].state, 'current', label)
    assert.equal(disputes[0].reason, cleanDisputeReason, label)
    assert.equal(disputes[1].reason, undefined, `${label}: secret-bearing dispute reason must be stripped`)
    assert.doesNotMatch(rawPayload, new RegExp(runtime.planner.apiKey), label)
  }

  // field.report.limitations (custom limitation + dispute notice) flow consistently everywhere.
  const disputeNotice = '验收者对第 2 题保留判分分歧。原判留存，依赖争议项的结论暂缓确认。'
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
  const freshCheck = {
    label: 'different',
    purpose: 'check another input',
    prompt: 'brand-new-input',
    expected: 'yes',
    match: 'exact' as const,
  }
  const devRow: Comparison = { caseId: 'c-dev', kind: 'development', source: 'user', check: sharedCheck }
  const overlapVal: Comparison = {
    caseId: 'c-val-dup',
    kind: 'validation',
    source: 'user',
    check: { ...sharedCheck, label: 'val-dup' },
  }
  const freshVal: Comparison = { caseId: 'c-val-fresh', kind: 'validation', source: 'user', check: freshCheck }
  const run: Run = {
    id: 'overlap-run',
    projectId: 'overlap-proj',
    title: 'Overlap Check',
    goal: 'Handle varied inputs',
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
    await prepareGrading(row, { model: runtime.planner, signal: t.signal })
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
        reason: 'checked', version: row.grading!.version,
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
  assert.equal(freshEntry?.source, 'exploration')

  run.acceptance!.field!.report = bindReport(snap, {
    findings: [{ area: 'batch', text: 'Checked.', evidence: ['E2C', 'E3C'] }],
    limitations: [],
  })
  assert.deepEqual(run.acceptance!.field!.report.coverage.measured?.candidate, [1, 2, 3])

  const evReport = evidenceReport(run)!
  const itemOverlap = evReport.items?.find((i) => i.comparison === 2)
  const itemFresh = evReport.items?.find((i) => i.comparison === 3)
  assert.equal(itemOverlap?.bucket, 'regression')
  assert.equal(itemFresh?.bucket, 'validation')
  assert.equal(evReport.validation.passed, 1)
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

  const pairs = [partialFixBothFail, mixedBothFail].flatMap(row => {
    const original = execution(baseRun, runtime, row, 'original', [])
    const candidate = execution(baseRun, runtime, row, 'candidate', [demoSkill])
    row.executionIds = { original: original.id, candidate: candidate.id }
    return [original, candidate].map(ticket => ({ ...ticket, status: 'completed' as const }))
  })
  const summary = experimentSummary({
    ...baseRun,
    comparisons: [freshWithFacts, reusedRow, obsRow, partialFixBothFail, mixedBothFail],
    executionHistory: [tFresh, tRep, tObs, ...pairs],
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

test('the gap report distinguishes missing, unpaired, failed and non-independent measurements', () => {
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
  const report = {
    version: 2 as const, revision: 'rev-1', findings: [], limitations: [],
    coverage: { cases: 2, inputs: 2, repeats: 0, pairs: 0, exceptions: [],
      measured: { candidate: [] as number[], original: [] }, pairedCases: [] as number[],
      daily: { candidate: [] as number[], original: [] } },
  }
  assert.match(dailyLimitations(report, makeDailyRun([otherRow])).join(' '), /尚未按原话实测/)
  assert.match(dailyLimitations(report, makeDailyRun([dailyRow('development', true)])).join(' '), /没有判定明确/)
  report.coverage.measured.candidate = [1]
  assert.match(dailyLimitations(report, makeDailyRun([dailyRow('validation', false)])).join(' '), /未取得通过/)
  report.coverage.daily.candidate = [1]
  assert.match(dailyLimitations(report, makeDailyRun([dailyRow('validation', true, false)])).join(' '), /缺少可比/)
  report.coverage.pairedCases = [1]
  assert.deepEqual(dailyLimitations(report, makeDailyRun([dailyRow('validation', true)])), [])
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
  run.conclusion = summary.conclusion
  run.limitations = summary.limitations
  records.put(run, Buffer.from('unverified-offline-zip'))

  const view = consoleSnapshot(run, runtime, records)
  const field = view.acceptance && 'field' in view.acceptance ? view.acceptance.field?.report : undefined
  assert.equal(view.opinions?.find((o) => o.id === 'F-1')?.withheld, undefined)
  assert.equal(field?.findings[0]?.withheld, undefined)
  assert.equal(field?.findings[0].action, 'replace')
  assert.equal(view.downloadUrl, undefined)
  assert.ok(view.limitations?.some((l) => l.includes('尚未全部核实')))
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
    findings: [
      { id: 'F-REUSE', area: 'reuse', action: 'use', text: 'Same deployment still passed order-1.', evidence: ['E1C'] },
      { id: 'F-SWITCH', area: 'replacement', action: 'replace', text: 'Claimed switch improvement text stays readable.',
        evidence: ['E1C', 'E1O'] },
      { id: 'preference', area: 'replacement', action: 'replace', text: 'I prefer the candidate label.' },
    ],
    limitations: [],
  })
  const proj = projectRunOpinions(run, undefined, runtime, { reader: 'user' })
  const byId = new Map(proj.opinions.map((o) => [o.id, o]))
  assert.match(byId.get('F-SWITCH')?.notices?.join(' ') ?? '', /实际部署相同/)
  assert.equal(byId.get('F-SWITCH')?.text, 'Claimed switch improvement text stays readable.')
  assert.equal(byId.get('F-REUSE')?.withheld, undefined)
  assert.equal(byId.get('preference')?.withheld, undefined)
  assert.ok(byId.get('preference')?.notices?.some(note => note.includes('实际部署相同')))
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
    restored: true,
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
  }

  assert.equal((await app.inject('/api/customization/runs/ready-blocked/download')).statusCode, 409)
  const reportRes = await app.inject('/api/customization/runs/ready-blocked/download?format=report')
  assert.equal(reportRes.statusCode, 200, reportRes.body)
  assert.equal(reportRes.json().operationPermissions.selfDownload.allowed, false)
  assert.equal(reportRes.json().operationPermissions.isolatedUse.allowed, true)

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
      },
    },
  ]
  for (const variant of variants) {
    records.put(variant, variant.id === 'archived-snap' ? archive : undefined)
    const p = computeOperationPermissions(variant, records)
    assert.equal(p.reportDownload.allowed, true, variant.id)
    const res = await app.inject(`/api/customization/runs/${variant.id}/download?format=report`)
    assert.equal(res.statusCode, 200, `${variant.id}: ${res.body}`)
    assert.equal(res.json().runId, variant.id)
  }
})

test('private user comments cannot silently replace a shared decision', async (t) => {
  const records = new Records(':memory:')
  const runtime = makeRuntime()
  const flow = new Workflow(runtime, records, makeEngines())
  const app = api(flow)
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
  })
  const run: Run = {
    id: 'audience', conclusion: 'Initial recommendation', stage: 'unchanged', versionKind: 'baseline',
    trialId: 'sample', trialMandatory: false, trialMode: 'observe', trialSide: 'original', trialRepeats: 0,
    recommendationRequest: 'optional', stopReason: 'No supplied grading rule.',
    selectionRationale: { revision: 1, candidate: 0, reason: 'Original opinion', decision: 'keep' },
    mode: 'offline', actor: 'fixture', planner: 'fixture', harnessVersion: '1.0.0',
    title: 'Feedback', goal: 'Evaluate', createdAt: 1, updatedAt: 2, activities: [],
  }
  records.put(run)
  const url = '/api/customization/runs/' + run.id
  const submit = (payload: object) => app.inject({ url: url + '/opinions', method: 'POST', payload })
  for (const author of ['planner', 'reviewer', 'service']) {
    assert.equal((await submit({ author, basis: 'Cannot sign for other authors' })).statusCode, 400)
  }
  assert.equal((await submit({ basis: 'Cannot correct another author', supersedes: 'lead-selection' })).statusCode, 400)
  const response = await submit({
    rebuts: 'lead-selection',
    basis: 'Owner only observation', limitations: ['Owner only condition'],
  })
  assert.equal(response.statusCode, 200)
  const { revision, run: visible } = response.json()
  assert.equal(revision.audience, 'private')
  assert.equal(revision.author, 'user')
  assert.ok(visible.opinions.some((op: { id: string }) => op.id === revision.id))
  assert.equal((await submit({ audience: 'shared', basis: 'Change visibility', supersedes: revision.id })).statusCode, 400)
  assert.equal(visible.opinions[0].decision, 'keep')
  assert.match(visible.conclusion, /Initial recommendation/)
  assert.deepEqual(visible.opinions[0].rebuttedBy, [revision.id])
  assert.equal((await submit({ author: 'user', basis: 'rebuttal', audience: 'shared', rebuts: revision.id })).statusCode, 400)
  assert.equal((await submit({ author: 'user', basis: 'public observation', audience: 'shared' })).statusCode, 200)
  const report = await app.inject(url + '/download?format=report')
  assert.equal(report.statusCode, 200)
  assert.equal(report.json().opinions[0].decision, 'keep')
  assert.equal(report.json().conclusion, 'Initial recommendation')
  assert.deepEqual(report.json().opinions[0].rebuttedBy, [revision.id])
  assert.match(report.body, /public observation/)
  assert.match(report.body, /Owner only/)
  assert.doesNotMatch(JSON.stringify(deliverySnapshot(records.get(run.id)!, runtime, records)), /Owner only/)
  assert.partialDeepStrictEqual(report.json(), {
    trialId: 'sample', trialMandatory: false, trialMode: 'observe', trialSide: 'original', trialRepeats: 0,
    recommendationRequest: 'optional',
  })
  assert.equal(report.json().opinions[0].text, 'Original opinion')
  assert.equal(report.json().opinions[0].authorNote, run.stopReason)
  assert.ok(report.body.includes(revision.id))
  assert.equal((await app.inject({ url: url + '/activate', method: 'POST', payload: { expectedSelection: null } })).statusCode, 409)
  assert.deepEqual(records.selectionReceipts(run.id), [])
})

test('stopping without a target never invents an opinion about the original version', () => {
  const run: Run = {
    id: 'stop', stage: 'unchanged', mode: 'offline', actor: 'fixture', planner: 'fixture', harnessVersion: '1.0.0',
    title: 'Feedback', goal: 'Evaluate', createdAt: 1, updatedAt: 2, activities: [],
    stoppedWithoutTarget: true, baselineId: 'old',
  }
  const runtime = makeRuntime()
  assert.equal(computeOperationPermissions(run).selectForProject.code, 'no_target')
  assert.deepEqual(consoleSnapshot(run, runtime).opinions, [])
  assert.deepEqual(deliverySnapshot(run, runtime).opinions, [])
  assert.equal(validateOpinionRevisionInput(run, { author: 'user', basis: 'No target.', target: { kind: 'candidate', side: 'candidate' } }).ok, false)
})

test('execution-only citations preserve the sealed verdict and separate signed advice from delivery counts', async t => {
  const { records, app, postOpinion } = opinionApi(t)
  const { root, run, row1 } = await sealedFieldFixture(t, { root: records.environmentRoot, withGrading: true, userInput: true })
  const snapshot = assemble(run, { root, baseline: [] })
  run.acceptance!.field!.report = bindReport(snapshot, {
    findings: [
      { id: 'batch', area: 'batch', assessment: 'meets', text: 'Ready for this input.', evidence: ['E1C'] },
      { id: 'replace', area: 'replacement', action: 'replace', text: 'Adopt.', evidence: ['E1C', 'E1O'] },
    ],
    limitations: [],
  })
  const summary = fieldSummary(run, snapshot)
  assert.equal(summary.passed, 1)
  const archive = await deliverBundle([demoSkill], '1.0.0', t.signal, async () => {}, { harness: 'codex' })
  const sha = createHash('sha256').update(archive).digest('hex')
  run.delivery = {
    status: 'ready', archiveSha256: sha, install: 'pass', smoke: 'pass', remove: 'pass',
    report: passingDeliveryReport(sha), assessment: summary,
  }
  run.assessment = summary.assessment
  run.conclusion = summary.conclusion
  records.put(run, archive)
  const decision = await postOpinion(run.id, {
    author: 'user', basis: 'Use this output.', target: { kind: 'candidate' },
    evidenceRefs: [{ executionId: row1.executionIds!.candidate, criteriaVersion: row1.grading!.version }],
  })
  assert.equal(decision.statusCode, 200, decision.body.slice(0, 300))
  const { revision, run: view } = decision.json()
  assert.partialDeepStrictEqual(revision.evidenceRefs[0], {
    comparison: 1, side: 'candidate', criteriaVersion: row1.grading!.version,
    executionId: row1.executionIds!.candidate,
  })
  assert.equal(view.comparisons[0].candidateVerdict.status, 'pass')
  const report = (await app.inject('/api/customization/runs/' + run.id + '/download?format=report')).json()
  assert.equal(report.checked, 2)
  assert.equal(report.passed, 1)
  assert.equal(report.opinions[0].assessment, 'meets')
  assert.equal(report.opinions[1].action, 'replace')
  assert.equal(report.evaluation.passed, 1)
  assert.equal(report.evaluation.failed, 1)
  assert.equal('decision' in report, false)
  assert.deepEqual(records.archive(run.id), Buffer.from(archive))
})
