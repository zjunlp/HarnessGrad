import { publicRef } from './public-trial-fixture.ts'
import { sha256 } from '../src/environments/store.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Comparison, Run } from '../contract.ts'
import { api } from '../src/api.ts'
import { EnvironmentEngine, EnvironmentPending, planEnvironment, runWorkspace } from '../src/environments/index.ts'
import { registeredTask } from './registered-task-fixture.ts'
import { runtimeLock } from '../src/environments/runtime-component.ts'
import { runtimeTree } from '../src/environments/runtime-files.ts'
import { expandedArchive } from '../src/delivery-export.ts'
import { fixedNativeDigest } from '../src/fixed-runtime.ts'
import { installedProject } from '../src/deploy-files.ts'
import { inspectZip } from '../src/deploy.ts'
import { grade } from '../src/checks.ts'
import { example, type Runtime } from '../src/config.ts'
import { bindReport } from '../src/field/advice.ts'
import { assemble } from '../src/field/observations.ts'
import { consoleSnapshot } from '../src/console-snapshot.ts'
import { evaluateAnswers, prepareGrading } from '../src/evaluation/engine.ts'
import { digest, execution } from '../src/execution.ts'
import { runExperiment, type Engines } from '../src/experiment.ts'
import { packageRestriction, summarizeEntries } from '../src/delivery-report.ts'
import { selectionTarget } from '../src/selection-target.ts'
import { deliveryEvidenceStatus } from '../src/delivery-status.ts'
import { beginDelivery, retryDeliverySummary } from '../src/delivery-attempt.ts'
import { installationCase, selectInstallations } from '../src/delivery-scope.ts'
import { launchGovernanceBlocked } from '../src/delivery-launch.ts'
import { resolveDefaultBaseline } from '../src/baseline.ts'
import { deliveryOrigin, deliveryReplay } from '../src/delivery-observations.ts'
import { actorWire } from '../src/harness.ts'
import { licenseKey } from '../src/component-license.ts'
import { sourceComponentDigest } from '../src/components.ts'
import { Records, terminal } from '../src/records.ts'
import { Workflow } from '../src/workflow.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { designTool } from '../src/designer.ts'
import { UnconfirmedArtifacts } from '../src/unconfirmed-artifacts.ts'

const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'offline-fixture' }
const runtime: Runtime = {
  actor: model, planner: model,
  status: {
    actor: model.model, planner: model.model, mode: 'offline', available: true,
    example, harnesses: [{ id: 'codex', versions: ['fixture'] }],
  },
}

async function sample(prompt: string, signal: AbortSignal): Promise<Comparison> {
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { label: prompt, prompt, purpose: 'test', match: 'exact', expected: 'A' },
    original: { output: '?', durationMs: 1, skillRead: null },
    candidate: { output: 'A', durationMs: 1, skillRead: true },
  }
  const ctx = { model, signal }
  row.grading = await prepareGrading(row, ctx)
  return row
}

async function fixture(t: TestContext, path = ':memory:', skill?: Run['skill']) {
  const db = new Records(path)
  t.after(() => db.close())
  const pending: Run = {
    id: 'delivery', goal: 'test', title: 'test', createdAt: 1, updatedAt: 2, activities: [],
    stage: 'paused', phase: 'packaging', mode: 'offline', trialMandatory: true,
    selectionRationale: { decision: 'adopt', revision: 1, candidate: 1, reason: 'Recorded before installation.' },
    installationTrials: [{ caseId: 'case-1' }, { caseId: 'case-2' }],
    trial: 'first', expected: 'A', exact: true, trialId: 'case-1', primaryCaseId: 'case-1', selectedAttempt: 1,
    developmentCases: [{ groupId: 'development-inputs', id: 'case-2', case: { prompt: 'second', expected: 'A', exact: true, mandatory: true } }],
    harness: 'codex', harnessVersion: 'fixture', actor: model.model, planner: model.model,
    actorWireApi: actorWire('codex'), actorThinkingLevel: 'default', plannerThinkingLevel: 'default',
    comparisons: [
      await sample('first', t.signal),
      await sample('second', t.signal),
      { ...await sample('private', t.signal), kind: 'validation' },
    ],
    skills: [skill ?? {
      name: 'demo', summary: 'demo',
      markdown: '---\nname: demo\ndescription: demo\n---\nUse A.\n',
    }],
  }
  pending.skill = pending.skills![0]
  pending.executionHistory = []
  for (const [i, row] of pending.comparisons!.entries()) {
    if (row.kind === 'development') {
      row.publicCase = publicRef(i + 1)
      row.materialGroupId = 'development-inputs'
    }
    row.executionIds = {}
    for (const side of ['original', 'candidate'] as const) {
      const ticket = execution({ ...pending, phase: 'evaluation' }, runtime, row, side,
        side === 'original' ? [] : pending.skills!)
      row.executionIds[side] = ticket.id
      const { durationMs: _elapsed, ...body } = row[side]!
      const { receipt } = await runWorkspace({
        root: db.environmentRoot, projectId: pending.id, operationId: ticket.id,
        attemptId: ticket.id, version: ticket.version, prompt: row.check.prompt,
      }, () => body)
      pending.executionHistory.push({
        ...ticket, receipt, status: 'completed', endedAt: ticket.at + 1, answerDigest: digest(row[side]),
      })
    }
    ;[row.originalVerdict, row.candidateVerdict] = await evaluateAnswers(
      row, ['original', 'candidate'], { model, signal: t.signal, receipts: pending.executionHistory },
    )
  }
  db.put(pending)
  const answers: string[] = []
  const calls = { installs: 0, removes: 0 }
  async function attempt(options: {
    fail?: string; interrupt?: string; install?: boolean; remove?: boolean; pending?: string; late?: string
    executions?: NonNullable<Comparison['candidate']>['executions']
  } = {}, run = db.get(pending.id)!) {
    const controller = new AbortController()
    delete run.error
    const unexpected = (): never => assert.fail('unexpected model or agent call')
    const engines: Engines = {
      designTool: unexpected, designChecks: unexpected, session: unexpected, acceptanceSession: unexpected,
      reviewTask: unexpected, createTask: unexpected, grade,
      actors: { codex: {
        answer: async ({ prompt, skills, [installedProject]: installed }) => {
          assert.ok(installed)
          assert.ok(skills?.length)
          for (const component of skills) {
            const path = join(installed.project, '.agents/skills', component.name, 'SKILL.md')
            assert.equal(readFileSync(path, 'utf8'), component.markdown)
          }
          assert.notEqual(prompt, 'private')
          answers.push(prompt)
          if (options.pending === prompt) throw new EnvironmentPending()
          if (options.late === prompt) controller.abort(new DOMException('Pause', 'PauseError'))
          if (options.interrupt === prompt)
            throw new UnconfirmedArtifacts('中断', { artifacts: { 'report.txt': 'unconfirmed-file' } })
          return { output: prompt === options.fail ? 'B' : 'A', skillRead: true,
            ...(options.executions && { executions: options.executions }) }
        },
        verify: Object.assign(async () => {
          calls.installs++
          if (options.install) throw new Error('未能重装')
        }, {
          verifyRemoved: async () => {
            calls.removes++
            if (options.remove) throw new Error('卸载失败')
          },
        }),
      } },
    }
    await runExperiment(run, undefined, runtime, engines, db, AbortSignal.any([t.signal, controller.signal]))
    return db.get(pending.id)!
  }
  return { db, attempt, answers, calls }
}

test('retrying removal reuses failed and successful business observations without hiding counterevidence', async (t) => {
  const { db, attempt, answers } = await fixture(t)
  const failed = await attempt({ fail: 'second', remove: true })
  assert.equal(failed.stage, 'failed', failed.error)
  assert.equal(failed.delivery?.smoke, 'fail')
  assert.equal(failed.selectionRationale?.decision, 'adopt')
  assert.equal(failed.delivery?.status, 'failed')
  assert.deepEqual(failed.delivery?.counterevidence, [{ attempt: 1, sample: 2, caseId: 'case-2' }])
  assert.match(deliveryEvidenceStatus(failed.delivery)?.reason ?? '', /复测曾未通过/)
  assert.equal(db.archive(failed.id), undefined)
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(answers, ['first', 'second'])
  assert.equal(done.delivery?.smoke, 'fail')
  assert.equal(done.delivery?.trials?.[1]?.candidate?.output, 'B')
  assert.equal(done.delivery?.history?.[0]?.trials?.[1]?.candidate?.output, 'B')
  assert.deepEqual(done.delivery?.reused, [{ sample: 1, from: 1 }, { sample: 2, from: 1 }])
  assert.deepEqual(deliveryReplay(done), {
    requested: 2, recorded: 2, reused: 2, fresh: 0, regraded: 0, reusedGrades: 2, unknown: 0,
    sources: [{ sample: 1, kind: 'reusedGrade', fromAttempt: 1 }, { sample: 2, kind: 'reusedGrade', fromAttempt: 1 }],
  })
  assert.deepEqual(deliveryOrigin(done, 1, 2), { kind: 'fresh' })
  assert.deepEqual(deliveryOrigin(done, 2, 2), { kind: 'reusedGrade', fromAttempt: 1 })
  assert.match(deliveryEvidenceStatus(done.delivery)?.reason ?? '', /复测曾未通过/)
  assert.deepEqual(done.delivery?.counterevidence, failed.delivery?.counterevidence)
  assert.deepEqual(done.assessment?.fulfillment, failed.assessment?.fulfillment)
  const flow = new Workflow(runtime, db, {} as Engines, { deferDispatch: true })
  const app = api(flow)
  try {
    const report = await app.inject('/api/customization/runs/' + done.id + '/download?format=report')
    assert.equal(report.statusCode, 200)
    const { history, trialLinks } = report.json().delivery
    assert.equal(history[0].trials, undefined)
    assert.equal(history[0].trialLinks[1].status, 'fail')
    assert.equal(trialLinks[1].origin, 'reusedGrade')
    assert.equal(history[0].trialLinks[1].reinstallExecutionId, trialLinks[1].reinstallExecutionId)
  } finally {
    await app.close()
    await flow.close()
  }
  const manifest = JSON.parse(strFromU8(unzipSync(db.archive(done.id)!)['manifest.json']))
  // Stable ZIP omits mutable decision/limitations; those belong to the run & delivery report.
  assert.equal(manifest.limitations, undefined)
  const visible = consoleSnapshot(done, runtime, db)
  assert.equal(visible.delivery?.report?.task.status, 'fail')
  assert.equal(visible.delivery?.report?.remove.status, 'pass')
  assert.deepEqual(visible.delivery?.counterevidence, failed.delivery?.counterevidence)
  assert.deepEqual(done.selectionRationale, failed.selectionRationale)
  const historical = done.delivery!.history![0].trials![0]
  historical.check.scoring = { criteria: [], scripts: { 'test.py': 'PRIVATE' } }
  historical.review = { status: 'accept', reason: 'ok', controls: [{ name: 'test', output: 'PRIVATE', expected: {} }] }
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(done, runtime)), /PRIVATE|test\.py/)
})

test('opinions identify installed submissions across retries and recheck the cited originals', async t => {
  const { db, attempt } = await fixture(t)
  const interrupted = await attempt({ remove: true })
  delete interrupted.delivery!.trials![1].candidateVerdict
  db.put(interrupted)
  const done = await attempt()
  const route = '/api/customization/runs/' + done.id
  const flow = new Workflow(runtime, db, {} as Engines, { deferDispatch: true })
  const app = api(flow)
  t.after(async () => { await app.close(); await flow.close() })
  const [first, second] = done.delivery!.trials!.map(row => row.executionIds!.candidate!)
  const submit = (evidenceRefs: object[]) => app.inject({
    method: 'POST', url: route + '/opinions', payload: { basis: 'Installed results', evidenceRefs, audience: 'shared' },
  })
  assert.equal((await submit([{ executionId: first, caseId: 'case-2' }])).statusCode, 400)
  const posted = await submit([{ executionId: first }, { executionId: second }])
  assert.equal(posted.statusCode, 200, posted.body.slice(0, 300))
  const { revision, run } = posted.json()
  const opinion = (view: Run) => view.opinions!.find(item => item.id === revision.id)!
  const submission = (view: Pick<Run, 'executionHistory'>, id: string) =>
    view.executionHistory?.find(ticket => ticket.id === id)?.trialSubmission
  assert.equal(submission(run, first), 'verified')
  assert.equal(submission(run, second), 'verified')
  assert.deepEqual(opinion(run).measurements?.map(m =>
    [m.candidate, m.caseId, m.executionId, m.installation, m.status]), [
    [1, 'case-1', first, { attempt: 1, sample: 1 }, 'pass'],
    [1, 'case-2', second, { attempt: 2, sample: 2 }, 'pass'],
  ])
  assert.deepEqual(opinion((await app.inject(route + '/download?format=report')).json()), opinion(run))

  const mismatched = db.get(done.id)!
  mismatched.delivery!.history![0].trials![0].candidate!.output = 'not the submitted answer'
  const changed = consoleSnapshot(mismatched, runtime, db)
  assert.notEqual(submission(changed, first), 'verified')
  assert.equal(submission(changed, second), 'verified')

  const seal = done.executionHistory!.find(ticket => ticket.id === first)!.receipt!
  rmSync(join(db.environmentRoot, sha256(done.id), 'objects', seal.evidenceDigest))
  assert.equal((await submit([{ executionId: first }])).statusCode, 400)
  const remaining = opinion((await app.inject(route)).json())
  assert.deepEqual(remaining.measurements?.map(m => m.executionId), [second])
  assert.match(remaining.notices?.join(' ') ?? '', /待核实/)
})

test('an interrupted business trial leaves a gap and retry only dispatches missing work', async t => {
  const { db, attempt, answers } = await fixture(t)
  const interrupted = await attempt({ interrupt: 'second' })
  assert.equal(interrupted.stage, 'failed')
  assert.equal(interrupted.delivery?.smoke, 'uncertain')
  assert.equal(interrupted.delivery?.trials?.[1]?.candidate, undefined)
  assert.ok(interrupted.delivery?.business?.cases[1].gap)
  assert.equal(interrupted.executionHistory?.at(-1)?.unconfirmed?.artifacts?.['report.txt'], 'unconfirmed-file')
  assert.doesNotMatch(JSON.stringify(consoleSnapshot(interrupted, runtime)), /unconfirmed-file/)
  assert.equal(db.archive(interrupted.id), undefined)
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(answers, ['first', 'second', 'second'])
  assert.equal(done.delivery?.smoke, 'pass')
  assert.equal(done.delivery?.history?.[0]?.smoke, 'uncertain')
  assert.deepEqual(done.delivery?.reused, [{ sample: 1, from: 1 }])
})

test('passing public trials alone do not request more answers', async t => {
  const { db, attempt, answers, calls } = await fixture(t)
  const run = db.get('delivery')!
  delete run.installationTrials
  const done = await attempt({}, run)
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(calls, { installs: 1, removes: 1 })
  assert.deepEqual(answers, [])
  assert.equal(done.delivery?.business, undefined)
  assert.equal(done.delivery?.report?.task.status, 'not-applicable')
})

test('case IDs survive reordering and repeated samples stay distinct through business failures and technical retries', async t => {
  const { db, attempt, answers } = await fixture(t)
  const run = db.get('delivery')!
  run.comparisons!.reverse()
  run.installationTrials = [{ caseId: 'case-2', samples: 2 }, { caseId: 'case-1' }]
  const failed = await attempt({ fail: 'second', remove: true }, run)
  const links = failed.delivery!.trialLinks!
  assert.deepEqual(links.map(l => [l.caseId, l.repetition, l.status]), [
    ['case-2', 1, 'fail'], ['case-2', 2, 'fail'], ['case-1', 1, 'pass'],
  ])
  const ids = links.map(l => l.reinstallExecutionId)
  assert.equal(new Set(ids).size, 3)
  assert.ok(links.every(l => l.origin === 'fresh' && l.originalExecutionId !== l.reinstallExecutionId))
  const done = await attempt()
  assert.deepEqual(answers, ['second', 'second', 'first'])
  assert.equal(done.delivery?.counterevidence?.length, 2)
  assert.deepEqual(done.delivery?.trialLinks?.map(l => l.reinstallExecutionId), ids)
  assert.ok(done.delivery?.trialLinks?.every(l => l.origin === 'reusedGrade'))
})

test('an optional supplied task can be observed without a prior answer or a claimed business pass', async t => {
  const { db, attempt, answers } = await fixture(t)
  const run = db.get('delivery')!
  run.materialGroups = [{ id: 'optional', purpose: 'development', label: 'optional', mandatory: false,
    allowOutboundSearch: false, allowDistribution: false, caseCount: 1 }]
  run.developmentCases!.push({ groupId: 'optional', id: 'untested', case: { prompt: 'just look' } })
  run.installationTrials = [{ caseId: 'untested' }]
  const first = await attempt({ remove: true }, run)
  assert.equal(first.delivery?.report?.task.status, 'uncertain', first.error)
  assert.equal(first.delivery?.trialLinks?.[0].status, 'observed')
  assert.equal(first.delivery?.trialLinks?.[0].originalExecutionId, undefined)
  assert.equal(first.delivery?.business?.cases[0].gap, undefined)
  const done = await attempt()
  assert.deepEqual(answers, ['just look'])
  assert.equal(done.delivery?.trialLinks?.[0].origin, 'reusedGrade')
  assert.equal(done.delivery?.trialLinks?.[0].status, 'observed')
  const flow = new Workflow(runtime, db, {} as Engines, { deferDispatch: true })
  t.after(() => flow.close())
  const executionId = done.delivery!.trials![0].executionIds!.candidate!
  const input = { basis: 'Observation only.', evidenceRefs: [{ executionId }] }
  const revision = flow.addOpinionRevision(done.id, input)
  const saved = db.get(done.id)!
  const opinion = () => consoleSnapshot(saved, runtime, db).opinions!.find(op => op.id === revision.id)!
  assert.equal(opinion().evidenceRefs?.[0].caseId, 'untested')
  assert.equal(opinion().measurements, undefined)
  assert.ok(!opinion().notices?.length)
  saved.materialGroups!.find(group => group.id === 'optional')!.revokedAt = Date.now()
  db.put(saved, db.archive(saved.id))
  assert.match(opinion().notices?.join(' ') ?? '', /不可访问|待核实/)
  assert.throws(() => flow.addOpinionRevision(done.id, input), /访问权限/)
})

test('a removed source and a denied material leave separate gaps without authorizing replacement cases', async t => {
  const { db } = await fixture(t)
  const run = db.get('delivery')!
  run.developmentCases = []
  const deliver = beginDelivery(run, {
    checked: 1, passed: 1, conclusion: 'test', limitations: [],
  }, runtime, db.environmentRoot)
  const blocked = (): never => assert.fail('no permitted case')
  await deliver({
    signal: t.signal, verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
    ask: blocked, evaluate: blocked, prepare: blocked, trialAccess: () => false, log: () => {},
  })
  const delivery = run.delivery!
  assert.equal(delivery.install, 'pass')
  assert.equal(delivery.remove, 'pass')
  assert.equal(delivery.report?.task.status, 'uncertain')
  assert.equal(delivery.trialLinks?.length, 0)
  assert.match(delivery.business!.cases[0].gap!, /权限/)
  assert.match(delivery.business!.cases[1].gap!, /无法核实/)
})

test('an agent can bind a public case to a candidate only within the current revision and user scope', async t => {
  const { db } = await fixture(t)
  const run = db.get('delivery')!
  run.attempts = [{ skills: run.skills!, reason: 'test', changes: [] }]
  const rows = run.comparisons!
  const select = () => selectInstallations(run, rows, 1, [{ example: 2, samples: 3 }])
  assert.throws(select, /用户已指定/)
  run.installationTrials = []
  assert.throws(select, /用户已指定/)
  delete run.installationTrials
  assert.throws(() => selectInstallations(run, rows, 1, [{ example: 3 }]), /公开候选案例/)
  run.installationSelection = select()
  rows.reverse()
  assert.equal(installationCase(run, 'case-2')?.check.prompt, 'second')
  assert.equal(installationCase(run, 'case-1'), undefined)
  run.selectedAttempt = 2
  assert.equal(installationCase(run, 'case-2'), undefined)
  run.selectedAttempt = 1
  rows[1].publicCase!.revision++
  assert.equal(installationCase(run, 'case-2'), undefined)
})

test('a packaging resume cannot republish an assessment after its review grant was revoked', async t => {
  const { db, attempt, calls } = await fixture(t)
  const run = await attempt({ install: true })
  assert.equal(run.selectionRationale?.decision, 'adopt')
  run.policy = 'independent'
  run.selectedAttempt = 1
  run.acceptance = { id: 'review', startedAt: 1, updatedAt: 2, status: 'completed', candidate: 1,
    conditions: [], proofs: [], cases: [], notes: [], field: { reportGrants: ['revoked'] } }
  const snapshot = assemble(run, { root: db.environmentRoot, baseline: [] })
  const evidence = snapshot.index.list.filter(row => row.inspectable).map(row => row.cite)
  run.acceptance.field!.report = bindReport(snapshot, {
    limitations: ['Only these tasks.'], findings: [{ area: 'batch', text: 'Checked.', evidence }],
  })
  const resumed = await attempt({}, run)
  assert.equal(resumed.stage, 'paused', resumed.error)
  assert.match(resumed.error!, /权限/)
  assert.equal(calls.installs, 1)
  assert.equal(resumed.downloadUrl, undefined)
  assert.equal(resumed.selectionRationale?.decision, 'adopt')
  const view = consoleSnapshot(resumed, runtime, db)
  assert.equal(view.delivery?.assessment, undefined)
  assert.equal(view.assessment, undefined)
})

test('an installation failure preserves the task assessment while immediately constraining adoption', async t => {
  const { db, attempt, answers } = await fixture(t)
  const failed = await attempt({ install: true })
  assert.equal(failed.delivery?.status, 'failed')
  assert.equal(failed.delivery?.report?.install.status, 'fail')
  assert.equal(failed.delivery?.report?.task.status, 'uncertain')
  assert.equal(failed.delivery?.counterevidence, undefined)
  assert.ok(failed.assessment)
  assert.deepEqual(failed.comparisons?.map(row => row.candidateVerdict?.status), ['pass', 'pass', 'pass'])
  assert.equal(failed.selectionRationale?.decision, 'adopt')
  assert.match(deliveryEvidenceStatus(failed.delivery)?.reason ?? '', /重装交付检查未通过/)
  const visible = consoleSnapshot(failed, runtime, db)
  assert.equal(visible.delivery?.report?.install.status, 'fail')
  assert.equal(visible.operationPermissions?.selectForProject.allowed, false)
  assert.equal(visible.operationPermissions?.selfDownload.allowed, false)
  assert.deepEqual(answers, [])
  assert.equal(db.archive(failed.id), undefined)
})

test('an editable draft requires a matching delivery and current authorization to use the original files', async t => {
  const origin = { id: 'sample/demo', version: 'v1', licensePending: true } as const
  const { db, attempt } = await fixture(t, ':memory:', {
    name: 'demo', summary: 'demo', origin, markdown: '---\nname: demo\ndescription: demo\n---\nUse A.\n',
  })
  const failed = await attempt({ install: true })
  assert.equal(failed.delivery?.status, 'failed', failed.error)
  const request = { parentId: failed.id, reuseDraft: true }
  const flow = new Workflow(runtime, db, {} as Engines)
  try {
    const key = licenseKey(origin, sourceComponentDigest(failed.skills![0]))
    db.recordComponentLicense(key, { uses: [], at: 1, basis: 'Withdrawn' })
    assert.throws(() => flow.start(request), /隔离试用/)
    db.recordComponentLicense(key, { uses: ['trial'], at: 2, basis: 'Restored' })
    failed.skills![0].markdown += 'Changed after installation.'
    db.put(failed)
    assert.throws(() => flow.start(request), /交付记录/)
  } finally {
    await flow.close()
  }
})

test('an issued installation blocks replay until a trusted stop, even if its trial row is missing', async t => {
  const { db, attempt, answers } = await fixture(t)
  const first = await attempt({ pending: 'first' })
  assert.equal(first.stage, 'paused')
  const id = first.executionHistory!.at(-1)!.id
  const journal = new EnvironmentEngine(db.environmentRoot, first.id)
  t.after(() => journal.dispose())
  const issued = journal.lookup(id)!
  assert.equal(issued.phase, 'issued')
  delete first.delivery!.trials
  delete first.delivery!.trial
  db.put(first)
  for (let i = 0; i < 2; i++) {
    assert.equal((await attempt()).stage, 'paused')
    assert.deepEqual(answers, ['first'])
    assert.equal(journal.lookup(id)?.phase, 'issued')
  }
  journal.confirmStopped(id, issued.generation, 'cancelled')
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(answers, ['first', 'first', 'second'])
})

test('an installation answer sealed at pause is collected and graded without a second dispatch', async t => {
  const { db, attempt, answers } = await fixture(t)
  const first = await attempt({ late: 'second' })
  assert.equal(first.stage, 'paused')
  const ticket = first.executionHistory!.at(-1)!
  assert.equal(ticket.status, 'interrupted')
  assert.equal(ticket.late?.output, 'A')
  assert.equal(first.delivery!.trials![1].candidate, undefined)
  first.delivery!.trials!.pop()
  db.put(first)
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.equal(done.executionHistory!.filter((e) => e.status === 'reused').length, 0)
  assert.equal(done.delivery?.trials?.[1].executionIds?.candidate, ticket.id)
  assert.equal(done.delivery?.trials?.[1].reusedExecutions?.candidate?.executionId, ticket.id)
  assert.equal(done.delivery?.trials?.[1].reusedExecutions?.candidate?.sourceRunId, done.id)
  assert.equal(done.delivery?.trials?.[1].candidateVerdict?.status, 'pass')
  assert.deepEqual(deliveryOrigin(done, 2, 2), { kind: 'regraded', fromAttempt: 1 })
  assert.deepEqual(answers, ['first', 'second'])
})

test('a removal retry checks the same package in a fresh installation without any new model call', async (t) => {
  const { attempt, answers, calls } = await fixture(t)
  const failed = await attempt({ remove: true })
  assert.equal(failed.delivery?.remove, 'fail')
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.equal(done.delivery?.archiveSha256, failed.delivery?.archiveSha256)
  assert.equal(done.delivery?.history?.[0]?.remove, 'fail')
  assert.equal(deliveryReplay(done)?.reusedGrades, 2)
  assert.equal(deliveryReplay(done)?.fresh, 0)
  assert.deepEqual(answers, ['first', 'second'])
  assert.deepEqual(calls, { installs: 2, removes: 2 })
  assert.equal(failed.selectionRationale?.decision, 'adopt')
  assert.equal(done.selectionRationale?.decision, 'adopt')
  assert.equal(done.delivery?.status, 'ready')
  assert.deepEqual(done.assessment, failed.assessment)
  assert.match(deliveryEvidenceStatus(failed.delivery)?.reason ?? '', /重装交付检查未通过/)
  assert.equal(deliveryEvidenceStatus(done.delivery), undefined)
  assert.equal(failed.delivery?.counterevidence, undefined)
  assert.equal(done.delivery?.counterevidence, undefined)
})

test('a cached smoke verdict is scoped to the package, environment, check and grading version', async (t) => {
  for (const change of ['package', 'environment', 'case', 'case identity', 'binding', 'grading', 'answer', 'missing receipt'] as const) {
    const { attempt, answers } = await fixture(t)
    const interrupted = await attempt({ remove: true })
    const delivery = interrupted.delivery!
    if (change === 'package') delivery.archiveSha256 = sha256('earlier package')
    if (change === 'environment') delivery.environmentSha256 = 'different'
    if (change === 'case') delivery.trials![0].check.prompt = 'old input'
    if (change === 'case identity') delete delivery.trials![0].publicCase
    if (change === 'binding') {
      const execution = delivery.trials![0].executionIds!.candidate
      interrupted.executionHistory!.find(t => t.id === execution)!.installation!.binding = 'another'
    }
    if (change === 'grading') delivery.trials![0].grading!.version = 'old version'
    if (change === 'answer') delivery.trials![0].candidate!.output = 'not the observed answer'
    if (change === 'missing receipt') delete delivery.trials![0].executionIds
    // Completed tickets are immutable in SQLite. Inject the damaged
    // snapshot after reading it so the binding check sees the corruption.
    const done = await attempt({}, interrupted)
    assert.equal(done.stage, 'ready', done.error)
    assert.deepEqual(answers.slice(2), ['package', 'environment'].includes(change) ? ['first', 'second'] : ['first'], change)
  }
})

test('resuming while awaiting a verdict reuses the completed answer without changing its history', async (t) => {
  const { db, attempt, answers } = await fixture(t)
  const interrupted = await attempt({ remove: true })
  const delivery = interrupted.delivery!
  delete delivery.trials![1].candidateVerdict
  delete delivery.smoke
  delete delivery.remove
  db.put(interrupted)
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(answers, ['first', 'second'])
  assert.equal(done.delivery?.history?.[0]?.trials?.[1]?.candidateVerdict, undefined)
  assert.equal(done.delivery?.trials?.[1]?.candidateVerdict?.status, 'pass')
  const replay = deliveryReplay(done)!
  assert.deepEqual(replay, {
    requested: 2, recorded: 2, reused: 1,
    fresh: 0, regraded: 1, reusedGrades: 1, unknown: 0,
    sources: [{ sample: 1, kind: 'reusedGrade', fromAttempt: 1 }, { sample: 2, kind: 'regraded', fromAttempt: 1 }],
  })
  assert.doesNotMatch(JSON.stringify(replay), /first|second|candidate|output|private|receipt|execution/)
})

test('successive grading interruptions retain the answer source through compacted installation history', async t => {
  const { db, attempt, answers } = await fixture(t)
  for (let i = 0; i < 2; i++) {
    const saved = await attempt({ remove: true })
    delete saved.delivery!.trials![1].candidateVerdict
    db.put(saved)
  }
  const done = await attempt()
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(answers, ['first', 'second'])
  assert.equal(done.delivery?.history?.[1].trials?.length, 1)
  assert.deepEqual(deliveryOrigin(done, 3, 2), { kind: 'regraded', fromAttempt: 1 })
  assert.deepEqual(deliveryOrigin(done, 2, 1), { kind: 'reusedGrade', fromAttempt: 1 })
  assert.deepEqual(deliveryOrigin(done, 2, 2), { kind: 'unknown' })
  assert.equal(done.executionHistory!.filter((e) => e.status === 'reused').length, 0)
  done.delivery!.trials![1].reusedExecutions!.candidate!.sourceRunId = 'other'
  assert.deepEqual(deliveryOrigin(done, 3, 2), { kind: 'unknown' })
})

test('missing, conflicting and stale installation receipts cannot establish a new execution', async t => {
  const { attempt } = await fixture(t)
  const saved = await attempt({ remove: true })
  assert.equal(deliveryReplay(saved)?.fresh, 2)
  const id = saved.delivery!.trials![1].executionIds!.candidate!
  const ticket = (run: Run) => run.executionHistory!.find(r => r.id === id)!
  for (const change of [
    (run: Run) => { delete ticket(run).receipt },
    (run: Run) => { ticket(run).receipt!.complete = false },
    (run: Run) => { ticket(run).receipt!.operationId = 'other' },
    (run: Run) => { ticket(run).input = 'different' },
    (run: Run) => { ticket(run).scope = 'development' },
    (run: Run) => { ticket(run).status = 'interrupted' },
    (run: Run) => { ticket(run).revision++ },
    (run: Run) => { run.executionHistory!.push(structuredClone(ticket(run))) },
    (run: Run) => { run.delivery!.archiveSha256 = sha256('different') },
    (run: Run) => { run.delivery!.trials![1].candidate!.output = 'changed' },
  ]) {
    const run = structuredClone(saved)
    change(run)
    assert.deepEqual(deliveryOrigin(run, 1, 2), { kind: 'unknown' }, String(change))
  }
  const done = await attempt()
  delete done.delivery!.reused
  assert.equal(deliveryReplay(done)?.fresh, 0)
  assert.equal(deliveryReplay(done)?.unknown, 2)
  done.delivery!.reused = [{ sample: 1, from: 1 }]
  delete done.delivery!.history![0].trials![0].candidateVerdict
  assert.equal(deliveryReplay(done)?.reused, 1)
  assert.equal(deliveryReplay(done)?.reusedGrades, 0)
  assert.equal(deliveryReplay(done)?.unknown, 2)
})

test('HTTP download and selection refuse a damaged archive even after reopening the service', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hg-delivery-http-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'test.sqlite')
  const { db, attempt } = await fixture(t, path)
  const published = await attempt()
  const blob = db.archive(published.id)!
  const faults = new DatabaseSync(path)
  faults.prepare('UPDATE runs SET archive=? WHERE id=?').run(blob.subarray(0, blob.length - 1), published.id)
  faults.close()
  const reopened = new Records(path)
  const flow = new Workflow(runtime, reopened, {} as Engines, { deferDispatch: true })
  const app = api(flow)
  try {
    const route = '/api/customization/runs/' + published.id
    const download = await app.inject(route + '/download')
    assert.equal(download.statusCode, 409)
    assert.notEqual(download.headers['content-type'], 'application/zip')
    assert.equal((await app.inject({ method: 'POST', url: route + '/activate' })).statusCode, 409)
    assert.equal(reopened.get(published.id)?.active, false)
  } finally {
    await app.close()
    await flow.close()
    reopened.close()
  }
})

const extractor = {
  name: 'demo', summary: 'demo', kind: 'tool' as const, entry: 'scripts/extract.py',
  files: { 'scripts/extract.py': 'print("ok")' },
  markdown: '---\nname: demo\ndescription: demo\n---\nUse scripts/extract.py.\n',
}

test('attributed installed calls survive a removal retry without creating new output or business evidence', async t => {
  const { attempt, answers } = await fixture(t, ':memory:', extractor)
  const first = await attempt({ remove: true, fail: 'second', executions: [
    { component: extractor.name, kind: 'python', entry: extractor.entry, status: 'succeeded' },
  ] })
  const retry = await attempt()
  assert.deepEqual(answers, ['first', 'second'])
  for (const run of [first, retry]) {
    const report = run.delivery!.report!
    assert.equal(report.task.status, 'fail')
    assert.equal(report.entries[0].invocation?.status, 'pass')
    assert.equal(report.entries[0].tool.status, 'uncertain')
    assert.deepEqual(report.entries[0].replay, { succeeded: 2, failed: 0, unknown: 0 })
  }
})

test('an acknowledged missing installed call remains unverified through activation and continuation', async t => {
  const { db, attempt, answers } = await fixture(t, ':memory:', extractor)
  const pending = db.get('delivery')!
  delete pending.installationTrials
  const run = await attempt({}, pending)
  assert.equal(run.stage, 'ready', run.error)
  const bytes = db.archive(run.id)!
  const archiveSha256 = sha256(bytes)
  const report = run.delivery!.report!
  const pass = { status: 'pass' as const, detail: 'shared terminal fixture' }
  report.terminal = report.permissions = report.entries[0].permissions = pass
  summarizeEntries(report)
  db.put(run, bytes)
  const retained: Run = { ...run, id: 'retained', stage: 'unchanged', projectId: run.id, baselineId: run.id,
    selectedAttempt: undefined, versionKind: 'baseline', delivery: undefined, skill: undefined, skills: undefined }
  let context: unknown
  const unexpected = (): never => assert.fail('unexpected model or agent call')
  const flow = new Workflow(runtime, db, {
    designChecks: unexpected, designTool, grade: unexpected, createTask: unexpected, reviewTask: unexpected,
    actors: { codex: { answer: unexpected, verify: unexpected } },
    async session(session) {
      context = session.context
      await dispatchTool(session, { kind: 'tool', name: 'finish', args: { stop: true, reason: 'Observation only' } })
    },
  })
  const app = api(flow)
  try {
    const url = '/api/customization/runs/' + run.id
    const read = async () => (await app.inject(url)).json()
    const select = (expectedReview: string) => app.inject({ method: 'POST', url: url + '/activate',
      payload: { expectedSelection: null, expectedArchiveSha256: archiveSha256, expectedReview } })
    const first = await read()
    assert.equal(first.delivery.status, 'unverified')
    assert.equal(first.delivery.report.entries[0].invocation.status, 'uncertain')
    assert.equal(first.operationPermissions.selfDownload.allowed, true)
    assert.equal(first.operationPermissions.isolatedUse.allowed, true)
    assert.equal(first.operationPermissions.shareProject.allowed, false)
    assert.equal(first.operationPermissions.selectForProject.allowed, true)
    assert.equal(first.selectionReview.technical.entries[0].invocation, 'uncertain')
    assert.match(first.selectionReview.limitations.join(' '), /extract\.py/)
    assert.deepEqual((await app.inject(url + '/download')).rawPayload, bytes)
    assert.equal((await select('0'.repeat(64))).statusCode, 409)
    assert.equal(selectionTarget(retained, db).allowed, true)
    assert.equal(db.selectionReview(retained)?.technical?.entries[0].invocation, 'uncertain')
    assert.equal(db.get(run.id)?.active, false)
    const success = await select(first.selectionReview.fingerprint)
    assert.equal(success.statusCode, 200, success.body)
    assert.equal(db.get(run.id)?.active, true)
    assert.equal((await read()).operationPermissions.shareProject.allowed, false)
    assert.deepEqual((await read()).delivery.report, first.delivery.report)
    const continuation = await app.inject({ method: 'POST', url: '/api/customization/runs',
      payload: { parentId: run.id, goal: 'Check another file' } })
    assert.equal(continuation.statusCode, 202, continuation.body)
    const child = (await app.inject('/api/customization/runs/' + continuation.json().id)).json()
    assert.equal(child.baselineId, run.id)
    assert.match(child.baselineLimitations.join(' '), /extract\.py/)
    if (!terminal(db.get(child.id)!.stage)) await new Promise<void>(resolve => {
      const off = db.watch(child.id, row => {
        if (terminal(row.stage)) { off(); resolve() }
      })
    })
    assert.partialDeepStrictEqual(context, { baselineId: run.id, baselineLimitations: child.baselineLimitations })
    assert.equal((await app.inject({ method: 'POST', url: url + '/delivery-checks', payload: {} })).statusCode, 404)
    assert.deepEqual((await read()).delivery, first.delivery)
    assert.deepEqual(answers, [])
  } finally {
    await app.close()
    await flow.close()
  }
})

test('download selects a frozen delivery format explicitly, keeps the original ZIP and separates its report', async t => {
  const { db, attempt } = await fixture(t)
  const run = await attempt()
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.delivery?.status, 'ready')
  assert.equal(run.delivery?.report?.terminal.status, 'not-applicable')
  assert.ok(run.downloadUrl)
  const original = db.archive(run.id)!
  const flow = new Workflow(runtime, db, {} as Engines, { deferDispatch: true })
  const app = api(flow)
  try {
    const route = run.downloadUrl
    for (const url of [route, route + '?format=lightweight']) {
      const response = await app.inject(url)
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.rawPayload, original)
      assert.equal(response.headers['x-harnessgrad-sha256'], run.delivery?.archiveSha256)
    }
    const report = await app.inject(route + '?format=report')
    assert.equal(report.json().archiveSha256, run.delivery?.archiveSha256)
    assert.equal(report.json().task.status, 'pass')
    assert.equal(report.headers['x-harnessgrad-sha256'], sha256(report.body))
    assert.doesNotMatch(report.body, /private|offline-fixture|candidateVerdict|executionIds/)
    const env = await app.inject(route + '?format=environment')
    assert.equal(env.statusCode, 200)
    assert.notEqual(env.headers['x-harnessgrad-sha256'], run.delivery?.archiveSha256)
    assert.equal(env.headers['x-harnessgrad-delivery-format'], 'environment')
    const scope = JSON.parse(decodeURIComponent(String(env.headers['x-harnessgrad-scope'])))
    assert.equal(scope.verification, 'integrity-only')
    assert.equal(scope.lightweightSha256, run.delivery?.archiveSha256)
    const files = unzipSync(env.rawPayload)
    assert.equal(strFromU8(files['project/.agents/skills/demo/SKILL.md']), run.skill?.markdown)
    assert.deepEqual(Buffer.from(files['lightweight.zip']), original)
    assert.equal((await app.inject(route + '?format=standalone')).statusCode, 409)
    assert.equal((await app.inject(route + '?format=other')).statusCode, 400)
    assert.deepEqual(db.archive(run.id), original)
  } finally {
    await app.close()
    await flow.close()
  }
})

function authorizedHarness(t: TestContext, root: string, grants = {}) {
  const bin = join(root, 'fixture')
  writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const prior = process.env.HG_CUSTOMIZATION_REDISTRIBUTION
  t.after(() => {
    if (prior === undefined) delete process.env.HG_CUSTOMIZATION_REDISTRIBUTION
    else process.env.HG_CUSTOMIZATION_REDISTRIBUTION = prior
  })
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify({
    opencode: { sha256: fixedNativeDigest('opencode', bin), notice: 'Synthetic fixture' },
    ...grants,
  })
  return bin
}

async function packageWithoutReplay(t: TestContext, run: Run, db: Records, bin: string) {
  delete run.installationTrials
  run.harness = 'opencode'
  run.actorWireApi = actorWire('opencode')
  const deliver = beginDelivery(run, {
    checked: 0, passed: 0, conclusion: 'test', limitations: [],
  }, runtime, db.environmentRoot)
  const unexpected = (): never => assert.fail('no public replay authorized')
  const archive = await deliver({
    signal: t.signal, harnessBin: bin, verify: async () => {}, ask: unexpected, evaluate: unexpected, log: () => {},
  })
  assert.equal(run.delivery?.business, undefined)
  assert.equal(run.delivery?.report?.task.status, 'not-applicable')
  return archive
}

test('unmeasured or failing public inputs retain deployment locks without publishing private dependencies', async t => {
  const { db } = await fixture(t)
  const { root, fileTask } = registeredTask(t)
  const plan = planEnvironment(fileTask.environment)
  const bin = authorizedHarness(t, root)
  for (const failed of [true, false]) {
    const run = db.get('delivery')!
    run.fileTask = fileTask
    run.taskEnvironments = { task: plan.digest, reserved: 'private-lock' }
    const [row, , reserved] = run.comparisons!
    row.check.fileTask = fileTask
    row.candidate!.environment = {
      id: plan.id, digest: plan.digest,
      components: [{ id: 'sink', type: 'custom', calls: [], status: 'fail', reason: 'test' }],
    }
    row.candidateVerdict = { status: 'fail', reason: 'test' }
    reserved.check.fileTask = { ...fileTask, environment: 'reserved' }
    run.comparisons = failed ? [row, reserved] : [reserved]
    const archive = await packageWithoutReplay(t, run, db, bin)
    const bundle = inspectZip(archive)
    const { profiles, files } = bundle
    assert.deepEqual(profiles, [{
      id: 'task', digest: plan.digest, components: [{ id: 'sink', type: 'custom' }], runtimes: [],
    }])
    assert.match(strFromU8(files['README.md']), /taskEnvironments/)
    const report = run.delivery!.report!
    assert.equal(report.formats.find(item => item.format === 'standalone')?.available, false)
    assert.throws(() => expandedArchive(bundle, report, 'standalone', bin))
  }
})

test('a public runtime declared without a measured task is bound and included in an authorized standalone ZIP', async t => {
  const { db } = await fixture(t)
  const { root, fileTask } = registeredTask(t)
  const source = join(root, 'table')
  writeFileSync(source, 'synthetic data')
  const config = { source, sha256: runtimeTree(source).sha256, version: '1', runtime: 'data' }
  const lock = runtimeLock('table', config)
  writeFileSync(process.env.HG_CUSTOMIZATION_ENVIRONMENTS!, JSON.stringify({ environments: [
    { id: 'task', title: 'Offline', components: [{ id: 'table', type: 'runtime', config }] },
  ] }))
  const bin = authorizedHarness(t, root, {
    'runtime:table': { sha256: lock.sha256, notice: 'Synthetic data' },
  })
  const run = db.get('delivery')!
  run.fileTask = fileTask
  run.taskEnvironments = { task: planEnvironment('task').digest }
  run.comparisons = []
  const archive = await packageWithoutReplay(t, run, db, bin)
  const bundle = inspectZip(archive)
  const { profiles } = bundle
  assert.deepEqual(profiles[0].runtimes, [lock])
  const report = run.delivery!.report!
  const expanded = expandedArchive(bundle, report, 'standalone', bin)
  assert.equal(strFromU8(unzipSync(expanded.bytes)['runtime/tools/table/payload']), 'synthetic data')
  writeFileSync(source, 'changed')
  assert.throws(() => expandedArchive(bundle, report, 'standalone', bin))
})

test('environment export requires the public profile for the configured task', async t => {
  const { db, attempt } = await fixture(t)
  const run = await attempt()
  const bytes = db.archive(run.id)!
  run.delivery!.status = 'ready'
  delete run.delivery!.distributionRestricted
  run.downloadUrl = '/api/customization/runs/' + run.id + '/download'
  run.fileTask = { inputs: {}, outputs: {}, environment: 'required' }
  run.taskEnvironments = { required: digest('required') }
  db.put(run, bytes)
  const flow = new Workflow(runtime, db, {} as Engines, { deferDispatch: true })
  const app = api(flow)
  t.after(async () => { await app.close(); await flow.close() })
  assert.equal((await app.inject(run.downloadUrl + '?format=environment')).statusCode, 409)
})

test('a lost installation seal prevents publishing a cached passing verdict on a removal retry', async t => {
  const { db, attempt, answers } = await fixture(t)
  const interrupted = await attempt({ remove: true })
  const trialId = interrupted.delivery!.trials![0].executionIds!.candidate
  const seal = interrupted.executionHistory!.find(ticket => ticket.id === trialId)!.receipt!
  rmSync(join(db.environmentRoot, sha256(interrupted.id), 'objects', seal.evidenceDigest))
  const resumed = await attempt()
  assert.equal(resumed.stage, 'failed')
  assert.match(resumed.error!, /证据/)
  assert.equal(resumed.downloadUrl, undefined)
  assert.deepEqual(answers, ['first', 'second'])
})

test('HTTP resume retries delivery only and preserves the original task decision and receipts', async t => {
  const { db, attempt } = await fixture(t)
  const failed = await attempt({ remove: true })
  assert.equal(failed.stage, 'failed')
  assert.equal(failed.phase, 'packaging')
  assert.equal(failed.resumable, true)
  assert.equal(failed.delivery?.status, 'failed')
  assert.ok(failed.delivery.error)
  assert.equal(failed.selectionRationale?.decision, 'adopt')
  assert.match(deliveryEvidenceStatus(failed.delivery)?.reason ?? '', /重装交付检查未通过/)
  assert.equal(db.archive(failed.id), undefined)
  const unexpected = (): never => assert.fail('resuming delivery must not repeat planning, review, answers or grading')
  let installs = 0
  const engines: Engines = {
    designTool: unexpected, designChecks: unexpected, session: unexpected,
    reviewTask: unexpected, createTask: unexpected, grade: unexpected,
    actors: { codex: {
      answer: unexpected,
      verify: Object.assign(async () => { installs++ }, { verifyRemoved: async () => {} }),
    } },
  }
  const flow = new Workflow(runtime, db, engines)
  const app = api(flow)
  try {
    const route = '/api/customization/runs/' + failed.id
    const reply = await app.inject({ method: 'POST', url: route + '/resume' })
    assert.equal(reply.statusCode, 202, reply.body)
    let done = db.get(failed.id)!
    if (!terminal(done.stage)) done = await new Promise<Run>(resolve => {
      const off = db.watch(failed.id, run => {
        if (!terminal(run.stage)) return
        off()
        resolve(run)
      })
    })
    assert.equal(done.stage, 'ready', done.error)
    assert.equal(installs, 1)
    assert.equal(done.delivery?.history?.[0]?.status, 'failed')
    assert.equal(done.delivery?.error, undefined)
    assert.equal(done.delivery?.reused?.length, 2)
    assert.equal(done.selectionRationale?.decision, 'adopt')
    assert.equal(deliveryEvidenceStatus(done.delivery), undefined)
    assert.equal(failed.nextAction?.action, 'repair_execution')
    assert.equal(done.nextAction?.action, 'finish')
    assert.deepEqual(done.assessment, failed.assessment)
    assert.deepEqual(done.comparisons, failed.comparisons)
    assert.deepEqual(done.executionHistory, failed.executionHistory)
    assert.equal((await app.inject(route + '/download')).statusCode, 200)
    assert.equal((await app.inject(route + '/download?format=report')).statusCode, 200)
  } finally {
    await app.close()
    await flow.close()
  }
})

test('delivery interruption preserves task evidence and an independent retry snapshot', async t => {
  const { db } = await fixture(t)
  const run = db.get('delivery')!
  const summary = { conclusion: 'verified', limitations: ['original'], checked: 3, passed: 3 }
  const original = structuredClone(summary)
  const delivery = beginDelivery(run, summary, runtime, db.environmentRoot)
  assert.equal(run.delivery?.status, 'running')
  const stop = new AbortController()
  stop.abort()
  const unexpected = (): never => assert.fail('a cancelled delivery must not dispatch work')
  await assert.rejects(delivery({
    signal: stop.signal, verify: unexpected, ask: unexpected, evaluate: unexpected, log: unexpected,
  }), { name: 'AbortError' })
  assert.equal(run.delivery?.status, 'interrupted')
  assert.deepEqual(summary, original)
  const resumed = retryDeliverySummary(run)!
  assert.deepEqual(resumed, original)
  resumed.limitations.push('changed')
  assert.deepEqual(retryDeliverySummary(run), original)
  assert.equal(retryDeliverySummary({ ...run, phase: 'agent' }), undefined)
  const prior = { ...run.delivery, candidate: 2 }
  assert.equal(retryDeliverySummary({ ...run, delivery: prior }), undefined)
})

test('observed failures preserve the original sample numbers after reuse', async t => {
  const { db } = await fixture(t)
  const run = db.get('delivery')!
  const trial = structuredClone(run.comparisons![1])
  trial.candidateVerdict = { status: 'fail', reason: 'wrong output' }
  run.delivery = {
    status: 'failed', trials: [],
    history: [{ trials: [run.comparisons![0]] }, { reused: [{ sample: 1, from: 1 }], trials: [trial] }],
  }
  assert.equal(deliveryEvidenceStatus(run.delivery)?.kind, 'counterevidence')
  const original = { conclusion: 'task result', limitations: [], checked: 1, passed: 1 }
  beginDelivery(run, original, runtime, db.environmentRoot)
  assert.deepEqual(run.delivery.counterevidence, [{ attempt: 2, sample: 2, caseId: 'case-2' }])
  trial.candidateVerdict.invalidCriterion = 'not measured'
  assert.equal(deliveryEvidenceStatus(run.delivery), undefined)
})

test('technical restrictions and missing business results remain separate', async t => {
  const { db } = await fixture(t)
  const pass = { status: 'pass' as const, detail: 'ok' }
  const fail = { status: 'fail' as const, detail: 'bad' }
  const uncertain = { status: 'uncertain' as const, detail: 'unverified' }
  const sha = 'a'.repeat(64)
  const verifiedReport = () => ({
    archiveSha256: sha,
    format: 'lightweight' as const,
    target: { harness: 'codex' as const, version: 'fixture', platform: 'linux', arch: 'x64' },
    formats: [],
    entries: [{ component: 'demo', entry: 'scripts/run.py', kind: 'python' as const, required: true, permissions: pass, invocation: pass, tool: pass }],
    build: pass, install: pass, terminal: pass, permissions: pass, tools: pass, task: pass, remove: pass,
  })
  const baseRun = () => {
    const run = structuredClone(db.get('delivery')!)
    run.delivery = {
      status: 'ready', install: 'pass', smoke: 'pass', remove: 'pass', archiveSha256: sha,
      report: verifiedReport(),
    }
    return run
  }
  const okRun = baseRun()
  assert.equal(packageRestriction(okRun.delivery, 'share'), undefined)
  assert.equal(deliveryEvidenceStatus(okRun.delivery), undefined)

  const observation = baseRun()
  observation.delivery!.business = { requestedBy: 'user', cases: [{ caseId: 'demo', samples: 1 }] }
  observation.delivery!.report!.task = uncertain
  observation.delivery!.smoke = 'uncertain'
  observation.delivery!.trialLinks = [{ sample: 1, repetition: 1, caseId: 'demo', status: 'observed', origin: 'fresh' }]
  assert.equal(deliveryEvidenceStatus(observation.delivery), undefined)
  observation.delivery!.business.cases[0].gap = 'missing'
  observation.delivery!.trialLinks = []
  assert.equal(deliveryEvidenceStatus(observation.delivery)?.kind, 'unverified')
  assert.equal(packageRestriction(observation.delivery), undefined)

  const cases: Array<[string, (r: Run) => void, boolean]> = [
    ['install fail', r => { r.delivery!.install = 'fail' }, true],
    ['remove fail', r => { r.delivery!.remove = 'fail' }, true],
    ['status failed', r => { r.delivery!.status = 'failed' }, true],
    ['report.build fail', r => { r.delivery!.report!.build = fail }, true],
    ['report.install fail', r => { r.delivery!.report!.install = fail }, true],
    ['report.terminal fail', r => { r.delivery!.report!.terminal = fail }, true],
    ['report.permissions fail', r => { r.delivery!.report!.permissions = fail }, true],
    ['report.remove fail', r => { r.delivery!.report!.remove = fail }, true],
    ['required entry tool fail', r => { r.delivery!.report!.entries[0].tool = fail }, true],
    ['status unverified + required entry unverified', r => { r.delivery!.status = 'unverified'; r.delivery!.report!.entries[0].tool = uncertain }, true],
    ['status unverified + permissions unverified', r => { r.delivery!.status = 'unverified'; r.delivery!.report!.permissions = uncertain }, true],
    ['missing archiveSha256 blocks release', r => { delete r.delivery!.archiveSha256 }, false],
    ['mismatched report archiveSha256 blocks release', r => { r.delivery!.report!.archiveSha256 = 'b'.repeat(64) }, false],
  ]
  for (const [label, mutate, constrainsEvidence] of cases) {
    const run = baseRun()
    mutate(run)
    assert.ok(packageRestriction(run.delivery, 'share'), 'expected sharing restriction for ' + label)
    if (constrainsEvidence) assert.ok(deliveryEvidenceStatus(run.delivery), label)
  }
})

test('a local launch tolerates publication restrictions and unrelated revocation', async t => {
  const { db } = await fixture(t)
  const run = db.get('delivery')!
  const bytes = Buffer.from('PK-fake-zip-bytes')
  const archiveSha256 = sha256(bytes)
  run.stage = 'ready'
  run.delivery = { status: 'ready', archiveSha256 }
  run.publicationBlocked = { at: 100, reason: 'restricted public export', by: 'user' }
  db.put(run, bytes)
  // public-release publicationBlocked must NOT block local isolated workbench/tryout.
  assert.equal(launchGovernanceBlocked(run, db), false)

  // No input from this group is used to launch the isolated ZIP.
  run.materialGroups = [{
    id: 'g1', purpose: 'development', label: 'secret',
    mandatory: false, allowOutboundSearch: false, allowDistribution: false, caseCount: 1, revokedAt: 100,
  }]
  assert.equal(launchGovernanceBlocked(run, db), false)
})

test('resolveDefaultBaseline excludes snapshot-archived runs from automatic default baseline inheritance', async t => {
  const { db } = await fixture(t)
  const parent: Run = {
    ...db.get('delivery')!,
    id: 'snap-run',
    stage: 'ready',
    active: true,
    harness: 'codex',
    harnessVersion: '1.0.0',
    projectSelection: { id: 'snap-run', harness: 'codex', harnessVersion: '1.0.0', bare: false },
  }
  const normal = resolveDefaultBaseline(parent, 'codex', '1.0.0')
  assert.equal(normal.baselineId, 'snap-run')
  assert.equal(normal.incompatibleReason, undefined)

  const snapshotArchived = resolveDefaultBaseline(parent, 'codex', '1.0.0', false, {
    restoreContinuity: {
      mode: 'snapshot',
      backupId: 'b1',
      backupCreatedAt: 10,
      restoredAt: 20,
      archived: true,
    },
  })
  assert.equal(snapshotArchived.baselineId, undefined)
  assert.match(snapshotArchived.incompatibleReason ?? '', /快照归档|--baseline/)
})
