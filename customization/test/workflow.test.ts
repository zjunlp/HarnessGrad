import { verifyInstall } from '../src/verify-install.ts'
import { nativeFixture, withLocalCodex } from './native-fixture.ts'
import type { AnswerAdapter } from '../src/answer-adapters.ts'
import { citedDocuments } from './knowledge-rules-fixture.ts'
import { trials } from '../src/trials.ts'
import { fixtureOrigin } from './discovery-fixture.ts'
import assert from 'node:assert/strict'
import { readProtocol } from '../src/protocol.ts'
import { test, type TestContext } from 'node:test'
import { globSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { mockSource, offlineWheels, wheel } from './wheel-fixture.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strFromU8, unzipSync } from 'fflate'
import { Records, terminal } from '../src/records.ts'
import { Registry } from '../src/registry-store.ts'
import { componentDigest } from '../src/components.ts'
import { inspectTrialExecution } from '../src/diagnosis.ts'
import { digest } from '../src/execution.ts'
import { publicTrialSubmission } from '../src/trial-files.ts'
import { commissionProgress } from '../src/case-obligations.ts'
import { publicEvidenceTool } from '../src/cooperation-review.ts'
import { publicMeasurements, publicReviewData } from '../src/public-evidence.ts'
import { Workflow, type Engines } from '../src/workflow.ts'
import { api } from '../src/api.ts'
import { example, type Runtime } from '../src/config.ts'
import { designTool, type Design } from '../src/designer.ts'
import { dispatchTool, type SessionInput } from '../src/session-tools.ts'
import { SubmissionIssue } from '../src/planner.ts'
import { createTask } from '../src/task-review.ts'
import type { Run, Answer, Check, Skill, Verdict } from '../contract.ts'
import type { ThinkingLevel } from '../src/thinking.ts'

const runs = '/api/customization/runs'
const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'secret-fixture-key' }

function chooseLevels(
  flow: Workflow,
  plannerLevel: ThinkingLevel,
  actorLevel: ThinkingLevel,
  actor = 'gpt-6.2-sol',
) {
  const planner = 'gpt-6.2-sol'
  flow.runtime.planner = { ...model, model: planner, wireApi: 'openai-responses', thinkingLevel: plannerLevel }
  flow.runtime.actor = { ...model, model: actor, thinkingLevel: actorLevel }
  Object.assign(flow.runtime.status, {
    planner,
    actor,
    plannerThinkingLevel: plannerLevel,
    actorThinkingLevel: actorLevel,
  })
}

const plan = {
  name: 'sort-tickets',
  summary: '按规则分流',
  markdown: '---\nname: sort-tickets\ndescription: sort tickets\n---\nUse code A.\n',
  trial: 'Generated input',
}

const change = (skill: Skill) => ({
  action: 'candidate' as const,
  reason: '试用缺少代码表',
  skills: [skill],
  changes: ['新增'],
})
function task(prompt: string): Check {
  return { label: 'test', prompt, expected: prompt + ' A', purpose: 'check', match: 'exact' }
}

const prediction = {
  candidate: 0,
  examples: [1],
  cause: '缺少店内分流规则',
  prediction: '按店内规则输出分流码。',
}

function agentCalls(session: SessionInput, visible: string[]) {
  const messages: string[] = []
  session.subscribeNotices?.(notice => messages.push(notice.id))
  const { context, instructions, tools } = session
  visible.push(JSON.stringify({ context, instructions, tools }))
  return async (name: string, args: Record<string, unknown>, id?: string) => {
    for (const message of messages.splice(0)) session.onNoticeDelivered?.(message)
    const reply = await dispatchTool(session, { kind: 'tool', name, args, id })
    visible.push(reply.output)
    return JSON.parse(reply.output)
  }
}

type ScriptedDesignInput = {
  model: Runtime['planner']
  signal: AbortSignal
  goal: string
  reference?: string
  previous?: Skill[]
  check?: Check
  original?: Answer
  verdict?: Verdict
  publicExamples?: Check[]
  attempt?: { skills: Skill[]; answer: Answer; verdict: Verdict }
}
type ScriptedDecide = (input: ScriptedDesignInput) => Promise<Design>

// Script the agent's decisions while exercising the workflow's actual session tools.
// Fixtures can supply deliberately malformed components to probe the publication boundary.
function scriptedAgent(decide: ScriptedDecide, visible: string[]): Pick<Engines, 'session' | 'designTool'> {
  let pending: Design | undefined
  return {
    designTool: (input) => ({
      ...designTool(input),
      parse: async ({ reason }) => {
        assert.ok(pending)
        assert.equal(reason, pending.reason)
        const proposal = pending
        pending = undefined
        return proposal
      },
    }),
    session: async (session) => {
      const { context, signal, model } = session
      const call = agentCalls(session, visible)
      const suggest = (context as Pick<Run, 'recommendationRequest'>).recommendationRequest === 'required'
      const { goal, reference, previous } = context as Pick<ScriptedDesignInput, 'goal' | 'reference' | 'previous'>
      const trial = (await call('prepare_trial', { baseline: true })) as Pick<
        ScriptedDesignInput,
        'check' | 'original' | 'verdict' | 'publicExamples'
      >
      let attempt: ScriptedDesignInput['attempt']
      for (;;) {
        const proposal = await decide({
          model,
          signal,
          goal,
          reference,
          ...trial,
          previous: previous?.length ? previous : undefined,
          attempt,
        })
        const { action, reason } = proposal
        if (action === 'clarify') {
          await call('ask_user', { question: proposal.question })
          break
        }
        if (action === 'keep') {
          await call('finish', { candidate: 0, reason, ...(suggest && { recommendation: 'keep' }) })
          break
        }
        pending = proposal
        const result = (await call('propose_candidate', { reason, hypothesis: prediction })) as {
          candidate: number
          answer: Answer
          verdict: Verdict
          error?: string
        }
        if (result.error) throw new Error(result.error)
        if (!attempt && result.verdict.status === 'fail') {
          attempt = { skills: proposal.skills, answer: result.answer, verdict: result.verdict }
          continue
        }
        await call('finish', { candidate: result.candidate, reason, ...(suggest && { recommendation: 'adopt' }) })
        break
      }
      assert.ok(session.isDone())
    },
  }
}

async function fixture(t: TestContext, overrides: Partial<Engines & AnswerAdapter> & { design?: ScriptedDecide; localCodex?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hg-customization-test-'))
  const db = join(dir, 'customization.db')
  const records = new Records(db)
  const runtime: Runtime = {
    planner: model,
    actor: model,
    status: {
      mode: 'offline',
      available: true,
      example,
      harnesses: [{ id: 'codex', versions: ['fixture'] }],
      planner: model.model,
      actor: model.model,
    },
  }
  const {
    design: decide = async () => change(plan),
    localCodex,
    actors,
    answer,
    verify,
    ...custom
  } = overrides
  const visible: string[] = []
  const engines: Engines = {
    ...scriptedAgent(decide, visible),
    designChecks: async ({ trial }) => ({
      development: task(trial ?? plan.trial),
      criteria: ['A'],
    }),
    createTask: async () => task('new task'),
    reviewTask: async () => ({ status: 'accept', reason: 'checked' }),
    grade: async ({ outputs, check }) =>
      outputs.map((o) => ({ status: o === check.expected ? 'pass' : 'fail', reason: 'checked' })),
    actors: {
      codex: {
        answer: answer ?? (async ({ prompt, skills }) => ({
          output: prompt + (skills?.length ? ' A' : ' ?'),
          skillRead: skills?.length ? true : null,
        })),
        verify: verify ?? (localCodex ? verifyInstall : async () => {}),
      },
      ...actors,
    },
    ...custom,
  }
  const flow = new Workflow(localCodex ? withLocalCodex(runtime) : runtime, records, engines)
  const app = api(flow)
  t.after(async () => {
    await flow.close()
    await app.close()
    records.close()
    await rm(dir, { recursive: true, force: true })
  })
  function completed(id: string): Promise<Run> {
    const start = records.get(id)!
    if (terminal(start.stage)) return Promise.resolve(start)
    return new Promise((resolve) => {
      const off = records.watch(id, (run) => {
        if (terminal(run.stage)) {
          off()
          resolve(run)
        }
      })
    })
  }
  return { app, db, flow, completed, records, visible, engines }
}

test('installation work accepts only current development IDs and binds each optional sample to the installed package', async t => {
  const answers: string[] = []
  const { app, completed } = await fixture(t, { answer: async ({ prompt, skills }) => {
    answers.push(prompt)
    return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
  } })
  const payload = {
    ...example, trialId: 'trial', materialGroups: [
      { purpose: 'development', mandatory: false, cases: [{ id: 'optional', prompt: 'review', expected: 'review A', exact: true }] },
    ],
  }
  for (const installationTrials of [
    [{ caseId: 'unknown' }], [{ example: 1 }], [{ samples: 0 }], [{ samples: 1.5 }], [{}, { caseId: 'trial' }],
  ]) {
    const response = await app.inject({ method: 'POST', url: runs, payload: { ...payload, installationTrials } })
    assert.equal(response.statusCode, 400, response.body)
  }
  assert.deepEqual(answers, [])
  const installationTrials = [{ caseId: 'optional', samples: 2 }]
  const posted = await app.inject({ method: 'POST', url: runs, payload: { ...payload, installationTrials } })
  assert.equal(posted.statusCode, 202, posted.body)
  const run = await completed(posted.json().id)
  assert.equal(run.stage, 'ready', run.error)
  assert.deepEqual(run.delivery?.business, { requestedBy: 'user', cases: installationTrials })
  assert.deepEqual(run.delivery?.trialLinks?.map(link => link.status), ['pass', 'pass'])
  assert.equal(run.delivery?.report?.task.status, 'pass')
  assert.deepEqual(answers, [example.trial, example.trial, 'review', 'review'])
  const report = await app.inject({ method: 'GET', url: runs + '/' + run.id + '/download?format=report' })
  assert.equal(report.statusCode, 200)
  assert.deepEqual(report.json().delivery.trialLinks, run.delivery?.trialLinks)
  const visible = (await app.inject(runs + '/' + run.id)).json()
  const exported = report.json()
  assert.deepEqual(exported.evidenceReport.items, visible.evidenceReport.items)
  assert.deepEqual(exported.evidenceReport.gaps, visible.evidenceReport.gaps)
  assert.equal(exported.evidenceReport.items[0].scope, 'specified')
  assert.equal(exported.deliveryReview, false)
  assert.equal(exported.reviewDecision, undefined)
  assert.deepEqual(exported.assessment, visible.assessment)
  assert.deepEqual(exported.delivery.report.task, visible.delivery.report.task)
})

test('answers stay separate and the saved ZIP survives restart without allowing an unverified export', async (t) => {
  let authorCalls = 0
  let installed = ''
  const { app, completed, db, records } = await fixture(t, {
    design: async () => {
      authorCalls++
      return change(plan)
    },
    verify: async ({ project, name }) => {
      installed = join(project, '.agents/skills', name, 'SKILL.md')
      assert.equal(await readFile(installed, 'utf8'), plan.markdown)
    },
  })
  const posted = await app.inject({ method: 'POST', url: runs, payload: example })
  assert.equal(posted.statusCode, 202)
  const id = posted.json().id
  const run = await completed(id)
  assert.equal(run.stage, 'ready')
  assert.equal(run.original?.output, example.trial + ' ?')
  assert.equal(run.candidate?.output, example.trial + ' A')
  assert.deepEqual(
    run.comparisons?.map((c) => [c.kind, c.source, c.check.prompt]),
    [['development', 'agent', example.trial]],
  )
  const spans = run.activities.filter(e => e.trace?.state === 'started')
  const comparison = spans.filter(e => e.trace?.caseNo === 1)
  assert.deepEqual(comparison.map(e => [e.role, e.trace?.work]), [
    ['original', 'answer'], ['reviewer', 'grading'], ['candidate', 'answer'], ['reviewer', 'grading'],
  ])
  assert.equal(new Set(comparison.map(e => e.trace?.operationId)).size, comparison.length)
  for (const span of comparison) {
    assert.ok(run.activities.some(e => e.trace?.operationId === span.trace?.operationId &&
      e.trace?.state === 'completed' && e.role === span.role))
  }
  const restore = spans.find(e => e.trace?.work === 'delivery')
  assert.ok(restore?.trace?.operationId)
  assert.ok(!spans.some(e => e.trace?.work === 'answer' && e.trace.parentId === restore.trace?.operationId))
  assert.equal(run.delivery?.report?.task.status, 'not-applicable')
  assert.equal(run.restored, true)
  assert.equal(run.delivery?.status, 'unverified')
  assert.equal(run.downloadUrl, undefined)
  await assert.rejects(stat(installed), { code: 'ENOENT' })
  for (const format of ['lightweight', 'environment', 'standalone']) {
    const download = await app.inject({ url: runs + '/' + id + '/download?format=' + format })
    assert.equal(download.statusCode, 409)
    assert.match(download.json().message, /已阻止导出/)
  }
  const report = await app.inject({ url: runs + '/' + id + '/download?format=report' })
  assert.equal(report.statusCode, 200)
  assert.ok(JSON.parse(decodeURIComponent(String(report.headers['x-harnessgrad-scope']))).restricted)
  const archive = records.archive(id)!
  const files = unzipSync(archive)
  const path = 'skills/' + plan.name + '/SKILL.md'
  assert.deepEqual(Object.keys(files).sort(), ['README.md', 'manifest.json', path])
  assert.equal(strFromU8(files[path]), plan.markdown)
  assert.ok(!strFromU8(files[path]).includes(example.trial))
  const events = await app.inject({ url: runs + '/' + id + '/events' })
  const sseData = (events.body.split('\n\n')[0] ?? '')
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6))
    .join('\n')
  assert.equal(JSON.parse(sseData).stage, 'ready')
  for (const result of [events, posted, await app.inject({ url: '/api/customization/status' })]) {
    assert.ok(!result.body.includes(model.apiKey))
  }
  const next = await app.inject({
    method: 'POST',
    url: runs,
    payload: { ...example, parentId: id, trial: 'B', reuseSkill: true },
  })
  const retry = await completed(next.json().id)
  assert.equal(retry.candidate?.output, 'B A')
  assert.deepEqual(run.skill, retry.skill)
  assert.equal(authorCalls, 1)
  assert.equal(records.list()[0].parentId, id)
  assert.equal(records.get(id)?.trial, example.trial)
  const reopened = new Records(db)
  try {
    assert.deepEqual(reopened.archive(id), archive)
    assert.deepEqual(reopened.get(id), records.get(id))
  } finally {
    reopened.close()
  }
})

test('a revised goal only loads the previous Skill when an explicit baseline is set, never auto-loading an unselected draft', async (t) => {
  const { flow, completed } = await fixture(t, {
    design: async ({ previous }) =>
      change(previous ? { ...plan, summary: 'revised ' + previous[0].name } : plan),
  })
  const original = await completed(flow.start({ goal: 'first' }).id)
  assert.equal(original.trial, undefined)
  assert.equal(original.comparisons?.[0].check.prompt, plan.trial)
  const withoutBaseline = await completed(flow.start({ goal: 'revise without baseline', parentId: original.id }).id)
  assert.equal(withoutBaseline.skill?.summary, plan.summary)
  const result = await completed(flow.start({ goal: 'revise', parentId: original.id, baselineId: original.id }).id)
  assert.equal(result.skill?.summary, 'revised ' + plan.name)
  assert.equal(original.skill?.summary, plan.summary)
})

test('a partial comparison remains inspectable, never ready, and hides provider diagnostics', async (t) => {
  const { flow, completed, app, records } = await fixture(t, {
    answer: async ({ skills }) => {
      if (skills?.length) throw new Error(model.apiKey)
      return { output: 'original', skillRead: null }
    },
  })
  const run = await completed(flow.start(example).id)
  assert.equal(run.stage, 'failed')
  assert.equal(run.original?.output, 'original')
  assert.ok(!JSON.stringify(run).includes(model.apiKey))
  assert.equal(records.archive(run.id), undefined)
  assert.equal((await app.inject({ url: runs + '/' + run.id + '/download' })).statusCode, 409)
})

test('failed reinstallation and unsafe paths block publication', async (t) => {
  let component = plan
  const { flow, completed, records } = await fixture(t, {
    design: async () => change(component),
    verify: async () => {
      throw new Error('技能未启用')
    },
  })
  const failed = await completed(flow.start(example).id)
  assert.equal(failed.error, '技能未启用')
  assert.equal(failed.restored, undefined)
  assert.equal(failed.downloadUrl, undefined)
  assert.equal(records.archive(failed.id), undefined)
  component = { ...plan, name: '../bad' }
  assert.match((await completed(flow.start(example).id)).error!, /目录/)
})

test('invalid inputs and missing parents fail before dispatch', async (t) => {
  const { app, flow, completed } = await fixture(t)
  const prev = await completed(flow.start(example).id)
  for (const payload of [
    { goal: ' ' },
    { ...example, model: 'other' },
    { ...example, reuseSkill: true },
    { ...example, goal: 'changed', parentId: prev.id, reuseSkill: true, variant: { bare: true } },
  ]) {
    assert.equal((await app.inject({ method: 'POST', url: runs, payload })).statusCode, 400)
  }
  assert.equal(
    (await app.inject({ method: 'POST', url: runs, payload: { ...example, parentId: 'missing' } }))
      .statusCode,
    404,
  )
  flow.runtime.status.available = false
  assert.equal((await app.inject({ method: 'POST', url: runs, payload: example })).statusCode, 503)
  assert.equal((await app.inject({ url: runs })).json().length, 1)
})

test('a new request can use fixed components without carrying over the parent conclusion', async t => {
  const { flow, completed } = await fixture(t)
  const first = await completed(flow.start(example).id)
  assert.equal(first.stage, 'ready', first.error)
  const fixed = await completed(flow.start({
    goal: 'Check performance for a different audience', dailyRequest: 'Respond in two lines',
    parentId: first.id, reuseSkill: true, policy: 'specified',
    trial: 'fresh request', expected: 'fresh request A', exact: true,
  }).id)
  assert.equal(fixed.stage, 'ready', fixed.error)
  assert.deepEqual(fixed.skills?.map(s => s.markdown), first.skills?.map(s => s.markdown))
  assert.equal(fixed.dailyRequest, 'Respond in two lines')
  assert.equal(fixed.comparisons?.find(r => r.kind === 'development')?.candidate?.output, 'fresh request A')
})

test('cancellation aborts workers and a configured deadline is distinguished from user cancellation', async (t) => {
  const { app, flow, completed } = await fixture(t, {
    designChecks: ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
  })
  const id = flow.start(example).id
  const result = await app.inject({ method: 'POST', url: runs + '/' + id + '/cancel', payload: {} })
  assert.equal(result.json().stage, 'cancelled')
  flow.runtime.timeoutMs = 10
  const failed = await completed(flow.start(example).id)
  assert.equal(failed.stage, 'failed')
  assert.match(failed.error!, /时限/)
})

test('a restart marks an interrupted job as failed without replaying it', async (t) => {
  const { flow, records, db, completed } = await fixture(t)
  const ready = await completed(flow.start(example).id)
  const { downloadUrl, restored, ...copy } = ready
  records.put({ ...copy, stage: 'comparing', id: 'interrupted' })
  const reopened = new Records(db)
  try {
    assert.equal(reopened.get('interrupted')?.stage, 'failed')
    assert.equal(reopened.get('interrupted')?.skill?.markdown, plan.markdown)
    assert.equal(reopened.get(ready.id)?.stage, 'ready')
    assert.ok(reopened.archive(ready.id))
  } finally {
    reopened.close()
  }
})
const exactTrial = {
  ...example,
  expected: example.trial + ' A',
  exact: true,
}

test('explicit trial criteria bypass task generation and run against both versions', async (t) => {
  const designs: string[] = [],
    prompts: string[] = []
  const reviewed: string[] = []
  const { flow, completed, visible } = await fixture(t, {
    designChecks: async () => {
      throw new Error('no check generation expected')
    },
    createTask: async () => assert.fail('user-provided criteria take precedence'),
    reviewTask: async ({ check, userProvided }) => {
      assert.equal(userProvided, true)
      reviewed.push(check.expected)
      return { status: 'accept', reason: 'confirmed' }
    },
    design: async (input) => {
      designs.push(JSON.stringify(input))
      return change(plan)
    },
    answer: async ({ prompt, skills }) => {
      prompts.push(prompt)
      return {
        output: prompt + (skills?.length ? ' A' : ' ?'),
        skillRead: !!skills?.length,
      }
    },
  })
  const r = await completed(flow.start(exactTrial).id)
  assert.equal(r.stage, 'ready')
  // user-supplied direct trial + criteria execute directly without forced reviewTask.
  assert.deepEqual(reviewed, [])
  assert.equal(designs.length, 1)
  assert.equal(r.attempts?.length, 1)
  assert.doesNotMatch(visible.join(''), /secret-fixture-key/)
  assert.deepEqual(prompts, [example.trial, example.trial])
  assert.equal(r.comparisons?.length, 1)
})

test('a failed development attempt can be repaired before verification and only the final files ship', async (t) => {
  const second = {
    ...plan,
    name: 'fixed-version',
    markdown: plan.markdown.replace(plan.name, 'fixed-version'),
  }
  const attempts: string[] = []
  const { flow, completed, records } = await fixture(t, {
    design: async (input) => {
      attempts.push(input.attempt?.answer.output ?? 'first')
      return change(input.attempt ? second : plan)
    },
    answer: async ({ prompt, skills }) => ({
      output: prompt + (skills?.[0]?.name === second.name ? ' A' : ' ?'),
      skillRead: !!skills?.length,
    }),
  })
  const r = await completed(flow.start(exactTrial).id)
  assert.equal(r.stage, 'ready')
  assert.equal(r.selectionRationale?.decision, undefined)
  assert.deepEqual(attempts, ['first', example.trial + ' ?'])
  assert.deepEqual(
    r.attempts?.map((a) => a.verdict?.status),
    ['fail', 'pass'],
  )
  const files = unzipSync(records.archive(r.id)!)
  assert.ok(files['skills/fixed-version/SKILL.md'])
  assert.ok(!files['skills/sort-tickets/SKILL.md'])
})

test('selecting the earlier candidate reinstalls and publishes that exact version', async (t) => {
  const visible: string[] = []
  let installed = ''
  const { flow, completed, records } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, visible)
      await call('prepare_trial', { baseline: true })
      const propose = (body: string) =>
        call('propose_candidate', {
          reason: '补充店内规则',
          hypothesis: prediction,
          author: [{ name: plan.name, description: '处理青岚书店工单时使用。', body, summary: body }],
        })
      const earlier = await propose('先检查需复核标记，再判断常规工单。')
      const later = await propose('仅检查常规类型。')
      assert.deepEqual([earlier.candidate, later.candidate], [1, 2])
      assert.deepEqual([earlier.verdict.status, later.verdict.status], ['pass', 'fail'])
      await call('finish', { candidate: earlier.candidate, reason: '保留复核规则。' })
      assert.ok(session.isDone())
    },
    answer: async ({ prompt, skills }) => {
      const markdown = skills?.[0]?.markdown
      return { output: prompt + (markdown?.includes('需复核') ? ' A' : ' ?'), skillRead: !!markdown }
    },
    verify: async ({ project, name }) => {
      installed = await readFile(join(project, '.agents', 'skills', name, 'SKILL.md'), 'utf8')
    },
  })
  const run = await completed(flow.start(exactTrial).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.selectionRationale?.decision, undefined)
  assert.equal(run.selectedAttempt, 1)
  assert.deepEqual(
    run.steps?.map((step) => step.tool),
    ['prepare_trial', 'propose_candidate', 'propose_candidate', 'finish'],
  )
  const [earlier, later] = run.attempts!
  assert.notEqual(earlier.skills[0].markdown, later.skills[0].markdown)
  assert.deepEqual(run.skills, earlier.skills)
  assert.deepEqual(run.candidate, earlier.answer)
  assert.equal(installed, earlier.skills[0].markdown)
  const files = unzipSync(records.archive(run.id)!)
  assert.equal(strFromU8(files['skills/' + plan.name + '/SKILL.md']), earlier.skills[0].markdown)
})

test('an identical public answer keeps its rubric verdict across a component removal, with a separate ZIP check', async (t) => {
  let installed = false
  const answers: number[] = []
  const graded: string[] = []
  const { flow, completed } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, [])
      await call('prepare_trial', { baseline: true })
      const full = await call('propose_candidate', {
        reason: '分流并核对工单。',
        hypothesis: prediction,
        author: [
          { name: 'routing', description: '书店分流。', body: '逐条分流。', summary: '分流' },
          { name: 'audit', description: '书店复核。', body: '逐条核对。', summary: '复核' },
        ],
      })
      const reduced = await call('compare_variant', {
        candidate: full.candidate,
        remove: ['audit'],
        reason: '核对移除复核步骤的影响。',
      })
      await call('finish', { candidate: reduced.candidate, reason: '核实简版装后表现。', installationTrials: [{ example: 1 }] })
    },
    answer: async ({ skills = [] }) => {
      answers.push(skills.length)
      return {
        output: skills.length ? 'E4' : 'unknown',
        skillRead: !!skills.length,
        skillReads: skills.map((s) => s.name),
      }
    },
    verify: async () => {
      installed = true
    },
    grade: async ({ outputs }) =>
      outputs.map((output) => {
        // A second independent vote during development would manufacture a loss.
        const pass = output === 'E4' && (installed || !graded.includes(output))
        graded.push(installed ? 'zip-' + output : output)
        return { status: pass ? 'pass' : 'fail', reason: 'review ' + graded.length }
      }),
  })
  const run = await completed(
    flow.start({ goal: '书店工单分流', trial: '申请补寄', expected: '返回补寄代码 E4', policy: 'specified' })
      .id,
  )
  assert.equal(run.stage, 'ready', run.error)
  const [control, variant] = run.attempts!
  const { binding: fullEvidence, ...fullVerdict } = control.verdict!
  const { binding: reducedEvidence, reusedFrom, ...reducedVerdict } = variant.verdict!
  assert.deepEqual(fullVerdict, reducedVerdict)
  assert.equal(reusedFrom?.executionId, fullEvidence?.executionId)
  assert.equal(reusedFrom?.candidate, 1)
  assert.deepEqual(fullEvidence?.observations, reducedEvidence?.observations)
  assert.notEqual(fullEvidence?.executionId, reducedEvidence?.executionId)
  assert.deepEqual(control.answer?.skillReads, ['routing', 'audit'])
  assert.deepEqual(variant.answer?.skillReads, ['routing'])
  assert.equal(run.contrasts![0].report.checks[0].outcome, 'bothPass')
  assert.deepEqual(answers, [0, 2, 1, 1])
  assert.deepEqual(graded, ['unknown', 'E4', 'zip-E4'])
  assert.ok(run.activities.some((a) => a.role === 'reviewer' && a.text.includes('与候选 1 完全一致')))
  assert.equal(run.delivery?.smoke, 'pass')
  assert.equal(run.delivery?.business?.requestedBy, 'agent')
  assert.equal(run.delivery?.trialLinks?.[0].originalExecutionId, reducedEvidence?.executionId)
  assert.equal(run.delivery?.trialLinks?.[0].origin, 'fresh')
})

test('a resumed public trial cannot inherit a private, stale, uncertain or different answer grade', async (t) => {
  const visible: string[] = []
  const graded: string[] = []
  let interrupted = false
  const { flow, completed, records } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, visible)
      await call('prepare_trial', { baseline: true })
      if (!interrupted) {
        interrupted = true
        throw new Error('interrupt after public baseline')
      }
      await call('propose_candidate', {
        reason: '校验分流。',
        hypothesis: prediction,
        author: [{ name: 'routing', description: '工单分流。', body: '按类型分流。', summary: '分流' }],
      })
      await call('finish', { candidate: 0, reason: '保留起始版本。' })
    },
    grade: async ({ outputs }) =>
      outputs.map((output) => {
        graded.push(output)
        return { status: 'pass', reason: 'public-review' }
      }),
  })
  const paused = await completed(
    flow.start({ goal: '工单分流', trial: 'public', expected: 'A', policy: 'specified' }).id,
  )
  assert.equal(paused.stage, 'failed')
  const row = {
    ...paused.comparisons![0],
    candidate: { output: 'public A', skillRead: true, durationMs: 1 },
    candidateVerdict: { status: 'fail' as const, reason: 'old' },
  }
  paused.attempts = [
    {
      ...row,
      kind: 'validation' as const,
      candidateVerdict: { status: 'fail' as const, reason: 'private-vote' },
    },
    { ...row, check: { ...row.check, expected: 'another criterion' } },
    { ...row, candidate: { ...row.candidate, output: 'public A\n' } },
    { ...row, candidateVerdict: { status: 'uncertain' as const, reason: 'incomplete' } },
    { ...row, error: 'execution failed' },
  ].map((result) => ({ skills: [plan], comparisons: [result], changes: [], reason: 'previous' }))
  records.put(paused)
  await new Promise((resolve) => setImmediate(resolve))
  const run = await completed(flow.resume(paused.id).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.deepEqual(graded, ['public ?', 'public A'])
  assert.equal(run.attempts!.at(-1)!.verdict?.reason, 'public-review')
  assert.doesNotMatch(visible.join(''), /private-vote|another criterion/)
})

test('a voluntary recheck after an ablation measures only the missing diagnostic on the earlier version', async (t) => {
  const visible: string[] = []
  const answered: [string, number][] = []
  const probe = task('priority case')
  const purpose = '检查需复核优先级'
  let writes = 0,
    reviews = 0
  const { flow, completed } = await fixture(t, {
    designTool,
    createTask: async (input) => {
      assert.deepEqual(input.previous, [example.trial])
      writes++
      return probe
    },
    reviewTask: async ({ check }) => {
      if (check.prompt === probe.prompt && ++reviews === 1) throw new SubmissionIssue('missing decision')
      return { status: 'accept', reason: 'checked' }
    },
    session: async (session) => {
      const call = agentCalls(session, visible)
      await call('prepare_trial', { baseline: true })
      const full = await call('propose_candidate', {
        reason: '分别处理常规类型和优先级。',
        hypothesis: prediction,
        author: [
          { name: 'routing', description: '青岚书店分流。', body: '逐条按类型分流。', summary: '常规分流' },
          {
            name: 'priority',
            description: '青岚书店复核。',
            body: '需复核时优先使用 Z9。',
            summary: '复核优先',
          },
        ],
      })
      const reduced = await call('compare_variant', {
        candidate: full.candidate,
        remove: ['priority'],
        reason: '检查常规分流是否已足够。',
      })
      assert.deepEqual(full.skills, ['routing', 'priority'])
      assert.deepEqual(reduced.skills, ['routing'])
      assert.deepEqual([full.verdict.status, reduced.verdict.status], ['pass', 'pass'])
      const added = await call('add_probe', { purpose })
      assert.equal(writes, 1)
      assert.equal(reviews, 0)
      assert.equal(added.check.prompt, probe.prompt)
      assert.equal(added.candidate, reduced.candidate)
      assert.equal(added.assessment.status, 'fail')
      assert.deepEqual(added.outcomes.map((r: { example: number; candidate: number; grade: string }) =>
        [r.example, r.candidate, r.grade]), [[2, 0, 'fail'], [2, reduced.candidate, 'fail']])
      const choice = { candidate: full.candidate, reason: '需要保留优先级规则。' }
      const checked = await call('check_candidate', { candidate: full.candidate })
      assert.equal(checked.extra[0].check.prompt, probe.prompt)
      assert.equal(checked.extra[0].assessment.status, 'pass')
      await call('finish', choice)
      assert.ok(session.isDone())
    },
    answer: async ({ prompt, skills = [] }) => {
      answered.push([prompt, skills.length])
      const pass = skills.some((s) => s.name === (prompt === probe.prompt ? 'priority' : 'routing'))
      return { output: prompt + (pass ? ' A' : ' ?'), skillRead: !!skills.length }
    },
  })
  const run = await completed(flow.start(exactTrial).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.selectedAttempt, 1)
  assert.equal(run.probeDraft, undefined)
  assert.deepEqual(
    run.skills?.map((s) => s.name),
    ['routing', 'priority'],
  )
  assert.deepEqual(
    run.comparisons?.map((c) => [c.kind, c.check.prompt]),
    [
      ['development', example.trial],
      ['development', probe.prompt],
    ],
  )
  assert.deepEqual(
    run.attempts?.map((a) => a.comparisons?.map((c) => c.candidateVerdict?.status)),
    [
      ['pass', 'pass'],
      ['pass', 'fail'],
    ],
  )
  // Only the missing case runs when selecting the first version again.
  assert.deepEqual(answered, [
    [example.trial, 0],
    [example.trial, 2],
    [example.trial, 1],
    [probe.prompt, 0],
    [probe.prompt, 1],
    [probe.prompt, 2],
  ])
  assert.deepEqual(
    run.contrasts?.[0].report.checks.map((row) => row.outcome),
    ['bothPass', 'loss'],
  )
  assert.equal(run.delivery?.trials, undefined)
})

test('a reviewer can recheck a prior development input as a regression', async (t) => {
  const probes = ['first probe', 'second probe']
  const repeated = probes[1]
  const generated = [...probes, repeated]
  const { flow, completed, records } = await fixture(t, {
    createTask: async () => task(generated.shift()!),
    session: async (session) => {
      const call = agentCalls(session, [])
      const { check } = await call('prepare_trial', { baseline: true })
      if (check.prompt === example.trial) {
        for (const purpose of probes) await call('add_probe', { purpose })
        await call('ask_user', { question: '哪条规则优先？' })
        return
      }
      const choice = { candidate: 0, reason: '检查原版表现。' }
      await call('finish', choice)
      assert.ok(session.isDone())
    },
    reviewTask: checkCoverage,
    acceptanceSession: async (session) => {
      const call = fieldCalls(session)
      const c = await call('record_assessment', { conditions: [{ ...criterion('分流规则'), requirement: example.goal }] })
      assert.ok(!c.error, JSON.stringify(c))
      const finalTry = await call('run_probe', { reviewDraft: true, conditionIds: ['C1'], purpose: '回归核对' })
      assert.equal(finalTry.error, undefined, JSON.stringify(finalTry))
      assert.equal(finalTry.source, 'regression')
      const state = await call('acceptance_state', {})
      const proof = state.proofs.find((item: { comparison: number }) => item.comparison === finalTry.comparison)
      assert.ok(proof, JSON.stringify(state.proofs))
      const sub = await call('submit_assessment', { findings: [], limitations: [], disputes: [], results: [{ id: 'C1', status: 'unverified', proofIds: [proof.id], reason: '复用过的输入未通过，不能单独核实该条件。' }] })
      assert.ok(session.isDone(), JSON.stringify(sub))
    },
  })
  const first = await completed(flow.start(exactTrial).id)
  assert.equal(first.stage, 'waiting', first.error)
  assert.deepEqual(
    first.comparisons?.map((c) => c.check.prompt),
    [example.trial, ...probes],
  )
  assert.equal(records.usedForDevelopment(first.id, repeated), true)
  assert.equal(records.usedForDevelopment('other-project', repeated), false)
  const next = { parentId: first.id, goal: example.goal, trial: 'next', expected: 'next A', deliveryReview: true }
  const followUp = await completed(flow.start(next).id)
  assert.equal(followUp.stage, 'unchanged', followUp.error)
  assert.deepEqual(
    followUp.comparisons?.filter((c) => c.kind === 'validation').map((c) => c.check.prompt),
    [repeated],
  )
  const regression = followUp.comparisons?.find(c => c.kind === 'validation')
  assert.equal(regression?.source, 'history')
  assert.equal(regression?.originalVerdict?.status, 'fail')
  assert.equal(followUp.acceptance?.conditions[0].status, 'unverified')
  assert.deepEqual(generated, [])
})

test('a new trial runs only its assigned inputs and project selection is reversible', nativeFixture('codex'), async (t) => {
  const { app, flow, completed, db, records } = await fixture(t, { localCodex: true })
  const first = await completed(flow.start(exactTrial).id)
  const activate = (id: string, payload?: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: runs + '/' + id + '/activate', ...(payload && { payload }) })
  const review = async (id: string) =>
    (await app.inject(runs + '/' + id)).json().selectionReview.fingerprint
  assert.equal((await activate(first.id, { expectedSelection: null, expectedReview: await review(first.id) })).statusCode, 200)
  const next = await completed(
    flow.start({
      goal: exactTrial.goal, exact: true,
      parentId: first.id,
      trial: 'changed',
      expected: 'changed A',
      reuseSkill: true,
    }).id,
  )
  assert.equal(next.stage, 'ready')
  assert.deepEqual(
    next.comparisons?.map((c) => [c.kind, c.source]),
    [
      ['development', 'user'],
    ],
  )
  assert.equal(records.get(first.id)?.active, true)
  const snapshot = async (id: string) => (await app.inject({ method: 'GET', url: runs + '/' + id })).json()
  assert.deepEqual((await snapshot(next.id)).projectSelection,
    { id: first.id, bare: false, harness: first.harness, harnessVersion: first.harnessVersion })
  assert.equal((await snapshot(next.id)).baselineId, undefined)
  assert.equal(next.comparisons?.[0].original, undefined)
  assert.ok(next.comparisons?.[0].candidate)
  assert.equal((await snapshot(next.id)).actorRoute, undefined)
  assert.equal((await activate(next.id)).statusCode, 409)
  assert.equal((await activate(next.id, { expectedSelection: first.id, expectedReview: await review(next.id) })).json().active, true)
  assert.equal((await snapshot(first.id)).projectSelection.id, next.id)
  assert.equal(records.get(first.id)?.active, false)
  assert.equal((await activate(first.id, { expectedSelection: next.id, expectedReview: await review(first.id) })).statusCode, 200)
  const reopened = new Records(db)
  try {
    assert.equal(reopened.get(first.id)?.active, true)
    assert.equal(reopened.get(next.id)?.active, false)
  } finally {
    reopened.close()
  }
  const payload = { ...exactTrial, harnessVersion: '../../binary' }
  assert.equal((await app.inject({ method: 'POST', url: runs, payload })).statusCode, 400)
})

test('asking for missing context and keeping an already adequate original do not manufacture a package', async (t) => {
  const { app, flow, completed, records } = await fixture(t, {
    design: async ({ goal }) =>
      goal.includes('rule supplied')
        ? { action: 'keep', reason: '原版已通过', changes: [], skills: [] }
        : { action: 'clarify', question: '缺失哪条规则？', reason: '需要说明', changes: [], skills: [] },
    answer: async ({ prompt }) => ({ output: prompt + ' A', skillRead: null }),
  })
  const first = await completed(flow.start(example).id)
  assert.equal(first.stage, 'waiting')
  assert.equal(first.question, '缺失哪条规则？')
  assert.equal(
    (await app.inject({ method: 'POST', url: runs + '/' + first.id + '/activate' })).statusCode,
    409,
  )
  const next = await completed(flow.start({ ...example, parentId: first.id, goal: 'rule supplied' }).id)
  assert.equal(next.projectId, first.id)
  assert.equal(next.stage, 'unchanged')
  assert.equal(next.selectionRationale?.decision, undefined)
  assert.equal(next.comparisons?.length, 1)
  assert.equal(records.archive(next.id), undefined)
  assert.equal(records.get(first.id)?.stage, 'waiting')
})

async function serialFixture(t: TestContext, overrides: Parameters<typeof fixture>[1]) {
  const prior = process.env.HG_CUSTOMIZATION_CONCURRENCY
  process.env.HG_CUSTOMIZATION_CONCURRENCY = '1'
  try {
    return await fixture(t, overrides)
  } finally {
    if (prior === undefined) delete process.env.HG_CUSTOMIZATION_CONCURRENCY
    else process.env.HG_CUSTOMIZATION_CONCURRENCY = prior
  }
}

test('an interrupted draft can resume editing but cannot be submitted as a fixed version', async t => {
  const updated = { ...plan, markdown: plan.markdown.replace('Use code A.', 'Always answer A.') }
  let retry = false
  const { flow, completed } = await serialFixture(t, {
    design: async ({ attempt }) => {
      if (!retry && attempt) throw new Error('模拟中断')
      return change(retry ? updated : plan)
    },
    answer: async ({ skills }) => ({
      output: skills?.[0]?.markdown === updated.markdown ? 'A' : '?', skillRead: !!skills?.length,
    }),
  })
  const input = { goal: 'test', policy: 'specified' as const, trial: 'first', expected: 'A', exact: true }
  const parent = await completed(flow.start(input).id)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(parent.stage, 'failed')
  assert.equal(parent.selectedAttempt, undefined)
  assert.equal(parent.versionKind, undefined)
  assert.deepEqual(parent.attempts?.[0].skills, [plan])
  assert.throws(() => flow.start({ ...input, trial: 'second', reuseSkill: true, parentId: parent.id }), /已有组件/)
  retry = true
  const revised = await completed(flow.resume(parent.id).id)
  assert.equal(revised.stage, 'ready', revised.error)
  assert.deepEqual(revised.skills, [updated])
  assert.deepEqual(revised.attempts?.[0].skills, [plan])
})

async function wheelhouse(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hg-package-choice-'))
  offlineWheels(t, root)
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function samplePackage(t: TestContext) {
  const root = await wheelhouse(t)
  await writeFile(join(root, 'sample-1-py3-none-any.whl'), wheel('sample', '1', 'value=42\n'))
  const module = () => {
    const paths = globSync(join(root, '**/sample.py'))
    assert.equal(paths.length, 1)
    return paths[0]
  }
  return { root, module }
}

test('an unchanged package version cannot hide different dependency bytes while reuse is queued', async t => {
  const { module } = await samplePackage(t)
  const skill = { ...plan, runtime: { packages: ['sample==1'] }, files: { 'scripts/sample.py': 'import sample' } }
  const { flow, completed, records } = await serialFixture(t, { design: async () => change(skill) })
  const input = { goal: 'test', policy: 'specified' as const, trial: 'first', expected: 'first A', exact: true }
  const parent = await completed(flow.start(input).id)
  assert.equal(parent.stage, 'ready', parent.error)
  await new Promise(resolve => setImmediate(resolve))
  const blocker = flow.start({ ...input, goal: 'blocker' })
  const reuse = { ...input, trial: 'second', expected: 'second A', reuseSkill: true, parentId: parent.id }
  const queued = flow.start(reuse)
  assert.ok(records.get(queued.id)?.reuseDependencies)
  await flow.pause(queued.id)
  await flow.cancel(blocker.id)
  const installed = module()
  await writeFile(installed, 'value=43\n')
  assert.throws(() => flow.start(reuse), { statusCode: 409 })
  assert.throws(() => flow.resume(queued.id), { statusCode: 409 })
  assert.equal(records.get(queued.id)?.executionHistory?.length ?? 0, 0)
  await writeFile(installed, 'value=42\n')
  const done = await completed(flow.resume(queued.id).id)
  assert.equal(done.stage, 'ready', done.error)
  assert.deepEqual(done.reuseDependencies, queued.reuseDependencies)
})

test('a contrast checks the retained development environment at preview, submission and dispatch', async t => {
  const { registeredTask } = await import('./registered-task-fixture.ts')
  const { fileTask, register } = registeredTask(t)
  const extra = { ...plan, name: 'extra', markdown: plan.markdown.replace(plan.name, 'extra') }
  const calls: boolean[] = []
  const { flow, completed, records } = await serialFixture(t, {
    design: async () => ({ ...change(plan), skills: [plan, extra] }),
    answer: async ({ prompt, skills, files }) => {
      calls.push(!!files?.components)
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length,
        ...(files && { artifacts: { 'out.txt': 'A' } }) }
    },
  })
  const input = { goal: 'test', policy: 'specified' as const, trial: 'public', expected: 'public A', exact: true }
  const parent = await completed(flow.start({
    ...input,
    materialGroups: [{ purpose: 'development', cases: [{ prompt: 'retained', fileTask }] }],
  }).id)
  assert.equal(parent.stage, 'ready', parent.error)
  const variant = { remove: [extra.name] }
  const replay = { ...input, parentId: parent.id, reuseSkill: true, variant }
  calls.length = 0
  register('v2')
  for (const start of [() => flow.previewVariant(parent, variant), () => flow.start(replay)]) {
    assert.throws(start, { statusCode: 409, message: /^对照所需的任务环境不可用或版本已变化/ })
  }
  assert.deepEqual(calls, [])
  register('v1')
  await new Promise(resolve => setImmediate(resolve))
  const blocker = flow.start({ ...input, goal: 'blocker' })
  const queued = flow.start(replay)
  assert.equal(records.get(queued.id)?.stage, 'queued')
  register('v2')
  await flow.cancel(blocker.id)
  const paused = await completed(queued.id)
  assert.equal(paused.stage, 'paused')
  assert.throws(() => flow.resume(queued.id), { statusCode: 409, message: /^任务环境不可用或版本已变化/ })
  assert.deepEqual(calls, [])
  register('v1')
  const next = await completed(flow.resume(queued.id).id)
  assert.equal(next.stage, 'ready', next.error)
  assert.deepEqual(next.taskEnvironments, parent.taskEnvironments)
  assert.deepEqual(calls, [false, false, true, true])
  const zip = unzipSync(records.archive(next.id)!)
  assert.equal(JSON.parse(strFromU8(zip['manifest.json'])).taskEnvironments?.[0]?.id, 'task')
})

test('pending messages block persistent writes at dispatch, withdrawing the request releases the next write', async t => {
  const { registeredTask } = await import('./registered-task-fixture.ts')
  const { fileTask, write, writes } = registeredTask(t)
  let checked = false
  const { flow, completed, app } = await fixture(t, {
    answer: async ({ skills, files }) => {
      if (!checked) {
        checked = true
        flow.message(id, { operationId: messageId, text: '先核对一下。' })
        await write(files!.componentSocket!, true)
        assert.throws(writes, { code: 'ENOENT' })
        const result = await app.inject({
          method: 'POST', url: runs + '/' + id + '/controls',
          payload: { action: 'withdraw_message', messageId },
        })
        assert.equal(result.statusCode, 200, result.body)
        await write(files!.componentSocket!)
      }
      return { output: '', artifacts: { 'out.txt': skills?.length ? 'A' : '?' }, skillRead: !!skills?.length }
    },
  })
  const { id } = flow.start({ goal: 'test', policy: 'specified', trial: 'submit', fileTask })
  const saved = await completed(id)
  assert.equal(saved.stage, 'ready', saved.error)
  assert.equal(writes(), 'W')
  assert.ok(saved.conversation?.messages[0].withdrawnAt)
  assert.ok(saved.activities.some(a => a.text.includes('外部写入未派发')))
})

test('reinstall retries reconcile the original write even after a second pause and a cache mismatch', async t => {
  const { registeredTask } = await import('./registered-task-fixture.ts')
  const { UnconfirmedArtifacts } = await import('../src/unconfirmed-artifacts.ts')
  const { fileTask, write, writes } = registeredTask(t)
  let candidates = 0
  const { flow, completed, records } = await fixture(t, {
    answer: async ({ skills, files }) => {
      if (skills?.length && ++candidates > 1) {
        await write(files!.componentSocket!)
        if (candidates === 2) throw new UnconfirmedArtifacts('模拟收卷中断', { artifacts: {} })
      }
      return { output: '', artifacts: { 'out.txt': skills?.length ? 'A' : '?' }, skillRead: !!skills?.length }
    },
  })
  const first = await completed(flow.start({ goal: 'test', policy: 'specified', trial: 'submit', fileTask, installationTrials: [{}] }).id)
  assert.equal(first.stage, 'failed', first.error)
  const original = first.delivery!.trials![0].executionIds!.candidate
  assert.equal(writes(), 'W')
  first.delivery!.archiveSha256 = 'different-package'
  records.put(first)
  for (let i = 0; i < 2; i++) {
    await new Promise(resolve => setImmediate(resolve))
    const paused = await completed(flow.resume(first.id).id)
    assert.equal(paused.stage, 'paused', paused.error)
    assert.match(paused.error!, /业务站点/)
    assert.deepEqual(paused.executionHistory!.filter(e => e.scope === 'installation').map(e => e.id), [original])
    assert.equal(records.archive(first.id), undefined)
    assert.equal(writes(), 'W')
  }
})

for (const outcome of ['uncertain', 'pass'] as const) {
  test('a sealed installation write is never replayed after a lost row or unverified result, ' + outcome, async t => {
    const { registeredTask } = await import('./registered-task-fixture.ts')
    const { fileTask, write, writes } = registeredTask(t, outcome)
    let candidates = 0
    let failRemoval = true
    const { flow, completed, records } = await fixture(t, {
      answer: async ({ skills, files }) => {
        if (skills?.length && ++candidates > 1) await write(files!.componentSocket!)
        return { output: '', artifacts: { 'out.txt': skills?.length ? 'A' : '?' }, skillRead: !!skills?.length }
      },
      verify: Object.assign(async () => {}, { verifyRemoved: async () => {
        if (failRemoval) throw new Error('模拟卸载失败')
      } }),
    })
    const first = await completed(flow.start({ goal: 'test', policy: 'specified', trial: 'submit', fileTask, installationTrials: [{}] }).id)
    assert.equal(first.stage, 'failed', first.error)
    assert.equal(first.delivery?.smoke, outcome)
    const ticket = first.executionHistory!.at(-1)!
    assert.equal(ticket.status, 'completed')
    assert.ok(ticket.installation?.binding)
    assert.equal(writes(), 'W')
    failRemoval = false
    if (outcome === 'pass') {
      delete first.delivery!.trials
      delete first.delivery!.trial
      records.put(first)
    }
    await new Promise(resolve => setImmediate(resolve))
    const resumed = await completed(flow.resume(first.id).id)
    assert.equal(resumed.stage, 'ready', resumed.error)
    assert.equal(writes(), 'W')
    assert.equal(candidates, 2)
    if (outcome === 'pass') {
      const trial = resumed.delivery?.trials?.[0]
      assert.equal(resumed.executionHistory?.filter(item => item.status === 'reused').length ?? 0, 0)
      assert.equal(trial?.executionIds?.candidate, ticket.id)
      assert.equal(trial?.reusedExecutions?.candidate?.executionId, ticket.id)
      assert.equal(trial?.reusedExecutions?.candidate?.sourceRunId, resumed.id)
      const original = resumed.executionHistory?.find(item => item.id === ticket.id)
      assert.equal(original?.status, 'completed')
      assert.deepEqual(original?.receipt, ticket.receipt)
    } else {
      assert.equal(resumed.delivery?.smoke, 'uncertain')
      assert.equal(resumed.delivery?.trialLinks?.[0].origin, 'reusedGrade')
    }
  })
}

test('component removal compares the full combination against the remainder, without rewriting or changing the checks', async (t) => {
  let decisions = 0
  const counts: number[] = []
  const extra = { ...plan, name: 'extra', markdown: plan.markdown.replace(plan.name, 'extra') }
  const { flow, completed, records } = await fixture(t, {
    design: async () => {
      decisions++
      return { ...change(plan), skills: [plan, extra] }
    },
    answer: async ({ prompt, skills }) => {
      counts.push(skills?.length ?? 0)
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
    },
  })
  const first = await completed(flow.start({
    ...exactTrial,
    materialGroups: [{ purpose: 'development', mandatory: true, cases: [{ prompt: 'extra', expected: 'extra A', exact: true }] }],
  }).id)
  assert.equal(first.plannerThinkingLevel, 'default')
  counts.length = 0
  const next = await completed(
    flow.start({ ...example, parentId: first.id, reuseSkill: true, omitSkill: extra.name }).id,
  )
  assert.equal(next.stage, 'ready')
  assert.equal(decisions, 1)
  assert.deepEqual(counts, [2, 1, 2, 1])
  assert.deepEqual(
    next.contrasts?.[0].report.changes.map((c) => c.name),
    [extra.name],
  )
  assert.deepEqual(
    next.comparisons?.map((c) => c.check),
    first.comparisons?.map((c) => c.check),
  )
  assert.deepEqual(next.skills, [plan])
  assert.deepEqual(next.variant, { remove: [extra.name] })
  assert.equal(records.get(first.id)?.skills?.length, 2)
  assert.throws(
    () =>
      flow.start({
        ...example,
        parentId: first.id,
        trial: 'changed',
        reuseSkill: true,
        omitSkill: extra.name,
      }),
    /相同/,
  )
})

test('thinking levels belong to each run, including preview and component contrasts with unchanged model names', async (t) => {
  const extra = { ...plan, name: 'extra', markdown: plan.markdown.replace(plan.name, 'extra') }
  const actors = new Set<ThinkingLevel | undefined>()
  const planners = new Set<ThinkingLevel | undefined>()
  const { flow, completed, app } = await fixture(t, {
    design: async ({ model }) => {
      planners.add(model.thinkingLevel)
      return { ...change(plan), skills: [plan, extra] }
    },
    answer: async ({ prompt, skills, model }) => {
      actors.add(model.thinkingLevel)
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
    },
  })
  chooseLevels(flow, 'high', 'low')
  const first = await completed(flow.start(exactTrial).id)
  assert.equal(first.stage, 'ready', first.error)
  assert.deepEqual([...planners], ['high'])
  assert.deepEqual([...actors], ['low'])
  const variant = { remove: [extra.name] }
  const reuse = { ...example, parentId: first.id, reuseSkill: true }
  for (const [planner, actor, message] of [
    ['medium', 'low', /定制模型.*思考强度.*high/],
    ['high', 'high', /答题模型.*思考强度.*low/],
  ] as const) {
    chooseLevels(flow, planner, actor)
    assert.throws(() => flow.previewVariant(first, variant), message)
    assert.throws(() => flow.start({ ...reuse, variant }), message)
    assert.throws(() => flow.start({ ...reuse, omitSkill: extra.name }), message)
    const saved = (await app.inject({ method: 'GET', url: runs + '/' + first.id })).json()
    assert.equal(saved.plannerThinkingLevel, 'high')
    assert.equal(saved.actorThinkingLevel, 'low')
  }
  // Ordinary reuse executes both sides from scratch with the current settings.
  assert.equal((await completed(flow.start(reuse).id)).actorThinkingLevel, 'high')
  chooseLevels(flow, 'high', 'low')
  const replay = await completed(flow.start({ ...reuse, variant }).id)
  assert.equal(replay.stage, 'ready', replay.error)
  assert.equal(replay.actorThinkingLevel, 'low')
  assert.equal(replay.plannerThinkingLevel, 'high')
})

test('actor thinking support follows the selected harness on start and resume', async (t) => {
  const levels: (ThinkingLevel | undefined)[] = []
  const { flow, completed, records } = await fixture(t, {
    actors: {
      pi: {
        answer: async ({ model, prompt, skills }) => {
          levels.push(model.thinkingLevel)
          return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
        },
        verify: async () => {},
      },
    },
  })
  flow.runtime.status.harnesses.push({ id: 'pi', versions: ['fixture'] })
  chooseLevels(flow, 'default', 'on', 'mimo-v2.6-flash')
  assert.throws(() => flow.start({ ...example, harness: 'codex' }), /Codex.*Responses.*思考强度/)
  assert.deepEqual(records.list(), [])
  const run = await completed(flow.start({ ...example, harness: 'pi' }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.ok(levels.length && levels.every((level) => level === 'on'))
  records.put({ ...run, id: 'old-wire', harness: 'codex', actorWireApi: undefined, stage: 'paused', resumable: true })
  assert.throws(() => flow.resume('old-wire'), /Codex.*Responses.*思考强度/)
})

test('actor protocol is validated before enqueue and pinned through dispatch, history, continuations and resume', async (t) => {
  const harness = 'deepseek-harness'
  const chat = 'openai-completions'
  const responses = 'openai-responses'
  const calls: unknown[] = []
  const { app, flow, completed, records } = await fixture(t, {
    actors: {
      [harness]: {
        answer: async ({ model, prompt, skills }) => {
          calls.push(model.wireApi)
          return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
        },
        verify: async () => {},
      },
    },
  })
  const status = flow.runtime.status
  status.harnesses.unshift({ id: harness, versions: ['fixture'], wireApis: [responses, chat] })
  chooseLevels(flow, 'default', 'low', 'glm-5.4')
  assert.throws(() => flow.start({ ...example, harness }), /DeepSeek Harness.*Responses.*思考强度/)
  for (const [id, actorWireApi] of [['codex', chat], [harness, 'unknown'], [harness, null]]) {
    assert.equal((await app.inject({ method: 'POST', url: runs, payload: { ...example, harness: id, actorWireApi } })).statusCode, 400)
  }
  assert.equal(records.list().length, 0)
  const created = await app.inject({ method: 'POST', url: runs, payload: { ...example, harness, actorWireApi: chat } })
  assert.equal(created.statusCode, 202, created.body)
  const first = await completed(created.json().id)
  assert.equal(first.stage, 'ready', first.error)
  assert.equal(first.actorWireApi, chat)
  assert.equal(records.list()[0].actorWireApi, chat)
  const continuation = await completed(flow.start({ ...example, parentId: first.id }).id)
  assert.equal(continuation.actorWireApi, chat)
  assert.deepEqual([...new Set(calls)], [chat])
  chooseLevels(flow, 'default', 'high', 'glm-5.4')
  calls.length = 0
  const second = await completed(flow.start({ ...example, harness }).id)
  assert.equal(second.actorWireApi, responses)
  assert.deepEqual([...new Set(calls)], [responses])
  const resume = { ...second, stage: 'paused' as const, resumable: true }
  records.put({ ...resume, id: 'missing-wire', actorWireApi: undefined })
  assert.throws(() => flow.resume('missing-wire'), /缺少原答题协议/)
  records.put({ ...resume, id: 'wrong-wire', actorWireApi: chat })
  assert.throws(() => flow.resume('wrong-wire'), /答题环境/)
  assert.throws(() => flow.start({ ...example, parentId: second.id, actorWireApi: chat,
    reuseSkill: true, variant: { remove: [plan.name] } }), /原答题协议/)
})

test('history is opt-in, and withdrawing an inspected release leaves the session usable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hg-history-'))
  const env = process.env
  process.env = { ...env, HG_CUSTOMIZATION_DIR: root, HG_CUSTOMIZATION_PROJECT_LIBRARY: join(root, 'shared') }
  const registry = new Registry()
  t.after(async () => {
    registry.close()
    process.env = env
    await rm(root, { recursive: true, force: true })
  })
  const source = 'synthetic'
  function release(body: string) {
    const { trial, ...skill } = plan
    skill.markdown += body + '\n'
    const [key] = registry.draft({ kind: 'local', source }, [
      { skill, source, componentSha256: componentDigest(skill) },
    ])
    assert.ok(registry.change(key, 'published'))
    return registry.get(key)!.entry
  }
  const old = release('Earlier rule')
  const current = release('Updated rule')
  const { flow, app, completed } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, [])
      assert.ok(!JSON.stringify(session.context).includes(old.id))
      const query = { query: plan.name }
      assert.ok(!JSON.stringify(await call('search_skills', query)).includes(old.id))
      const entries = await call('search_skills', { ...query, includeHistory: true })
      assert.equal(entries.find((entry: { id: string }) => entry.id === old.id).historical, true)
      assert.match((await call('inspect_skill', { id: old.id })).markdown, /Earlier rule/)
      assert.ok(registry.change(old.key, 'withdrawn'))
      assert.match((await call('read_skill_file', { id: old.id, path: 'LICENSE' })).error, /撤回/)
      assert.match((await call('inspect_skill', { id: old.id })).error, /撤回/)
      await call('prepare_trial', { baseline: true })
      const result = await call('propose_candidate', {
        catalogIds: [current.id],
        reason: 'Use current rule.',
        hypothesis: prediction,
      })
      assert.equal(result.installed[0].catalog.id, current.id)
      await call('finish', { candidate: 1, reason: 'Keep current version.' })
    },
  })
  const visible = (query: string) => app.inject({ url: '/api/customization/status' + query })
  assert.ok(!(await visible('')).body.includes(old.id))
  assert.ok((await visible('?includeHistory=1')).body.includes(old.id))
  const run = await completed(flow.start({ ...example, policy: 'trial' }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.skills![0].origin?.id, current.id)
  assert.deepEqual(
    run.steps?.flatMap((s) => s.catalogRead ?? []),
    [{ id: old.id, path: 'SKILL.md' }],
  )
  assert.ok(!(await visible('?includeHistory=1')).body.includes(old.id))
})

test('the planner and HTTP route use the same grouped changes', async (t) => {
  const { app, flow, completed } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, [])
      await call('prepare_trial', { baseline: true })
      const author = ['router', 'audit', 'rules'].map((name) => ({
        name,
        description: 'Process store orders',
        summary: 'Run ' + name,
        body: 'Follow store policy for ' + name + '.',
      }))
      const attempt = {
        reason: 'Add routing rules',
        author,
        authoredPlugin: { name: 'bookshop', version: '2.1.0' },
      }
      const full = await call('propose_candidate', { ...attempt, hypothesis: prediction })
      assert.equal(full.candidate, 1)
      assert.deepEqual(
        full.installed.map((item: { selection: string }) => item.selection),
        ['project', 'project', 'project'],
      )
      const diff = await call('compare_variant', {
        candidate: 1,
        reason: 'Test in isolation',
        remove: ['audit', 'rules'],
      })
      assert.deepEqual(diff.skills, ['router'])
      assert.equal(diff.report.checks.length, 1)
      await call('finish', { candidate: 1, reason: 'Keep original combination' })
    },
  })
  const first = await completed(flow.start(exactTrial).id)
  assert.equal(first.stage, 'ready', first.error)
  assert.deepEqual(
    first.skills?.map((c) => c.plugin?.name),
    ['bookshop', 'bookshop', 'bookshop'],
  )
  const payload = {
    goal: first.goal,
    trial: first.trial,
    reuseSkill: true,
    parentId: first.id,
    variant: { remove: ['audit', 'rules'] },
  }
  const preview = (body: object) =>
    app.inject({ method: 'POST', url: runs + '/' + first.id + '/preview-variant', payload: body })
  const existing = flow.records.list()
  const plan = await preview({ variant: payload.variant })
  assert.equal(plan.statusCode, 200, plan.body)
  assert.deepEqual(plan.json(), { components: ['router'] })
  for (const invalid of [
    {},
    { variant: {} },
    { variant: payload.variant, trial: 'different' },
    { variant: { remove: ['not-installed'] } },
    { variant: { remove: ['audit', 'router', 'rules'] } },
    { variant: { replace: [{ name: 'rules', catalogId: 'withdrawn@1' }] } },
  ])
    assert.equal((await preview(invalid)).statusCode, 400)
  assert.deepEqual(flow.records.list(), existing)
  assert.equal(flow.busy, false)
  const post = (request: object) => app.inject({ method: 'POST', url: runs, payload: request })
  for (const invalid of [
    { ...payload, variant: {} },
    { ...payload, expected: 'different' },
    { ...payload, exact: false },
    { ...payload, reference: 'different' },
    { ...payload, policy: 'trial' },
    { ...payload, omitSkill: 'rules' },
  ])
    assert.equal((await post(invalid)).statusCode, 400)
  const accepted = await post(payload)
  assert.equal(accepted.statusCode, 202, accepted.body)
  const replay = await completed(accepted.json().id)
  assert.equal(replay.stage, 'ready', replay.error)
  assert.equal(replay.expected, first.expected)
  assert.equal(replay.exact, first.exact)
  assert.equal(replay.contrasts?.[0].report.checks.length, first.comparisons?.length)
  assert.deepEqual(replay.contrasts?.[0].report.changes, first.contrasts?.[0].report.changes)
})

test('only confirmed public examples carry forward while project rules stay unchanged', async (t) => {
  const views: string[][] = []
  const { flow, completed, records, engines } = await fixture(t, {
    design: async ({ publicExamples }) => {
      views.push(publicExamples?.map((c) => c.prompt) ?? [])
      return change(plan)
    },
  })
  const run = async (trial: string, parentId?: string, goal = 'same') =>
    completed(flow.start({ ...(parentId ? { exact: true } : exactTrial), goal, trial, parentId, expected: trial + ' A' }).id)
  const first = await run('first')
  const second = await run('second', first.id)
  const published = { ...first, ...citedDocuments('old', 'new') }
  const target: Run = { ...second, ...citedDocuments('old', 'new') }
  const tasks = trials(
    target,
    published,
    records,
    engines,
    { model, signal: new AbortController().signal },
    () => {},
  )
  assert.deepEqual(tasks.history.map((c) => c.prompt), ['first'])
  target.selectedAttempt = 2
  assert.equal(tasks.history.length, 0)
  target.selectedAttempt = 0
  assert.equal(tasks.history.length, 0)
  // Downloads that neither version cites do not change the effective rules.
  published.selectedAttempt = 0
  assert.deepEqual(tasks.history.map((c) => c.prompt), ['first'])
  records.put({ ...first, stage: 'unchanged', id: 'corrected-parent', parentId: first.id, expected: 'corrected answer' })
  target.parentId = 'corrected-parent'
  assert.deepEqual(tasks.history, [])
  const third = await run('third', second.id)
  assert.deepEqual(
    third.comparisons?.map((c) => c.check.prompt),
    ['third'],
  )
  const changed = await run('fourth', third.id, 'new requirements')
  assert.equal(changed.comparisons?.length, 1)
  assert.deepEqual(views, [[], ['first'], ['second'], []])
})

test('a public authoring correction stays with Pi while a failed private handoff resumes outside its session', async (t) => {
  const trace: string[] = []
  const goal = '分流码输出须逐字一致。'
  let trials = 0,
    validations = 0,
    reviews = 0,
    executions = 0
  const { flow, completed } = await fixture(t, {
    designChecks: async ({ feedback }) => {
      ++trials
      if (trials === 1) throw new SubmissionIssue('出题结果缺少完整题目。')
      assert.match(feedback!, /缺少完整题目/)
      return { development: task('trial'), criteria: ['A'] }
    },
    createTask: async () => {
      ++validations
      return task('reserved-data')
    },
    reviewTask: async ({ check, requirements }) => {
      if (check.prompt === 'reserved-data' && ++reviews === 1)
        throw new SubmissionIssue('reserved-data 参数未通过格式检查。')
      return { status: 'accept', reason: 'OK', covers: requirements, literalBasis: goal }
    },
    answer: async ({ prompt }) => {
      executions++
      return { output: prompt + ' A', skillRead: null }
    },
    session: async (session) => {
      const call = agentCalls(session, trace)
      assert.match((await call('prepare_trial', { baseline: true })).error, /缺少完整题目/)
      assert.equal((await call('prepare_trial', { baseline: true })).verdict.status, 'pass')
      const decision = { candidate: 0, reason: '已核对' }
      await call('finish', decision)
      assert.equal(session.isDone(), true)
      assert.equal(validations, 0)
    },
    acceptanceSession: async (session) => {
      const call = fieldCalls(session)
      const before = await call('acceptance_state', {})
      if (!before.conditions?.length) {
        await call('record_assessment', { conditions: [{ ...criterion('分流规则'), requirement: goal }] })
      }
      const res = await call('run_probe', { reviewDraft: true, baseline: true, conditionIds: ['C1'], purpose: '核对新输入' })
      if (res.error) throw new Error('独立验题尚未完成')
      const state = await call('acceptance_state', {})
      const proof = state.proofs.find((item: { comparison: number }) => item.comparison === 2)
      assert.ok(proof, JSON.stringify(state.proofs))
      const sub = await call('submit_assessment', { findings: [], limitations: [], disputes: [], results: [reviewResult('C1', proof.id)] })
      assert.ok(session.isDone(), JSON.stringify(sub))
    },
  })
  const paused = await completed(flow.start({ goal, deliveryReview: true }).id)
  assert.equal(paused.stage, 'failed', paused.error)
  assert.equal(paused.phase, 'evaluation')
  assert.equal(paused.resumable, true)
  assert.doesNotMatch(JSON.stringify([paused.error, paused.activities, paused.steps]), /reserved-data/)
  const before = trace.length
  await new Promise(resolve => setImmediate(resolve))
  const run = await completed(flow.resume(paused.id).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(validations, 1)
  assert.equal(reviews, 2)
  assert.equal(executions, 2)
  assert.equal(trace.length, before)
  assert.deepEqual(
    run.steps?.map((s) => s.outcome),
    ['error', 'done', 'done'],
  )
  assert.doesNotMatch(trace.join(''), /reserved-data/)
})

test('user-supplied development examples execute directly without reviewTask across policies', async (t) => {
  const calls: string[] = []
  const { flow, completed } = await fixture(t, {
    reviewTask: async ({ kind }) => {
      calls.push(String(kind))
      return { status: 'accept', reason: 'reviewed' }
    },
  })
  const specified = await completed(flow.start({ ...exactTrial, recommendationRequest: 'required', policy: 'specified' }).id)
  assert.equal(specified.stage, 'ready', specified.error)
  assert.equal(specified.selectionRationale?.decision, 'adopt')
  assert.equal(specified.delivery?.status, 'unverified')
  assert.deepEqual(calls, [])
  assert.ok(specified.comparisons?.every((row) => !row.review))
  assert.deepEqual(
    specified.comparisons?.map((c) => c.candidateVerdict?.status),
    ['pass'],
  )
  await completed(flow.start({ ...exactTrial, policy: 'specified', exact: false }).id)
  assert.deepEqual(calls, [])
  await completed(flow.start({ ...example, expected: example.trial + ' A', exact: true, policy: 'independent', deliveryReview: true }).id)
  assert.deepEqual(calls, [])
})

test('the API preserves input spelling and whitespace even when the grading rules are identical', async (t) => {
  const { app, completed } = await fixture(t, {
    reviewTask: async () => assert.fail('explicit exact checks should not need a model'),
  })
  const [trial, prompt, ...more] = ['A', 'Ａ', 'a', 'a b', 'a  b', ' A ', '-1', '1', '12', '1.2']
  const check = (prompt: string) => ({ prompt, expected: prompt + ' A', exact: true })
  const payload = {
    goal: '逐字保留原文并追加指定后缀',
    trial, expected: check(trial).expected, exact: true, policy: 'specified',
    materialGroups: [{ purpose: 'development', cases: [prompt, ...more].map(check) }],
  }
  const response = await app.inject({ method: 'POST', url: runs, payload })
  assert.equal(response.statusCode, 202)
  const run = await completed(response.json().id)
  assert.equal(run.stage, 'ready', run.error)
  assert.deepEqual(run.comparisons?.map((r) => r.check.prompt), [trial, prompt, ...more])
  assert.ok(run.comparisons?.every((r) => r.candidateVerdict?.status === 'pass'))
})

test('a manifest-only trial reports its limits without exposing file data', async t => {
  const paths = ['private-order.txt', 'private-report.txt']
  const { flow, completed, visible } = await fixture(t, {
    answer: async ({ files, skills }) => ({
      output: '', skillRead: !!skills?.length,
      artifacts: Object.fromEntries(files!.outputs.map(path => [path, skills?.length ? 'filled' : 'empty'])),
    }),
    grade: async () => { throw new Error('an inventory does not need a text judge') },
  })
  const run = await completed(flow.start({
    goal: '准备交付文件', trial: '按这批订单制作清单', policy: 'specified',
    fileTask: { inputs: { 'in.txt': 'public-data' }, deliverables: paths, presenceOnly: paths, outputs: {} },
  }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.comparisons!.length, 1)
  const [trial] = run.comparisons!
  assert.deepEqual([trial.originalVerdict?.status, trial.candidateVerdict?.status], ['pass', 'pass'])
  const grading = run.activities.filter(a => a.trace?.work === 'grading')
  const publicEvents = grading.filter(a => a.trace?.caseNo === 1)
  assert.ok(publicEvents.some(a => a.trace?.state === 'started'))
  assert.ok(publicEvents.some(a => a.trace?.state === 'completed'))
  assert.ok(publicEvents.some(a => !a.trace?.state))
  for (const event of publicEvents) {
    assert.match(event.text, /仅核对交付文件清单/)
    assert.match(event.text, /2 个文件按约定不单独检查内容/)
    assert.deepEqual(event.trace?.fileGrading, {
      declaredFiles: 2, filesWithCriteria: 0, presenceOnly: 2, uncheckedFiles: 0, reply: 'optional', replyContent: 'none',
      service: 'none', environment: false, script: false,
    })
  }
  assert.doesNotMatch(JSON.stringify(grading), /private-|filled|empty|public-data|uncertain/)
  assert.doesNotMatch(visible.join(''), /fileGrading/)
})

test('ungraded file preview explicitly skips even the inventory check', async t => {
  const { flow, completed } = await fixture(t)
  const run = await completed(flow.start({
    goal: '准备交付文件', trial: '制作清单', policy: 'trial',
    fileTask: { inputs: {}, deliverables: ['public.txt'], outputs: {} },
  }).id)
  assert.equal(run.stage, 'ready', run.error)
  const [row] = run.comparisons!
  assert.equal(row.sample?.scored, false)
  assert.equal(row.grading, undefined)
  assert.equal(row.originalVerdict?.ungraded, true)
  assert.equal(row.candidateVerdict?.ungraded, true)
  assert.ok(commissionProgress(run).requirements.some(item => item.missing > 0))
  assert.ok(run.executionHistory?.length && run.executionHistory.every(item => !item.grading))
  assert.ok(run.activities.some(event => event.text.includes('未核对交付清单')))
  assert.ok(run.activities.every(event => !event.trace?.fileGrading))
})

test('a file trial and its reinstallation use the requested harness without exposing expected artifacts', async (t) => {
  const seen: string[] = []
  const { app, completed, flow } = await fixture(t, {
    answer: async () => {
      throw new Error('wrong harness')
    },
    actors: {
      pi: {
        answer: async (input) => {
          seen.push(JSON.stringify(input))
          assert.deepEqual(input.files!.outputs, ['out.csv'])
          const artifacts: Record<string, string> = {}
          if (input.skills?.length) artifacts['out.csv'] = 'result\nPUBLIC_RESULT'
          return {
            output: '',
            skillRead: !!input.skills?.length,
            artifacts,
          }
        },
        verify: async () => {},
      },
    },
    verify: async () => {
      throw new Error('wrong installer')
    },
    grade: async () => {
      throw new Error('text grader must not run')
    },
  })
  flow.runtime.status.harnesses = [{ id: 'pi', versions: ['1.10.0'] }]
  const file = (id: string, result: string) => ({
    inputs: { 'id.txt': id },
    outputs: { 'out.csv': 'result\n' + result },
  })
  const payload = {
    goal: '归类',
    trial: '按规则处理',
    harness: 'pi',
    fileTask: file('x', 'PUBLIC_RESULT'),
    installationTrials: [{}],
  }
  const submit = (body: unknown) =>
    app.inject({
      method: 'POST',
      url: runs,
      payload: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    })
  const reply = await submit(payload)
  assert.equal(reply.statusCode, 202)
  const done = await completed(reply.json().id)
  assert.equal(done.stage, 'ready', done.error)
  assert.equal(done.harnessVersion, '1.10.0')
  assert.deepEqual(
    done.comparisons!.map((c) => [c.originalVerdict?.status, c.candidateVerdict?.status]),
    [['fail', 'pass']],
  )
  assert.doesNotMatch(seen.join(''), /PUBLIC_RESULT/)
  assert.equal(seen.length, 3)
  assert.equal(done.delivery?.smoke, 'pass')
  assert.equal(
    (await submit({ ...payload, fileTask: { inputs: {}, outputs: { '../pwn': 'no' } } })).statusCode,
    400,
  )
  assert.equal((await submit({ ...payload, harnessVersion: 'wrong' })).statusCode, 400)
})

test('resume after pausing during a private answer keeps the frozen candidate, completed side and grade work', async (t) => {
  const waiting = Promise.withResolvers<void>()
  const calls: string[] = []
  const { flow, app, completed, visible } = await fixture(t, {
    answer: async ({ prompt, skills, signal }) => {
      const key = prompt + (skills?.length ? ' candidate' : ' original')
      calls.push(key)
      if (key === 'new task candidate' && calls.filter((x) => x === key).length === 1) {
        waiting.resolve()
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
      }
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
    },
    reviewTask: checkCoverage,
    acceptanceSession: async (session) => {
      const call = fieldCalls(session)
      const before = await call('acceptance_state', {})
      if (!before.conditions?.length) {
        await call('record_assessment', { conditions: [{ ...criterion('分流规则'), requirement: example.goal }] })
      }
      const state = await openedReview(call)
      let proof = state.proofs?.find((p: { comparison: number }) => p.comparison === 2)
      if (!proof) {
        const res = await call('run_probe', {
          baseline: true, conditionIds: ['C1'], purpose: '核对新输入',
          prompt: 'new task', scoring: exactCondition('new task A'),
        })
        assert.equal(res.error, undefined, JSON.stringify(res))
        const after = await openedReview(call)
        proof = after.proofs?.find((p: { comparison: number }) => p.comparison === 2)
      }
      await call('submit_assessment', { findings: [], limitations: [], disputes: [], results: [reviewResult('C1', proof.id)] })
    },
  })
  flow.runtime.modelRoute = 'original'
  chooseLevels(flow, 'high', 'low')
  const id = flow.start({ ...example, deliveryReview: true }).id
  await waiting.promise
  const action = (method: string) =>
    app.inject({ method: 'POST', url: runs + '/' + id + '/' + method, payload: {} })
  const paused = (await action('pause')).json()
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.phase, 'evaluation')
  assert.equal(paused.resumable, true)
  assert.equal(paused.comparisons[1].kind, 'validation')
  assert.doesNotMatch(JSON.stringify(paused), /new task/)
  const saved = flow.records.get(id)!.comparisons![1]
  assert.ok(saved.original)
  assert.equal(saved.candidate, undefined)
  const before = visible.length
  flow.runtime.status.actor = 'different'
  assert.equal((await action('resume')).statusCode, 409)
  chooseLevels(flow, 'high', 'low')
  flow.runtime.modelRoute = 'another service'
  assert.equal((await action('resume')).statusCode, 409)
  flow.runtime.modelRoute = 'original'
  chooseLevels(flow, 'default', 'low')
  assert.equal((await action('resume')).statusCode, 409)
  chooseLevels(flow, 'high', 'default')
  assert.equal((await action('resume')).statusCode, 409)
  chooseLevels(flow, 'high', 'low')
  assert.equal((await action('resume')).statusCode, 202)
  const ready = await completed(id)
  assert.equal(ready.stage, 'ready', ready.error)
  assert.equal(ready.resumable, false)
  assert.equal((await action('resume')).statusCode, 409)
  assert.equal(visible.length, before)
  assert.equal(calls.filter((x) => x === 'new task original').length, 1)
  assert.equal(calls.length, 5)
  assert.equal(ready.delivery?.trial, undefined)
  assert.ok(ready.elapsedMs! >= paused.elapsedMs)
})

test('resume a public trial in another service process from the saved candidate', async (t) => {
  const waiting = Promise.withResolvers<void>()
  let originals = 0
  let first = true
  const { flow, db, visible } = await fixture(t, {
    answer: async ({ signal, skills, prompt }) => {
      if (!skills?.length) originals++
      else if (first) {
        first = false
        waiting.resolve()
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
      }
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
    },
  })
  const run = flow.start(example)
  await waiting.promise
  await flow.close()
  const paused = flow.records.get(run.id)!
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.editingAttempt, 1)
  assert.equal(paused.selectedAttempt, undefined)
  assert.equal(paused.versionKind, undefined)
  assert.equal(paused.skills, undefined)
  assert.equal(paused.steps?.at(-1)?.outcome, 'interrupted')
  // A crash leaves the last pre-abort snapshot. Recovery must not call the model.
  flow.records.put({ ...paused, stage: 'comparing', resumedAt: paused.updatedAt })
  const records = new Records(db)
  const next = new Workflow(flow.runtime, records, {
    ...flow.engines,
    async session(session) {
      const call = agentCalls(session, visible)
      const { resume } = session.context as { resume: { editingCandidate: number } }
      assert.equal(resume.editingCandidate, 1)
      // The proposal was saved before the interruption. Only the missing
      // measurement is requested again, using the original version.
      await call('check_candidate', { candidate: resume.editingCandidate })
      await call('finish', { candidate: resume.editingCandidate, reason: '恢复后已完成同一候选的公开试用。' })
    },
  })
  try {
    assert.equal(records.get(run.id)?.stage, 'paused')
    assert.equal(originals, 1)
    const result = Promise.withResolvers<Run>()
    records.watch(run.id, (r) => {
      if (terminal(r.stage)) result.resolve(r)
    })
    next.resume(run.id)
    assert.throws(() => next.resume(run.id), /只能继续/)
    const ready = await result.promise
    assert.equal(ready.stage, 'ready', ready.error)
    assert.equal(ready.attempts?.length, 1)
    assert.equal(originals, 1)
    assert.match(visible.join(''), /resume/)
  } finally {
    await next.close()
    records.close()
  }
})

test('retry after installer failure resumes at installation and runs only the public smoke check', async (t) => {
  let n = 0
  const { flow, completed } = await fixture(t, {
    verify: async () => {
      if (++n === 1) throw new Error('重装暂不可用')
    },
  })
  const failed = await completed(flow.start({ ...example, installationTrials: [{}] }).id)
  assert.equal(failed.stage, 'failed')
  assert.equal(failed.phase, 'packaging')
  assert.equal(failed.resumable, true)
  await new Promise((resolve) => setImmediate(resolve))
  flow.engines.session = async () => {
    throw new Error('must not restart')
  }
  const answer = flow.engines.actors.codex!.answer
  const calls: string[] = []
  flow.engines.actors.codex!.answer = async (input) => {
    calls.push(input.prompt)
    assert.equal(input.skills?.length, 1)
    return answer(input)
  }
  const run = await completed(flow.resume(failed.id).id)
  assert.equal(n, 2)
  assert.deepEqual(calls, [example.trial])
  assert.equal(run.stage, 'ready', run.error)
})

test('ungraded preview makes no request for a grader, reviewer or independent task', async (t) => {
  const forbidden = async (): Promise<never> => {
    throw new Error('unexpected model call')
  }
  const { flow, completed } = await fixture(t, {
    answer: async ({ skills }) => ({ output: '相同回答', skillRead: !!skills?.length }),
    grade: forbidden,
    reviewTask: forbidden,
    designChecks: forbidden,
    createTask: forbidden,
  })
  const run = await completed(flow.start({ ...example, policy: 'trial' }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.comparisons?.length, 1)
  const [row] = run.comparisons!
  assert.equal(row.candidateVerdict?.status, 'uncertain')
  assert.equal(row.candidateVerdict?.ungraded, true)
  assert.equal(row.candidateVerdict?.reusedFrom, undefined)
  assert.equal(row.grading, undefined)
  assert.equal(row.candidate?.output, row.original?.output)
  assert.ok(run.candidate?.output)
  assert.equal(run.delivery?.smoke, undefined)
  assert.equal(run.delivery?.business, undefined)
  assert.equal(run.delivery?.trials, undefined)
  assert.equal(run.delivery?.report?.task.status, 'not-applicable')
})

test('specified and repair check distinct business requirements, baseline choice remains project local', async (t) => {
  const { flow, completed, records } = await fixture(t, {
    answer: async ({ skills = [], prompt }) => ({
      output: prompt + (skills.length ? ' A' : ' ?'),
      skillRead: !!skills.length,
    }),
    createTask: async () => assert.fail('no invented holdouts for explicit requirements'),
  })
  const base = await completed(flow.start({ ...exactTrial, recommendationRequest: 'required', policy: 'repair' }).id)
  assert.equal(base.selectionRationale?.decision, 'adopt')
  assert.equal(base.delivery?.status, 'unverified')
  assert.throws(() => flow.start({ ...exactTrial, baselineId: base.id }), /本项目/)
  const other = await completed(flow.start({ ...exactTrial, policy: 'specified' }).id)
  assert.throws(() => flow.start({ parentId: other.id, baselineId: base.id }), /本项目/)
  flow.engines.session = async (session) => {
    const call = agentCalls(session, [])
    const trial = await call('prepare_trial', { baseline: true })
    assert.equal(trial.verdict.status, 'pass')
    assert.equal(trial.original.skillRead, true)
    await call('finish', { candidate: 0, reason: '保留起始版本', recommendation: 'keep' })
  }
  const keep = await completed(
    flow.start({ policy: 'specified', parentId: base.id, baselineId: base.id }).id,
  )
  assert.equal(keep.stage, 'unchanged', keep.error)
  assert.equal(keep.selectionRationale?.decision, 'keep')
  assert.equal(records.select(keep), undefined, 'keeping an unverified baseline cannot bypass selection checks')
  assert.equal(records.archive(keep.id), undefined)
})

test('a failed public task limits recommendations while a technically verified package stays available for repair', nativeFixture('codex'), async (t) => {
  let replay = false
  let removed = 0
  const { flow, completed, records, app } = await fixture(t, {
    localCodex: true,
    verify: Object.assign(
      async () => {
        replay = true
      },
      {
        verifyRemoved: async () => {
          removed++
        },
      },
    ),
    answer: async ({ prompt, skills = [] }) => ({
      output: prompt + (skills.length && !replay ? ' A' : ' ?'),
      skillRead: !!skills.length,
    }),
  })
  const r = await completed(flow.start({ ...exactTrial, installationTrials: [{}] }).id)
  assert.equal(r.stage, 'ready', r.error)
  assert.equal(r.delivery?.smoke, 'fail')
  assert.equal(r.delivery?.remove, 'pass')
  assert.equal(removed, 1)
  assert.ok(r.delivery?.counterevidence?.length)
  assert.equal(r.resumable, false)
  assert.throws(() => flow.resume(r.id), /暂停或中断/)
  assert.ok(r.downloadUrl)
  const download = await app.inject({ url: r.downloadUrl })
  assert.equal(download.statusCode, 200)
  assert.deepEqual(download.rawPayload, records.archive(r.id))
})

test(
  'a background calculation can support a component without shipping the research transcript',
  {
    skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'set HG_BWRAP_BIN or HG_CODEX_BIN',
  },
  async (t) => {
    const { flow, completed, records } = await fixture(t, {
      designTool: (input) => ({ ...designTool(input), parse: async () => change(plan) }),
      session: async (session) => {
        const call = agentCalls(session, [])
        await call('prepare_trial', { baseline: true })
        const { job } = await call('analyze_python', { code: 'print(93 * 7)', background: true })
        const { result } = await call('wait_research_job', { id: job.id })
        const proposal = {
          reason: '按核算结果处理',
          hypothesis: prediction,
          citations: [{ component: plan.name, evidenceId: 'made-up', claim: '用于分流的公开阈值核算' }],
        }
        const rejected = await call('propose_candidate', proposal)
        assert.match(rejected.error, /list_evidence/)
        proposal.citations[0].evidenceId = result.evidenceId
        const { candidate } = await call('propose_candidate', proposal)
        await call('finish', { candidate, reason: '完成公开试用' })
      },
    })
    const run = await completed(flow.start({ ...exactTrial, policy: 'specified' }).id)
    assert.equal(run.stage, 'ready', run.error)
    assert.equal(run.evidence?.[0].excerpt, '651\n')
    assert.equal(run.researchJobs?.[0].status, 'done')
    assert.equal(run.attempts?.length, 1)
    assert.equal(run.attempts![0].citations![0].evidenceId, run.evidence![0].id)
    const archive = unzipSync(records.archive(run.id)!)
    assert.ok(!Object.values(archive).some((f) => strFromU8(f).includes('93 * 7')))
  },
)

const deliveryGoal = '保留业务编号，按规则分流。'

const checkCoverage: NonNullable<Engines['reviewTask']> = async ({ requirements }) => ({
  status: 'accept',
  reason: 'checked',
  covers: requirements,
})
const criterion = (description: string) => ({
  requirement: deliveryGoal,
  description,
  method: '对真实输出逐项核对',
  scope: 'required',
  kind: 'behavior',
})
function exactCondition(expected: string) {
  return { criteria: [{ id: 'result', kind: 'text', requirement: 'C1', expected }] }
}
async function openedReview(call: ReturnType<typeof fieldCalls>) {
  return await call('acceptance_state', {})
}
async function verifiedPair(
  call: ReturnType<typeof fieldCalls>,
  comparison = 2,
  paired = true,
) {
  const cites = paired ? [`E${comparison}C`, `E${comparison}O`] : [`E${comparison}C`]
  await call('inspect_records', { cites })
  return {
    findings: [
      paired
        ? { area: 'replacement', action: 'replace', text: '同题对照表明定制版更优。', evidence: cites }
        : { area: 'reuse', action: 'use', text: '定制版在该场景下表现满足要求。', evidence: cites },
    ],
    limitations: [],
    disputes: [],

  }
}
const reviewResult = (id: string, proofId?: string, status: 'passed' | 'failed' | 'missing' = 'passed') =>
  status === 'missing'
    ? { id, status, reason: '缺少合适样本' }
    : { id, status, reason: '已按独立实测核验', ...(proofId ? { proofIds: [proofId] } : {}) }

test('a request saving requirement is interpreted once by the author and measured on review executions', async t => {
  const quote = '答题模型每题平均请求次数至少减少 1 次。'
  const { flow, completed, records, visible } = await fixture(t, {
    reviewTask: checkCoverage,
    designTool,
    session: async session => {
      const call = agentCalls(session, [])
      const record = await call('record_requirements', { efficiency: [{
        metric: 'requests', role: 'objective', quote, comparison: 'paired', statistic: 'mean',
        scope: 'review', window: 'answer', unit: 'inputs', includeFailures: true,
        normalized: { value: '1', unit: 'requests' }, rationale: '按独立复核输入比较答题模型请求次数。',
      }] })
      assert.ok(!record.error, JSON.stringify(record))
      await call('prepare_trial', { baseline: true })
      await call('propose_candidate', trialProposal)
      await call('finish', { candidate: 1, reason: '核对答题效率。' })
    },
    answer: async ({ prompt, skills }) => ({
      output: prompt + ' A', skillRead: !!skills?.length,
      usage: { requests: skills?.length ? 1 : 2, reportedRequests: 1, input: 12, output: 3 },
    }),
    acceptanceSession: async session => {
      const call = fieldCalls(session)
      await call('record_assessment', { conditions: [criterion('分流规则')] })
      const res = await call('run_probe', {
        baseline: true, conditionIds: ['C1'], purpose: '核对分流规则',
        prompt: 'private-pair', scoring: exactCondition('private-pair A'),
      })
      assert.equal(res.error, undefined, JSON.stringify(res))
      const state = await openedReview(call)
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      await call('submit_assessment', { ...await verifiedPair(call), results: [reviewResult('C1', proof.id)] })
    },
  })
  const run = await completed(flow.start({ goal: deliveryGoal + quote, trial: 'public', deliveryReview: true }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.assessment?.comparison, 'tie')
  assert.equal(run.assessment?.gains, 0)
  const requests = run.assessment?.efficiency?.find(item => item.metric === 'requests')
  assert.equal(requests?.pairs, 1)
  assert.equal(requests?.delta, -1)
  assert.equal(requests?.status, 'met')
  assert.equal(run.delivery?.status, 'unverified')
  assert.doesNotMatch(visible.join(''), /private-(pair|rationale)/)
  for (const file of Object.values(unzipSync(records.archive(run.id)!)))
    assert.doesNotMatch(strFromU8(file), /private-(pair|rationale)/)
})

test('a review interrupted after scoring resumes with proof and never asks the actors or author twice', async (t) => {
  let reviewers = 0,
    authors = 0
  const prompts: string[] = []
  const { flow, completed } = await fixture(t, {
    design: async () => {
      authors++
      return change(plan)
    },
    reviewTask: checkCoverage,
    answer: async ({ prompt, skills = [] }) => {
      prompts.push(prompt)
      return { output: prompt + (skills.length ? ' A' : ' ?'), skillRead: !!skills.length }
    },
    acceptanceSession: async (session) => {
      const call = fieldCalls(session)
      if (!reviewers++) {
        await call('record_assessment', { conditions: [criterion('分流要求'), criterion('编号要求')] })
        await call('run_probe', {
          baseline: true, conditionIds: ['C1'],
          purpose: '私有任务',
          prompt: 'private-restart',
          scoring: exactCondition('private-restart A'),
        })
        throw new Error('模拟验收进程退出')
      }
      const state = await openedReview(call)
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      await call('submit_assessment', { findings: [], limitations: [], disputes: [],
        stopReason: '尚无合适的独立编号样本',
        results: [reviewResult('C1', proof.id), reviewResult('C2', undefined, 'missing')],
      })
    },
  })
  const first = await completed(flow.start({ goal: deliveryGoal, trial: 'public', deliveryReview: true }).id)
  assert.equal(first.stage, 'failed')
  assert.equal(first.phase, 'evaluation')
  await new Promise((resolve) => setImmediate(resolve))
  const run = await completed(flow.resume(first.id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(authors, 1)
  assert.equal(reviewers, 2)
  assert.equal(prompts.filter((p) => p === 'private-restart').length, 2)
  assert.deepEqual(
    run.acceptance!.conditions.map((c) => c.status),
    ['passed', 'missing'],
  )
  assert.equal(run.coverage![0].status, 'unverified')
  assert.equal(run.delivery?.report?.task.status, 'not-applicable')
})

test('explicit goals and ungraded trials do not automatically start a private session', async (t) => {
  const { flow, completed } = await fixture(t, {
    acceptanceSession: async () => assert.fail('unrequested assessment'),
  })
  for (const policy of ['trial', 'specified', 'repair'] as const) {
    const run = await completed(
      flow.start({ goal: deliveryGoal, policy, trial: 'public', expected: 'public A', exact: true }).id,
    )
    assert.equal(run.stage, 'ready', run.error)
    assert.equal(run.acceptance, undefined)
  }
})

test('a focused public input skips writing and supports direct or delegated criteria without forced blind review', async (t) => {
  const purpose = '检查低温临界点'
  const prompt = '判断温度：0'
  const directPrompt = '判断温度：-5'
  const derived: string[] = []
  let reviews = 0
  const { flow, completed } = await fixture(t, {
    createTask: async (input) =>
      createTask(input, async ({ tool, context }) => {
        assert.equal(tool.name, 'submit_task')
        const { prompt } = context as { prompt: string }
        derived.push(prompt)
        assert.doesNotMatch(JSON.stringify(context), /PRIVATE|proposedAnswer/)
        return {
          check: { label: '临界测试', purpose, match: 'exact', expected: prompt.endsWith('0') ? '冷' : '暖' },
        }
      }),
    reviewTask: async () => {
      reviews++
      return { status: 'accept', reason: '核对通过' }
    },
    session: async (s) => {
      const call = agentCalls(s, [])
      await call('prepare_trial', { baseline: true })
      const input = { purpose, prompt }
      const result = await call('add_probe', input)
      assert.equal(result.check.expected, '冷')
      assert.match((await call('add_probe', input)).error, /重复/)
      // direct authored criteria bypasses task-writer / blind-reviewer chain.
      const direct = await call('add_probe', { purpose: '零下直接样例', prompt: directPrompt, expected: '冷', exact: true })
      assert.equal(direct.error, undefined, JSON.stringify(direct))
      assert.equal(direct.check.expected, '冷')
      await call('finish', { candidate: 0, reason: '完成公开核对。' })
    },
  })
  const run = await completed(
    flow.start({
      goal: '零度以下及零度标冷，其余标暖',
      trial: '判断温度：12',
      expected: '暖',
      exact: true,
      policy: 'specified',
    }).id,
  )
  assert.equal(run.stage, 'unchanged', run.error)
  assert.deepEqual(derived, [prompt])
  assert.equal(reviews, 0)
  assert.deepEqual(
    run.comparisons?.map((row) => row.check.prompt),
    ['判断温度：12', prompt, directPrompt],
  )
})

test('a file probe can change input paths and delegate only the expected output', async (t) => {
  const trial = '汇总数据'
  const next = { 'input.csv': 'value\n4\n7\n', 'unit.txt': '元' }
  let derived = 0
  const { flow, completed } = await fixture(t, {
    createTask: async (input) =>
      createTask(input, async ({ tool, context }) => {
        assert.equal(tool.name, 'submit_file_outputs')
        assert.deepEqual((context as { inputs: unknown }).inputs, next)
        assert.doesNotMatch(JSON.stringify(context), /PRIVATE/)
        derived++
        return { outputs: { 'result.txt': '11' } }
      }),
    session: async (s) => {
      const call = agentCalls(s, [])
      await call('prepare_trial', { baseline: true })
      const args = { purpose: '多行求和', prompt: trial }
      assert.match((await call('add_probe', { purpose: args.purpose, inputs: next })).error, /prompt/)
      assert.match((await call('add_probe', { ...args, prompt: '  ' })).error, /输入/)
      const result = await call('add_probe', { ...args, inputs: next, deliverables: ['result.txt'] })
      assert.equal(result.error, undefined, JSON.stringify(result))
      await call('finish', { candidate: 0, reason: '核对文件' })
    },
    answer: async ({ files }) => ({
      output: '',
      artifacts: { 'result.txt': files?.inputs['input.csv'] === next['input.csv'] ? '11' : '3' },
      skillRead: null,
    }),
  })
  const fileTask = { inputs: { 'input.csv': 'value\n3\n' }, outputs: { 'result.txt': '3' } }
  const run = await completed(flow.start({ goal: '输入列求和', trial, fileTask, policy: 'specified' }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(derived, 1)
  assert.equal(run.comparisons?.[1]?.check.prompt, trial)
  assert.equal(run.comparisons?.[1]?.check.fileTask?.outputs['result.txt'], '11')
})

test('a public file probe can change the request and independently opt into a draft review', async (t) => {
  for (const inputs of [{}, { 'store.txt': '书店' }] as Record<string, string>[]) {
    const reviewDraft = !!inputs['store.txt']
    const first = '给甲开收据'
    const prompt = '给乙开收据'
    const outputs = { 'receipt.txt': '乙' }
    const seen: string[] = []
    const { flow, completed } = await fixture(t, {
      createTask: async (input) => createTask(input, async ({ tool, context }) => {
        assert.equal(tool.name, 'submit_file_outputs')
        assert.deepEqual((context as { inputs: unknown }).inputs, inputs)
        assert.equal((context as { prompt: string }).prompt, prompt)
        return { outputs }
      }),
      reviewTask: async ({ check }) => {
        seen.push(check.prompt)
        return { status: 'accept', reason: '新场景' }
      },
      session: async (s) => {
        const call = agentCalls(s, [])
        await call('prepare_trial', { baseline: true })
        const files = await call('list_research_files', {})
        const select = reviewDraft ? { inputFileIds: [files.files[0].id] } : { inputs }
        const probe = { purpose: '更换收据的收件人', prompt, ...select, deliverables: Object.keys(outputs),
          ...(reviewDraft && { reviewDraft }) }
        const result = await call('add_probe', probe)
        assert.equal(result.error, undefined, JSON.stringify(result))
        assert.deepEqual(result.check.fileTask.outputs, outputs)
        assert.match((await call('add_probe', probe)).error, /重复/)
        if (reviewDraft) {
          const direct = await call('add_probe', { ...select, prompt: '乙的收据', outputs })
          assert.equal(direct.error, undefined, JSON.stringify(direct))
          assert.deepEqual(direct.check.trialMaterials, result.check.trialMaterials)
          assert.equal(direct.check.trialMaterials.files[0].id, files.files[0].id)
        }
        await call('finish', { candidate: 0, reason: '已核对' })
      },
      answer: async ({ prompt: current, files }) => {
        assert.deepEqual(files?.inputs, inputs)
        assert.ok(!Object.hasOwn(files!, 'trialMaterials'))
        return { output: '', artifacts: { 'receipt.txt': current === first ? '甲' : '乙' }, skillRead: null }
      },
    })
    const fileTask = { inputs, outputs: { 'receipt.txt': '甲' } }
    const run = await completed(flow.start({ goal: '收据只写姓名', trial: first, fileTask, policy: 'specified' }).id)
    assert.equal(run.stage, 'unchanged', run.error)
    assert.deepEqual(seen, reviewDraft ? [prompt] : [])
    assert.deepEqual(run.comparisons?.map((row) => row.originalVerdict?.status),
      reviewDraft ? ['pass', 'pass', 'pass'] : ['pass', 'pass'])
  }
})

test('a discovered component survives a session restart, trial, restore and export without entering the shared catalog', async (t) => {
  const remote = fixtureOrigin()
  const binary = 'assets/index.bin'
  const data = '\0case\0A'
  remote.files.set('skills/sample-table/' + binary, data)
  let catalogId = ''
  let network = 0
  let tries = 0
  const { flow, records, completed, app } = await fixture(t, {
    designTool,
    discoveryTransport: () => remote.io,
    session: async (session) => {
      const call = agentCalls(session, [])
      const local = await call('search_skills', { query: 'sample-table' })
      if (tries++ === 0) {
        assert.equal(local.length, 0)
        const found = await call('search_plugins', { query: 'tables', providers: ['skills-sh'] })
        const checked = await call('inspect_plugin', { id: found.candidates[0].id })
        assert.equal(checked.commit, remote.rev)
        assert.deepEqual(
          checked.components.map((x: Skill) => x.name),
          ['sample-table'],
        )
        const result = await call('import_plugin', { inspectionId: checked.inspectionId })
        assert.ok(result.components, JSON.stringify(result))
        catalogId = result.components[0].catalogId
        assert.match(catalogId, /^remote-/)
        network = remote.calls.length
        throw new Error('模拟服务中断')
      }
      assert.equal(local[0].id, catalogId)
      const view = await call('inspect_skill', { id: catalogId })
      assert.match(view.markdown, /supplied table/)
      const metadata = view.binaryFiles[binary]
      assert.equal(metadata.bytes, Buffer.byteLength(data))
      const index = await call('read_skill_file', { id: catalogId, path: binary })
      assert.deepEqual(index, { name: binary, ...metadata })
      const file = await call('read_skill_file', { id: catalogId, path: 'references/table.csv' })
      assert.match(JSON.stringify(file), /case,A/)
      await call('prepare_trial', { baseline: true })
      const proposal = await call('propose_candidate', {
        catalogIds: [catalogId],
        reason: 'Use table.',
        hypothesis: prediction,
      })
      assert.equal(proposal.candidate, 1, JSON.stringify(proposal))
      const payload = await call('read_candidate', { candidate: 1, name: 'sample-table', path: binary })
      assert.deepEqual(payload, { name: 'sample-table', path: binary, ...metadata })
      assert.ok(!JSON.stringify([view, index, proposal, payload]).includes(Buffer.from(data).toString('base64')))
      await call('finish', { candidate: 1, reason: 'Use tested version.' })
    },
    verify: async ({ project, name }) => {
      assert.equal(
        await readFile(join(project, '.agents/skills', name, 'references/table.csv'), 'utf8'),
        'key,value\ncase,A',
      )
    },
  })
  const interrupted = await completed(flow.start({
    ...example,
    policy: 'trial',
    goalAllowOutboundSearch: true,
    materialGroups: [{ id: 'development-inputs', label: '公开试用', purpose: 'development', allowOutboundSearch: true }],
  }).id)
  assert.equal(interrupted.stage, 'failed')
  assert.equal(interrupted.discoveries?.length, 1, interrupted.error)
  assert.equal(records.loadedComponents({ ...interrupted, id: 'another', discoveries: [] }).length, 0)
  assert.throws(() => records.loadedComponents({ ...interrupted, id: 'another' }), /缺失/)
  await new Promise((resolve) => setImmediate(resolve))
  remote.rev = 'b'.repeat(40)
  const run = await completed(flow.resume(interrupted.id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.skills?.[0].origin?.id, catalogId)
  assert.equal(remote.calls.length, network)
  const files = unzipSync(records.archive(run.id)!)
  assert.ok(files['skills/sample-table/LICENSE'])
  assert.deepEqual(Buffer.from(files['skills/sample-table/' + binary]), Buffer.from(data))
  const origin = JSON.parse(strFromU8(files['manifest.json'])).components[0].origin
  assert.equal(origin.source, 'https://github.com/team/rules/tree/' + 'a'.repeat(40) + '/skills/sample-table')
  assert.equal(origin.license, 'MIT')
  assert.doesNotMatch((await app.inject({ url: '/api/customization/catalog' })).body, /sample-table/)
  assert.doesNotMatch((await app.inject({ url: '/api/customization/library' })).body, /sample-table/)
})

test(
  'one validated mixed plan scores both actors and the reinstalled ZIP',
  {
    skip: process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN ? false : 'Requires Bubblewrap',
  },
  async (t) => {
    const prompts: string[] = []
    const { app, completed, visible } = await fixture(t, {
      answer: async ({ prompt, skills }) => {
        prompts.push(prompt)
        return {
          output: 'A',
          skillRead: skills?.length ? true : null,
          executions: skills?.length
            ? [{ kind: 'python', status: 'succeeded', entry: 'code.py', component: 'derived' }]
            : [],
        }
      },
    })
    const scoring = {
      criteria: [
        { id: 'result', kind: 'text', requirement: 'return A', expected: 'A' },
        { id: 'used', kind: 'python', requirement: 'use provided utility', script: 'tool', trace: true },
      ],
      scripts: {
        tool: `# grading-source-marker
def grade(task, answer, params):
    calls = answer["executions"]
    ok = any(item["status"] == "succeeded" for item in calls)
    return {"used":{"status":"pass" if ok else "fail","reason":"execution required","evidence":str(len(calls))+" calls"}}`,
      },
      tests: [
        {
          name: 'used',
          output: 'private-control-marker',
          executions: [{ kind: 'python', status: 'succeeded' }],
          expected: { used: 'pass' },
        },
        { name: 'skipped', output: 'A', expected: { used: 'fail' } },
      ],
    }
    const posted = await app.inject({
      method: 'POST',
      url: runs,
      payload: {
        goal: 'Return A using a utility',
        trial: 'first',
        installationTrials: [{}],
        scoring,
        policy: 'specified',
      },
    })
    assert.equal(posted.statusCode, 202, posted.body)
    const run = await completed(posted.json().id)
    assert.equal(run.stage, 'ready', run.error)
    assert.deepEqual(prompts, ['first', 'first', 'first'])
    assert.equal(run.comparisons?.length, 1)
    const devItem = run.comparisons![0]
    assert.equal(devItem.originalVerdict?.status, 'fail')
    assert.equal(devItem.candidateVerdict?.status, 'pass')
    assert.equal(devItem.grading?.checks.length, 2)
    assert.equal(devItem.originalVerdict?.version, devItem.grading?.version)
    assert.equal(devItem.candidateVerdict?.version, devItem.grading?.version)
    assert.equal(run.delivery?.trial?.candidateVerdict?.version, devItem.grading?.version)
    const published = await app.inject({ method: 'GET', url: runs + '/' + run.id })
    assert.doesNotMatch(published.body, /grading-source-marker|private-control-marker/)
    assert.doesNotMatch(visible.join(''), /grading-source-marker|private-control-marker/)
  },
)

test('a completed empty answer is a failed submission, not a lost actor connection', async (t) => {
  const { flow, completed } = await fixture(t, {
    answer: async ({ skills }) => ({ output: skills?.length ? 'A' : '', skillRead: null }),
  })
  const run = await completed(
    flow.start({ goal: 'return the code', trial: 'one', policy: 'specified', expected: 'A', exact: true }).id,
  )
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.comparisons?.[0].originalVerdict?.status, 'fail')
  assert.equal(run.comparisons?.[0].candidateVerdict?.status, 'pass')
  assert.equal(run.delivery?.report?.task.status, 'not-applicable')
})

test('rejected user controls stop before either harness and leave a public validation report', async (t) => {
  let actors = 0
  const { flow, completed, app } = await fixture(t, {
    answer: async () => {
      actors++
      return { output: 'A', skillRead: null }
    },
  })
  const run = await completed(
    flow.start({
      goal: 'classify',
      trial: 'one',
      policy: 'specified',
      scoring: {
        criteria: [{ id: 'code', requirement: 'return A', kind: 'text', expected: 'A' }],
        tests: [{ name: 'unmatched', output: 'sensitive-control', expected: { code: 'pass' } }],
      },
    }).id,
  )
  assert.equal(actors, 0)
  assert.equal(run.stage, 'failed')
  assert.equal(run.resumable, false)
  assert.equal(run.rejectedGrading?.status, 'invalid')
  const response = await app.inject({ method: 'GET', url: runs + '/' + run.id })
  assert.equal(response.json().rejectedGrading.checks[0].actual.code, 'fail')
  assert.doesNotMatch(response.body, /sensitive-control/)
})

const fixedRequest = { ...example, policy: 'specified' as const, exact: true, expected: example.trial + ' A' }
const messageId = '22000000-aaaa-4aaa-8aaa-000000000001'
const anotherId = '22000000-aaaa-4aaa-8aaa-000000000002'

test('the inbox delivers ordinary messages directly to the active session and replies via reply_to_user', async (t) => {
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  let replied = 0
  const { flow, completed, app, visible } = await fixture(t, {
    designTool: (input) => ({ ...designTool(input), parse: async () => change(plan) }),
    session: async (session) => {
      const call = agentCalls(session, visible)
      await call('prepare_trial', { baseline: true })
      entered.resolve()
      await proceed.promise
      await call('reply_to_user', { messageId, reply: '正在核对公开试用。' })
      replied++
      await call('propose_candidate', { reason: '试用缺少代码表', hypothesis: prediction })
      await call('finish', { candidate: 1, reason: '完成公开试用', recommendation: 'adopt' })
    },
    answer: async ({ prompt, skills }) => ({
      output: prompt + (skills?.length ? ' A' : ' ?'),
      skillRead: true,
    }),
  })
  const { id } = flow.start(exactTrial)
  await entered.promise
  const send = (text: string) =>
    app.inject({
      method: 'POST',
      url: runs + '/' + id + '/messages',
      payload: { operationId: messageId, text },
    })
  try {
    assert.equal((await send(model.apiKey)).statusCode, 400)
    const received = await send('现在做什么？')
    assert.equal(received.statusCode, 202)
    assert.equal(received.json().conversation.messages[0].state, 'received')
    assert.equal((await send('现在做什么？')).json().conversation.messages.length, 1)
    assert.equal((await send('其他内容')).statusCode, 409)
  } finally {
    proceed.resolve()
  }
  const run = await completed(id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(replied, 1)
  assert.doesNotMatch(visible.join(''), /secret-fixture-key/)
  assert.equal(run.conversation?.messages[0].state, 'answered')
  assert.equal((await send('现在做什么？')).json().conversation.messages[0].reply, '正在核对公开试用。')
  assert.equal(run.conversation?.nextRunId, undefined)
})

test('finish answers delivered messages together and includes the last arrival before locking', async t => {
  const ids = [messageId, crypto.randomUUID(), crypto.randomUUID()]
  const reply = '本次保留原版。'
  const influencedDecision = '本次只查看文字表现，不再修改组件。'
  let runId: string
  const { flow, completed } = await fixture(t, {
    session: async session => {
      const call = agentCalls(session, [])
      const send = (index: number) => flow.message(runId, { operationId: ids[index], text: '补充要求 ' + index })
      const close = { candidate: 0, reason: '本次无需调整' }
      send(0)
      send(1)
      const incomplete = await call('finish', { ...close, messageIds: ids.slice(0, 2) })
      assert.ok(incomplete.error)
      assert.ok(!session.isDone())
      send(2)
      const pending = await call('finish', { ...close, messageIds: ids.slice(0, 2), reply, influencedDecision })
      assert.equal(pending.locked, false)
      assert.deepEqual(pending.pendingMessages.map((m: { messageId: string }) => m.messageId), [ids[2]])
      assert.ok(!session.isDone())
      await call('finish', { ...close, messageIds: ids, reply, influencedDecision })
      assert.ok(session.isDone())
    },
  })
  runId = flow.start({ goal: '核对文风' }).id
  const run = await completed(runId)
  assert.equal(run.stage, 'unchanged', run.error)
  const thread = run.conversation!
  assert.equal(thread.closingCutoffSequence, thread.messages.at(-1)!.sequence)
  assert.deepEqual(thread.messages.map(m => [m.id, m.state, m.reply, m.influencedDecision]),
    ids.map(id => [id, 'answered', reply, influencedDecision]))
})

test('messages arriving during packaging stay follow-ups after closing cutoff, and a confirmed revision reuses answers', async (t) => {
  // Part A: message during packaging arrives after closingCutoffSequence and is preserved as follow-up without cancelling release.
  const enteredPkg = Promise.withResolvers<void>()
  const proceedPkg = Promise.withResolvers<void>()
  const pkg = await fixture(t, {
    verify: async () => {
      enteredPkg.resolve()
      await proceedPkg.promise
    },
  })
  const pkgId = pkg.flow.start(fixedRequest).id
  await enteredPkg.promise
  try {
    pkg.flow.message(pkgId, { operationId: messageId, text: '打包后追加想法。' })
  } finally {
    proceedPkg.resolve()
  }
  const pkgDone = await pkg.completed(pkgId)
  assert.equal(pkgDone.stage, 'ready', pkgDone.error)
  assert.equal(pkgDone.conversation?.closingCutoffSequence, 0)
  assert.equal(pkgDone.conversation?.messages[0].afterClosingCutoff, true)
  assert.equal(pkgDone.conversation?.messages[0].state, 'received')
  assert.equal(pkgDone.conversation?.nextRunId, undefined)

  // Part B: user confirmation creates revision 2 and reuses completed submissions.
  const enteredDev = Promise.withResolvers<void>()
  const proceedDev = Promise.withResolvers<void>()
  let sessions = 0
  const { flow, completed, records } = await fixture(t, {
    designTool: (input) => ({ ...designTool(input), parse: async () => change(plan) }),
    session: async (session) => {
      const call = agentCalls(session, [])
      await call('prepare_trial', { baseline: true })
      await call('propose_candidate', { reason: '试用缺少代码表', hypothesis: prediction })
      if (++sessions === 1) {
        enteredDev.resolve()
        await proceedDev.promise
        await call('request_revision', { messageIds: [messageId], reply: '补充例外。' })
        return
      }
      await call('finish', { candidate: 1, reason: '按新要求完成', recommendation: 'adopt' })
    },
  })
  const { id } = flow.start(fixedRequest)
  await enteredDev.promise
  try {
    flow.message(id, { operationId: messageId, text: '补充一个工单类别，已有规则不变。' })
  } finally {
    proceedDev.resolve()
  }
  const parent = await completed(id)
  assert.equal(parent.stage, 'waiting', parent.error)
  assert.equal(parent.replyMode, 'revision')
  assert.equal(parent.conversation?.nextRunId, undefined)
  assert.equal(records.archive(id), undefined)
  const next = await completed(flow.start({ parentId: id, goal: fixedRequest.goal + '已有规则不变。' }).id)
  assert.equal(next.stage, 'ready', next.error)
  assert.equal(next.projectId, id)
  assert.equal(next.parentId, id)
  assert.equal(next.conversation?.revision, 2)
  assert.ok(next.goal.endsWith('已有规则不变。'))
  assert.equal(next.conversation?.messages[0].state, 'answered')
  assert.equal(next.executionHistory?.filter((e) => e.status === 'reused').length ?? 0, 0)
  assert.equal(next.comparisons?.[0]?.reusedExecutions?.original?.sourceRunId, id)
  assert.equal(next.comparisons?.[0]?.reusedExecutions?.candidate?.sourceRunId, id)
  assert.equal(next.executionHistory?.filter(e => e.scope === 'installation').length ?? 0, 0)
  assert.equal(records.list().find((item) => item.id === id)?.nextRunId, next.id)
  assert.throws(() => flow.resume(id))
})

test('a paused message creates no paid work and a possible grading conflict needs explicit review', async (t) => {
  let sessions = 0
  const { flow, completed, records } = await fixture(t, {
    designTool: (input) => ({ ...designTool(input), parse: async () => change(plan) }),
    session: async (session) => {
      sessions++
      const call = agentCalls(session, [])
      if (sessions === 1) {
        await call('request_revision', {
          messageIds: [messageId],
          reply: '请更新旧预期。',
        })
        return
      }
      await call('prepare_trial', { baseline: true })
      await call('propose_candidate', { reason: '试用缺少代码表', hypothesis: prediction })
      await call('finish', { candidate: 1, reason: '完成', recommendation: 'adopt' })
    },
  })
  const { id } = flow.start(fixedRequest)
  await flow.pause(id)
  flow.message(id, { operationId: messageId, text: '原规则改为转给蓝组。' })
  assert.equal(sessions, 0)
  const parent = await completed(flow.resume(id).id)
  assert.equal(sessions, 1)
  const next = records.get(parent.id)!
  assert.equal(next.stage, 'waiting')
  assert.equal(next.executionHistory, undefined)
  assert.equal(next.conversation?.nextRunId, undefined)
  assert.throws(() => flow.message(next.id, { operationId: anotherId, text: '好的',
    resolvesClarification: true, questionId: next.questionId }), /编辑器/)
  const update = { ...fixedRequest, goal: next.goal, parentId: next.id, expected: 'B' }
  const edit = flow.start({ ...update, operationId: messageId })
  assert.equal(flow.start({ ...update, operationId: anotherId }).id, edit.id)
  assert.throws(() => flow.start({ ...update, expected: 'C' }), /已有答复/)
  await completed(edit.id)
})

test('clarification resumes the same work, retaining ordered messages and checking the whole retry', async (t) => {
  const question = 'What unit should appear in the explanation?'
  const note = 'Use the headings in /mnt/data/summary.txt.'
  const answer = 'Use minutes.'
  let turns = 0
  const { app, flow, completed, records } = await fixture(t, {
    session: async (session) => {
      const call = agentCalls(session, [])
      if (++turns === 1) {
        await call('prepare_trial', { baseline: true })
        await call('ask_user', { question })
        return
      }
      const { pendingMessages } = session.context as { pendingMessages: {
        messageId: string; text: string; inReplyTo?: string
      }[] }
      assert.deepEqual(pendingMessages.map(m => [m.messageId, m.text]), [[messageId, note], [anotherId, answer]])
      assert.equal(pendingMessages[1].inReplyTo, question)
      for (const { messageId } of pendingMessages)
        await call('reply_to_user', { messageId, reply: 'Recorded for this version.' })
      await call('finish', { candidate: 0, reason: 'Keep the start version.', recommendation: 'keep' })
    },
  })
  const parent = await completed(flow.start(fixedRequest).id)
  assert.equal(parent.stage, 'waiting')
  const send = (operationId: string, text: string, flags: object = {}) =>
    app.inject({ method: 'POST', url: runs + '/' + parent.id + '/messages', payload: { operationId, text, ...flags } })
  const background = { resolvesClarification: false }
  assert.equal((await send(messageId, note, background)).statusCode, 202)
  assert.equal(records.get(parent.id)?.stage, 'waiting')
  assert.equal(records.get(parent.id)?.conversation?.messages[0].state, 'received')
  assert.equal((await send(messageId, note)).statusCode, 409)
  const reply = { allowOutboundSearch: true, resolvesClarification: true, questionId: parent.questionId }
  assert.equal((await send(anotherId, answer, { ...reply, questionId: crypto.randomUUID() })).statusCode, 409)
  assert.equal(records.get(parent.id)?.stage, 'waiting')
  const response = await send(anotherId, answer, reply)
  assert.equal(response.statusCode, 202)
  const done = await completed(parent.id)
  assert.equal(done.stage, 'unchanged', done.error)
  assert.equal(done.conversation?.closingCutoffSequence, 2)
  assert.equal(done.conversation?.nextRunId, undefined)
  assert.equal(done.expected, fixedRequest.expected)
  assert.equal(turns, 2)
  assert.equal((await send(messageId, note, { ...background, allowOutboundSearch: false })).statusCode, 202)
  assert.equal((await send(anotherId, answer, reply)).statusCode, 202)
  assert.equal((await send(anotherId, answer)).statusCode, 409)
  assert.equal(records.list().length, 1)
})

test('an explicit revision after clarification preserves the original contract until the user confirms new criteria', async t => {
  let turns = 0
  const { app, completed, records, flow } = await fixture(t, {
    session: async (session) => {
      const call = agentCalls(session, [])
      if (++turns === 1) await call('ask_user', { question: '标题末尾要加 A 还是 B？' })
      else if (turns === 2) await call('request_revision', {
        messageIds: [messageId], reply: '请核对更改后的标题规则。',
      })
      else {
        await call('prepare_trial', { baseline: true })
        await call('finish', { candidate: 0, reason: '只复核起始版', recommendation: 'keep' })
      }
    },
    answer: async () => ({ output: '灯塔 A', skillRead: false }),
  })
  const input = { policy: 'specified' as const, goal: '播客标题末尾加 A。', trial: '灯塔', exact: true, expected: '灯塔 A' }
  const first = await completed(flow.start(input).id)
  const payload = { operationId: messageId, text: '改成灯塔 B，废弃 A。', resolvesClarification: true, questionId: first.questionId }
  const send = (body: object) => app.inject({ method: 'POST', url: runs + '/' + first.id + '/messages', payload: body })
  assert.equal((await send(payload)).statusCode, 202)
  const previous = await completed(first.id)
  const draft = previous
  assert.equal(draft.goal, input.goal)
  assert.equal(draft.conversation?.nextRunId, undefined)
  assert.match(draft.conversation!.messages[0].text, /改成灯塔 B/)
  assert.equal(draft.stage, 'waiting')
  assert.equal(draft.replyMode, 'revision')
  assert.equal(draft.executionHistory, undefined)
  assert.equal(records.get(first.id)?.expected, input.expected)
  assert.equal((await send(payload)).statusCode, 202)
  assert.equal((await send({ ...payload, allowOutboundSearch: true })).statusCode, 409)
  assert.equal((await send({ ...payload, operationId: anotherId })).statusCode, 409)
  const result = await completed(flow.start({ ...input, goal: '播客标题末尾加 B。', parentId: draft.id, expected: '灯塔 B' }).id)
  assert.equal(result.assessment?.fulfillment, 'unmet', result.error)
})

test('a new commission reuses saved answers for the same input and runs changed inputs again', async (t) => {
  const both = { ...fixedRequest, trialSide: 'both' as const }
  const calls: string[] = []
  const { flow, completed, records } = await fixture(t, {
    answer: async ({ prompt, skills }) => {
      calls.push(prompt)
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: true }
    },
  })
  const first = await completed(flow.start(both).id)
  assert.equal(first.stage, 'ready', first.error)
  const before = calls.length
  const update = await completed(
    flow.start({ ...both, parentId: first.id, reuseSkill: true, expected: 'new reference' }).id,
  )
  assert.equal(update.stage, 'ready', update.error)
  assert.equal(calls.length, before)
  assert.equal(update.executionHistory?.filter((e) => e.status === 'reused').length ?? 0, 0)
  assert.equal(update.trialId, first.trialId)
  assert.equal(update.comparisons?.[0]?.reusedExecutions?.original?.sourceRunId, first.id)
  assert.equal(update.comparisons?.[0]?.reusedExecutions?.candidate?.sourceRunId, first.id)
  assert.equal(update.comparisons![0].candidateVerdict?.status, 'fail')
  assert.equal(records.get(first.id)!.comparisons![0].candidateVerdict?.status, 'pass')
  const changed = await completed(
    flow.start({ ...both, parentId: first.id, reuseSkill: true, trial: 'another input' }).id,
  )
  assert.equal(changed.stage, 'ready', changed.error)
  assert.equal(calls.filter((c) => c === 'another input').length, 2)
  assert.notEqual(update.conversation!.revision, changed.conversation!.revision)
  assert.equal(changed.comparisons?.[0]?.reusedExecutions, undefined)
  const differentCase = await completed(
    flow.start({ ...both, parentId: first.id, reuseSkill: true, expected: 'new reference', trialId: 'other-case' }).id,
  )
  assert.equal(differentCase.stage, 'ready', differentCase.error)
  assert.equal(differentCase.comparisons?.[0]?.reusedExecutions, undefined)
  assert.equal(calls.length, before + 4)
  assert.ok(changed.executionHistory!.every((e) => !e.reusedFrom))
})

test('the agent can save a draft, skip baseline for a specified task and recover from a failed attempt', async (t) => {
  const calls: string[] = []
  const { flow, completed } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, [])
      const propose = (name: string) =>
        call('propose_candidate', {
          reason: '有明确要求',
          author: [{ name, description: '分流工单', body: '按规则分流工单。', summary: '客服处理' }],
        })
      const draft = await propose('faulty')
      assert.equal(draft.draft, true)
      assert.equal(calls.length, 0)
      await call('prepare_trial', { baseline: false })
      assert.equal(calls.length, 0)
      const failure = await call('check_candidate', { candidate: draft.candidate })
      assert.ok(failure.execution)
      assert.match(failure.next, /换版/)
      assert.doesNotMatch(JSON.stringify(failure), /fixture-key/)
      assert.match(
        (await call('finish', { candidate: draft.candidate, reason: 'skip' })).error,
        /check_candidate/,
      )
      const result = await propose('replacement')
      assert.equal(result.verdict.status, 'pass')
      const lock = await call('finish', { candidate: result.candidate, reason: '候选符合指定要求' })
      if (lock?.error) throw new Error('核对失败' + lock.error)
    },
    answer: async ({ skills, prompt }) => {
      calls.push(skills?.[0]?.name ?? 'baseline')
      if (skills?.[0]?.name === 'faulty') throw new Error('失败 secret-fixture-key')
      return { output: prompt + ' A', skillRead: true }
    },
  })
  const result = await completed(flow.start(fixedRequest).id)
  assert.equal(result.stage, 'ready', result.error)
  assert.deepEqual(calls, ['faulty', 'replacement'])
  assert.equal(result.assessment?.fulfillment, 'met')
  assert.equal(result.assessment?.gains, 0)
  assert.equal(result.executionHistory?.[0].status, 'failed')
  assert.equal(result.attempts![0].comparisons![0].candidateVerdict, undefined)
})

test('a complete late result remains private while paused and is verified only on resume', async (t) => {
  const entered = Promise.withResolvers<void>()
  let calls = 0
  const { flow, app, completed } = await fixture(t, {
    answer: async ({ signal, prompt, skills }) => {
      if (!skills?.length) {
        calls++
        entered.resolve()
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        return { output: 'late submission', skillRead: null }
      }
      return { output: prompt + ' A', skillRead: true }
    },
  })
  const { id } = flow.start(fixedRequest)
  await entered.promise
  const paused = await flow.pause(id)
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.executionHistory![0].late?.output, 'late submission')
  assert.equal(paused.comparisons![0].original, undefined)
  const view = await app.inject({ method: 'GET', url: runs + '/' + id })
  assert.doesNotMatch(view.body, /late submission/)
  const run = await completed(flow.resume(id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(calls, 1)
  assert.equal(run.original?.output, 'late submission')
  assert.equal(run.executionHistory?.filter((e) => e.status === 'reused').length ?? 0, 0)
  assert.equal(run.comparisons![0].executionIds?.original, paused.executionHistory![0].id)
  assert.equal(run.comparisons![0].reusedExecutions?.original?.executionId, paused.executionHistory![0].id)
  assert.equal(run.comparisons![0].reusedExecutions?.original?.sourceRunId, run.id)
})

test('a global actor configuration fault pauses without asking the author to edit a plugin', async (t) => {
  const { ActorUnavailable } = await import('../src/trial-failure.ts')
  let attempts = 0
  const { flow, completed } = await fixture(t, {
    answer: async () => {
      attempts++
      throw new ActorUnavailable(new Error('答题模型接口返回 HTTP 401。'))
    },
  })
  const run = await completed(flow.start(fixedRequest).id)
  assert.equal(run.stage, 'paused')
  assert.equal(attempts, 1)
  assert.equal(run.attempts?.length, 0)
  assert.match(run.error!, /401/)
  assert.equal(run.executionHistory![0].status, 'failed')
})

test('changed public answers cannot silently retain a passing grade when delivery resumes', async (t) => {
  const { flow, records, completed } = await fixture(t, {
    verify: async () => {
      throw new Error('安装失败')
    },
  })
  const failed = await completed(flow.start(fixedRequest).id)
  assert.equal(failed.phase, 'packaging')
  failed.comparisons![0].candidate!.output = 'not the measured submission'
  records.put(failed)
  await new Promise((resolve) => setImmediate(resolve))
  const run = await completed(flow.resume(failed.id).id)
  assert.equal(run.stage, 'failed')
  assert.match(run.error!, /回执不一致/)
  assert.equal(records.archive(run.id), undefined)
})

test('an unmeasured probe counts as development use in its project', async (t) => {
  const { flow, records, completed } = await fixture(t)
  const run = await completed(flow.start(fixedRequest).id)
  const id = 'unmeasured'
  records.put({
    ...run,
    id,
    stage: 'cancelled',
    unmeasuredProbes: [{ kind: 'development', source: 'agent', check: task('exposed') }],
  })
  assert.equal(records.usedForDevelopment(run.id, 'exposed'), true)
})

test('a generated trial stays out of user requirements when a message changes the goal', async (t) => {
  const seen: (string | undefined)[] = []
  const entered = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>()
  let sessions = 0
  const { flow, records, completed } = await fixture(t, {
    designTool: (input) => ({ ...designTool(input), parse: async () => change(plan) }),
    designChecks: async ({ trial }) => {
      seen.push(trial)
      return { development: task('generated ' + seen.length), criteria: ['A'] }
    },
    session: async (session) => {
      const call = agentCalls(session, [])
      await call('prepare_trial', { baseline: true })
      if (++sessions === 1) {
        assert.equal((session.context as { trial?: string }).trial, undefined)
        entered.resolve()
        await proceed.promise
        await call('request_revision', { messageIds: [messageId], reply: '调整业务范围。' })
        return
      }
      await call('propose_candidate', { reason: '试用缺少代码表', hypothesis: prediction })
      await call('finish', { candidate: 1, reason: '完成' })
    },
  })
  const started = flow.start({ goal: '分流工单。' })
  const first = completed(started.id)
  await Promise.race([
    entered.promise,
    first.then((run) => {
      throw new Error(run.error ?? run.stage)
    }),
  ])
  try {
    flow.message(started.id, { operationId: messageId, text: '增加运费退款场景。' })
  } finally {
    proceed.resolve()
  }
  const older = await first
  assert.equal(older.stage, 'waiting')
  const next = await completed(flow.start({ parentId: older.id, goal: '分流运费退款工单。' }).id)
  assert.equal(next.stage, 'ready', next.error)
  assert.equal(records.requirements(older)?.trial, undefined)
  assert.equal(records.requirements(next)?.trial, undefined)
  assert.deepEqual(seen, [undefined, undefined])
  assert.equal(older.trialId, undefined)
  assert.equal(next.trialId, undefined)
  assert.equal(older.comparisons![0].check.prompt, 'generated 1')
  assert.equal(next.comparisons![0].check.prompt, 'generated 2')
  assert.equal(next.comparisons![0].check.inputSource, 'agent')
})

test('repeating the same requirements makes a separate run without inventing a user change', async (t) => {
  const { flow, records, completed } = await fixture(t)
  const request = { ...fixedRequest, dailyRequest: '日常试用请求' }
  const first = await completed(flow.start(request).id)
  const repeat = await completed(flow.start({ ...request, parentId: first.id }).id)
  assert.equal(repeat.stage, 'ready', repeat.error)
  assert.equal(first.usageScenarios![0].revision, first.conversation!.revision)
  assert.deepEqual(repeat.usageScenarios, first.usageScenarios)
  assert.notEqual(repeat.id, first.id)
  assert.equal(repeat.conversation!.revision, first.conversation!.revision)
  assert.deepEqual(records.requirements(first), records.requirements(repeat))
  assert.ok(repeat.executionHistory!.every((e) => e.status !== 'reused'))
})

test('resume a stability check at its interrupted execution and retain a failed repeat in the decision', async (t) => {
  const calls: string[] = []
  const { flow, completed, app } = await fixture(t, {
    reviewTask: checkCoverage,
    answer: async ({ prompt, skills = [] }) => {
      const candidate = !!skills.length
      if (prompt === 'private-stability') {
        calls.push(candidate ? 'candidate' : 'original')
        if (calls.length === 3) throw new Error('interrupted repeat')
        if (calls.length === 4) return { output: 'wrong on retry', skillRead: true }
      }
      return { output: prompt + (candidate ? ' A' : ' ?'), skillRead: candidate }
    },
    acceptanceSession: async (session) => {
      const call = fieldCalls(session)
      const before = await call('acceptance_state', {})
      if (!before.conditions?.length) {
        await call('record_assessment', { conditions: [criterion('分流规则')] })
      }
      const state = await openedReview(call)
      if (!state.repeats.length) {
        await call('run_probe', {
          repeats: 2, conditionIds: ['C1'], purpose: '核对分流规则',
          prompt: 'private-stability', scoring: exactCondition('private-stability A'),
        })
        assert.fail('expected the actor interruption')
      }
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      assert.deepEqual(proof.failedFor, ['C1'])
      assert.equal(state.repeats.length, 2)
      assert.equal(state.repeats[1].status, 'fail')
      const failed = await call('inspect_records', { cites: ['E2CR2'], sections: ['answer'] })
      assert.equal(failed.records[0].answer.output, 'wrong on retry')
      await call('submit_assessment', { findings: [], limitations: [], disputes: [], results: [reviewResult('C1', proof.id, 'failed')] })
    },
  })
  const first = await completed(flow.start({ goal: deliveryGoal, trial: 'public', deliveryReview: true }).id)
  assert.equal(first.stage, 'failed', first.error)
  assert.equal(calls.length, 3)
  const saved = first.comparisons![1].repetitions![0].executionIds!.candidate
  const paused = (await app.inject({ method: 'GET', url: runs + '/' + first.id })).json()
  assert.equal(first.comparisons![1].repetitions!.filter(r => r.candidate).length, 1)
  assert.doesNotMatch(JSON.stringify(paused), /private-stability/)
  await new Promise(resolve => setImmediate(resolve))
  const run = await completed(flow.resume(first.id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.comparisons![1].repetitions![0].executionIds!.candidate, saved)
  assert.deepEqual(calls, Array(4).fill('candidate'))
  assert.equal(run.assessment?.fulfillment, 'unmet')
  assert.match(run.limitations!.join(''), /复测未通过/)
})

test('losing a prepared dependency before dispatch pauses the trial without scoring the candidate', async t => {
  const { root, module } = await samplePackage(t)
  const { experimentSummary } = await import('../src/experiment-summary.ts')
  let dispatched = 0
  const { flow, completed } = await fixture(t, {
    designTool,
    session: async session => {
      const call = fieldCalls(session)
      const draft = await call('propose_candidate', {
        reason: '准备工具',
        author: [{
          name: 'distribution', description: '工单分类', body: '运行工单分类。', summary: '分类',
          runtime: { packages: ['sample==1'] },
        }],
      })
      assert.ok(draft.draft && !draft.preparationError, JSON.stringify(draft))
      await call('prepare_trial', { baseline: false })
      await rm(module())
      await call('check_candidate', { candidate: draft.candidate })
    },
    answer: async () => {
      dispatched++
      return { output: 'unexpected', skillRead: true }
    },
  })
  const result = await completed(flow.start(fixedRequest).id)
  assert.equal(result.stage, 'paused', result.error)
  assert.equal(dispatched, 0)
  assert.equal(result.attempts?.[0].comparisons?.[0].candidateVerdict, undefined)
  assert.equal(result.executionHistory?.length, 1)
  const [failure] = result.executionHistory!
  assert.equal(failure.status, 'failed')
  assert.equal(failure.failureOrigin, 'platform')
  assert.ok(failure.endedAt! >= failure.at)
  assert.match(failure.reason!, /未启动答题底座/)
  assert.ok(!JSON.stringify(failure).includes(root))
  assert.equal(failure.receipt, undefined)
  assert.equal(failure.answerDigest, undefined)
  const count = experimentSummary(result).candidate
  assert.equal(count.failedAttempts, 1)
  assert.equal(count.planned, 1)
  assert.equal(count.unknown, 1)
  assert.equal(count.unavailable, 0)
})

test('private repeat requests are cumulative, do not change the plan and expose counterexamples', async t => {
  let answers = 0
  const { flow, completed } = await fixture(t, {
    reviewTask: checkCoverage,
    answer: async ({ prompt, skills = [] }) => {
      const candidate = !!skills.length
      if (prompt === 'stability-probe' && ++answers === 2) return { output: 'different', skillRead: true }
      return { output: prompt + (candidate ? ' A' : ' ?'), skillRead: candidate }
    },
    acceptanceSession: async session => {
      const call = fieldCalls(session)
      await call('record_assessment', { conditions: [criterion('分流规则')] })
      await call('run_probe', {
        conditionIds: ['C1'], purpose: '核对分流规则',
        prompt: 'stability-probe', scoring: exactCondition('stability-probe A'),
      })
      const args = { comparison: 2, total: 1, reason: '补查同题重复提交是否产生不同结果' }
      const updated = await call('repeat_probe', args)
      assert.deepEqual(updated.repeats, ['fail'])
      const state = await openedReview(call)
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      assert.deepEqual(proof.failedFor, ['C1'])
      await call('repeat_probe', args)
      assert.equal(answers, 2)
      await call('submit_assessment', { findings: [], limitations: [], disputes: [], results: [reviewResult('C1', proof.id, 'failed')] })
    },
  })
  const run = await completed(flow.start({ goal: deliveryGoal, trial: 'public', deliveryReview: true }).id)
  assert.equal(answers, 2)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.assessment?.fulfillment, 'unmet')
})

test('a component ablation never dispatches an archived sealed input', async t => {
  const extra = { ...plan, name: 'extra', markdown: plan.markdown.replace(plan.name, 'extra') }
  const calls: string[] = []
  const { flow, completed, records } = await fixture(t, {
    design: async () => ({ ...change(plan), skills: [plan, extra] }),
    answer: async ({ prompt, skills }) => {
      calls.push(prompt)
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: !!skills?.length }
    },
  })
  const first = await completed(flow.start(exactTrial).id)
  assert.equal(first.stage, 'ready')
  first.comparisons!.push({
    kind: 'validation', source: 'agent',
    check: { ...first.comparisons![0].check, prompt: 'sealed-private' },
    executionIds: { original: 'sealed-original', candidate: 'sealed-candidate' },
  })
  records.put(first, records.archive(first.id))
  calls.length = 0
  const next = await completed(flow.start({
    ...example, parentId: first.id, reuseSkill: true, omitSkill: extra.name,
  }).id)
  assert.equal(next.stage, 'ready', next.error)
  assert.equal(calls.includes('sealed-private'), false)
  assert.equal(next.comparisons!.length, 1)
})

test('background public trial can be observed, cancelled and explicitly retried without ending the session', async t => {
  const started = Promise.withResolvers<void>()
  let starts = 0
  let stopped = false
  const notices: string[] = []
  const { flow, completed, records } = await fixture(t, {
    async answer({ signal, prompt, onActivity }) {
      if (++starts === 1) {
        onActivity('正在接收答题回复', { work: 'answer', state: 'receiving', request: 3 })
        started.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        stopped = true
        signal.throwIfAborted()
      }
      return { output: prompt + ' A', skillRead: null }
    },
    async session(session) {
      const call = agentCalls(session, [])
      const off = session.subscribeNotices?.(n => notices.push(n.text))
      const { job } = await call('prepare_trial', { baseline: true, background: true }, 'first')
      assert.equal(job.status, 'running')
      await started.promise
      const { id } = job
      const stored = records.get(records.list()[0].id)!
      const live = stored.executionHistory!.find(ticket => ticket.status === 'running')!
      assert.ok(live.operationId)
      assert.equal(live.operationId, stored.activities.findLast(a => a.trace?.request === 3)?.trace?.operationId)
      const { job: progress } = await call('inspect_trial_job', { id })
      assert.equal(progress.progress.state, 'receiving')
      assert.equal(progress.progress.request, 3)
      assert.equal(progress.progress.execution, progress.executions[0])
      assert.ok(progress.elapsedMs >= 0)
      assert.equal((await call('wait_trial_job', { id, waitMs: 0 })).job.status, 'running')
      assert.ok((await call('cancel_trial_job', { id: 'other-run' })).error)
      assert.ok((await call('finish', { candidate: 0, reason: 'too early' })).error)
      assert.ok((await call('prepare_trial', { baseline: true })).error)
      assert.ok(Array.isArray((await call('inspect_trial_execution', {})).executions))
      const cancelled = await call('cancel_trial_job', { id })
      assert.equal(cancelled.job.status, 'cancelled')
      assert.equal(cancelled.job.progress.status, 'interrupted')
      assert.equal(cancelled.result, undefined)
      assert.equal(stopped, true)
      assert.equal(session.signal.aborted, false)
      assert.equal((await call('prepare_trial', { baseline: true, background: true }, 'first')).job.id, id)
      assert.equal((await call('prepare_trial', { baseline: false }, 'changed')).dispatched, false)
      assert.equal(starts, 1)
      const retry = await call('prepare_trial', { baseline: true, waitMs: 0 }, 'retry')
      const result = await call('wait_trial_job', { id: retry.job.id })
      assert.equal(result.result.verdict.status, 'pass')
      assert.equal(result.job.status, 'completed')
      assert.equal((await call('inspect_trial_job', {})).jobs.length, 2)
      assert.equal((await call('cancel_trial_job', { id: retry.job.id })).job.status, 'completed')
      off?.()
      await call('finish', { candidate: 0, reason: '已确认实际回答' })
    },
  })
  const run = await completed(flow.start(fixedRequest).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(starts, 2)
  const blocked = run.steps?.find(s => s.tool === 'finish' && s.outcome === 'error')
  assert.equal(blocked?.trialJobId, run.trialJobs?.[0].id)
  assert.match(blocked?.result ?? '', /已有试用/)
  assert.equal(notices.filter(n => n.includes('wait_trial_job')).length, 1)
  assert.deepEqual(records.get(run.id)?.trialJobs?.map(j => j.status), ['cancelled', 'completed'])
  assert.equal(run.executionHistory?.[1].retryOf, run.executionHistory?.[0].id)
  assert.equal(run.steps?.find(s => s.id === run.trialJobs?.[0].stepId)?.outcome, 'interrupted')
})

test('paused trial jobs stay interrupted across resume and private host failures still pause the run', async t => {
  const { ActorUnavailable } = await import('../src/trial-failure.ts')
  const started = Promise.withResolvers<void>()
  let sessions = 0
  let attempts = 0
  const { flow, completed } = await fixture(t, {
    async answer({ signal }) {
      if (++attempts === 1) {
        started.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        signal.throwIfAborted()
      }
      throw new ActorUnavailable(new Error('答题服务返回 HTTP 401。'))
    },
    async session(session) {
      const call = agentCalls(session, [])
      if (sessions++) {
        const { jobs } = await call('inspect_trial_job', {})
        assert.equal(jobs[0].status, 'interrupted')
        assert.equal(jobs[0].progress.status, 'interrupted')
        const replay = await call('prepare_trial', { baseline: true, background: true }, 'first')
        assert.ok(replay.dispatched === false || replay.job?.id === jobs[0].id)
        assert.equal(attempts, 1)
      }
      const { job } = await call('prepare_trial', { baseline: true, background: true }, sessions === 1 ? 'first' : 'retry')
      await call('wait_trial_job', { id: job.id })
      assert.fail('parent abort or private failure must propagate')
    },
  })
  const run = flow.start(fixedRequest)
  await started.promise
  const paused = await flow.pause(run.id)
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.trialJobs?.[0].status, 'interrupted')
  const next = await completed(flow.resume(run.id).id)
  assert.equal(next.stage, 'paused', next.error)
  assert.equal(attempts, 2)
  assert.match(next.error!, /401/)
  assert.deepEqual(next.trialJobs?.map(j => j.status), ['interrupted', 'failed'])
})

test('a requirement change retires the in-flight trial and its open execution in the same snapshot', async t => {
  const started = Promise.withResolvers<void>()
  const update = Promise.withResolvers<void>()
  let sessions = 0
  let answers = 0
  const { flow, completed, records } = await fixture(t, {
    async answer({ signal, prompt }) {
      if (++answers === 1) {
        started.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        signal.throwIfAborted()
      }
      return { output: prompt + ' A', skillRead: null }
    },
    async session(session) {
      const call = agentCalls(session, [])
      if (++sessions === 1) {
        const bg = await call('prepare_trial', { baseline: true, background: true })
        await update.promise
        // request_revision is exclusive with in-flight trial jobs; cancel the job cleanly first.
        const gated = await call('request_revision', { messageIds: [messageId], reply: '调整适用范围。' })
        assert.match(gated.error, /已有试用/)
        await call('cancel_trial_job', { id: bg.job.id })
        await call('request_revision', { messageIds: [messageId], reply: '调整适用范围。' })
        return
      }
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: '核对新版本' })
    },
  })
  const { id } = flow.start(fixedRequest)
  await started.promise
  try {
    flow.message(id, { operationId: messageId, text: '调整工单类别，保留现有规则。' })
  } finally {
    update.resolve()
  }
  const previous = await completed(id)
  assert.equal(previous.stage, 'waiting')
  assert.equal(previous.trialJobs?.[0].status, 'cancelled')
  assert.equal(previous.executionHistory?.[0].status, 'interrupted')
  assert.equal(previous.executionHistory?.[0].answerDigest, undefined)
  const revised = await completed(flow.start({ parentId: id, goal: '调整后的工单类别。' }).id)
  assert.equal(revised.stage, 'unchanged', revised.error)
  assert.equal(revised.trialJobs, undefined)
  assert.equal(records.get(id)?.executionHistory?.[0].status, 'interrupted')
})

test('independent proposals, cross-branch composition, observation and hypothesis notes survive without replay', async t => {
  const observed: string[] = []
  const { flow, completed } = await fixture(t, {
    designTool,
    session: async session => {
      const call = agentCalls(session, observed)
      await call('prepare_trial', { baseline: true })
      const branch = (name: string) => call('propose_candidate', {
        baseCandidate: 0, reason: 'Evaluate ' + name, hypothesis: prediction,
        author: [{ name, description: 'Order routing', body: 'Apply store policy using ' + name, summary: 'route' }],
      })
      assert.equal((await branch('routing')).candidate, 1)
      assert.equal((await branch('lookup')).candidate, 2)
      const request = {
        baseCandidate: 1, retain: ['routing'], take: [{ candidate: 2, name: 'lookup' }],
        reason: 'Combine both', hypothesis: { ...prediction, candidate: 2 },
      }
      const invalid = await call('propose_candidate', { ...request, take: [...request.take, ...request.take] })
      assert.match(invalid.error, /冲突/)
      const combined = await call('propose_candidate', request)
      assert.equal(combined.candidate, 3)
      const graph = await call('list_candidates', { candidate: 3, control: 1 })
      assert.equal(graph.lineage.base, 1)
      assert.deepEqual(graph.lineage.components.map((c: { from: number }) => c.from), [1, 2])
      assert.equal(graph.report.control, 1)
      assert.equal(graph.report.checks.length, 1)
      const entry = {
        candidate: 3, conclusion: 'refuted', lesson: 'No gain from combining both',
        conditions: 'Same store routing policy', examples: [1],
      }
      assert.ok((await call('record_experiment', entry)).error)
      assert.ok((await call('record_experiment', { ...entry, control: 3 })).error)
      const note = await call('record_experiment', { ...entry, control: graph.report.control })
      assert.equal(note.evidence[0].control, 1)
      assert.match(note.evidence[0].checkDigest, /^[a-f0-9]{64}$/)
      assert.equal(note.evidence[0].outcome, 'bothPass')
      const alternative = await call('record_experiment', { ...entry, control: 2 })
      assert.equal(alternative.evidence[0].control, 2)
      assert.notEqual(note.evidence[0].before, alternative.evidence[0].before)
      assert.equal(note.evidence[0].after, alternative.evidence[0].after)
      assert.equal((await call('propose_candidate', request)).candidate, 3)
      await call('finish', { candidate: 3, reason: 'Combine tested rules' })
    },
  })
  const result = await completed(flow.start(exactTrial).id)
  assert.equal(result.stage, 'ready', result.error)
  assert.equal(result.attempts?.length, 3)
  assert.equal(result.attempts[2].lessons?.[0].conclusion, 'refuted')
  assert.deepEqual(result.contrasts?.filter(c => c.candidate === 3).map(c => c.report.control).sort(), [1, 2])
  assert.equal(result.executionHistory?.filter(e => e.scope === 'development').length, 4)
})

for (const mode of ['publicGain', 'omittedTrigger', 'independentGain'] as const) test('the same reviewer advice preserves distinct measured gains and gaps for ' + mode, async t => {
  const trial = '标引：世界简史'
  const dailyRequest = mode === 'omittedTrigger' ? '按惯例标引' : undefined
  const goal = dailyRequest ? '给播客标题加 A，日常只用「按惯例标引」触发。'
    : '给播客标题加 A，必须在独立新输入上由不通过变通过，公开示例不算。'
  const label = '输出标引结果'
  const { app, completed } = await fixture(t, {
    designChecks: async () => ({
      development: task(trial), criteria: ['A'],
      protocol: readProtocol({ scenario: 'retained', basis: 'inferred', information: '仅提供标题',
        requirements: [{ source: 'goal', first: 1, last: 1, comparison: label }] }, goal),
    }),
    answer: async ({ prompt, skills }) => ({
      output: prompt + (skills?.length || (prompt !== trial && mode !== 'independentGain') ? ' A' : ' ?'),
      skillRead: !!skills?.length,
    }),
    reviewTask: checkCoverage,
    acceptanceSession: async session => {
      const call = fieldCalls(session)
      await call('record_assessment', { conditions: [{ ...criterion(label), requirement: goal }] })
      const prompt = '标引：民乐入门'
      const pair = await call('run_probe', {
        baseline: true, conditionIds: ['C1'], purpose: '中文播客', prompt, scoring: exactCondition(prompt + ' A'),
      })
      assert.equal(pair.error, undefined, JSON.stringify(pair))
      const state = await openedReview(call)
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      const report = await verifiedPair(call)
      const response = await call('submit_assessment', {
        ...report,
        results: [reviewResult('C1', proof.id)],
      })
      assert.equal(response?.error, undefined, JSON.stringify(response))
      assert.ok(session.isDone())
    },
  })
  const posted = await app.inject({ method: 'POST', url: runs, payload: { goal, trial, dailyRequest, deliveryReview: true } })
  const run = await completed(posted.json().id)
  assert.equal(run.stage, 'ready', run.error)
  const snapshot = (await app.inject({ url: runs + '/' + run.id })).json<Run>()
  assert.ok(snapshot.opinions?.some(op => op.author === 'reviewer' && op.action === 'replace'))
  assert.equal(snapshot.assessment?.publicGains, 1)
  assert.equal(snapshot.assessment?.gains, mode === 'independentGain' ? 2 : 1)
  assert.equal(snapshot.assessment?.paired, 2)
  assert.equal('improvementTargets' in snapshot.assessment!, false)
  assert.doesNotMatch(snapshot.conclusion!, /约定检查已通过|独立核对已达标/)
  if (dailyRequest) {
    assert.match(snapshot.limitations?.join('\n') ?? '', /日常原话|日常请求/)
    assert.deepEqual(snapshot.evidenceReport?.scenarios[0].tested, [])
  }
})

test('the released Console distinguishes an exact daily request from a longer public example', async t => {
  const dailyRequest = '请分流'
  const trial = '请分流并按说明填写结果 A'
  const { flow, completed, app, visible } = await fixture(t, {
    reviewTask: checkCoverage,
    acceptanceSession: async session => {
      const call = fieldCalls(session)
      await call('record_assessment', { conditions: [{ ...criterion('日常请求'), dailyRequest }] })
      const scope = { conditionIds: ['C1'], purpose: '日常请求触发' }
      const result = await call('run_probe', { ...scope, prompt: dailyRequest, scoring: exactCondition(dailyRequest + ' A') })
      assert.equal(result.error, undefined, JSON.stringify(result))
      const state = await openedReview(call)
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      assert.ok(proof, JSON.stringify(state.proofs))
      await call('submit_assessment', {
        ...await verifiedPair(call, 2, false),
        results: [reviewResult('C1', proof.id)],
      })
    },
  })
  const run = await completed(flow.start({ goal: deliveryGoal, trial, dailyRequest, deliveryReview: true }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.comparisons![0].check.prompt, trial)
  assert.equal(run.comparisons![1].check.prompt, dailyRequest)
  assert.doesNotMatch(visible.join(''), /private-method/)
  const snapshot = (await app.inject({ url: runs + '/' + run.id })).json<Run>()
  const report = snapshot.evidenceReport!
  assert.deepEqual(report.scenarios[0].tested, [2])
  assert.deepEqual(report.scenarios[0].scored, [2])
  assert.deepEqual(report.claims[0].cases, [2])
  assert.deepEqual(report.pairedCases, [1])
})

const trialProposal = {
  reason: '核实分流', author: [{ name: 'routing', description: '按工单类型分流。', body: '按内部记录顺序处理。', summary: '常规分流' }],
}

test('selection preserves attempts and matched controls without crediting an interrupted answer', async t => {
  let attempts = 0
  const { flow, app, completed } = await fixture(t, {
    designTool,
    answer: async ({ prompt, skills }) => {
      if (prompt === 'C' && skills?.length) {
        attempts++
        throw new Error('interrupted')
      }
      return { output: Boolean(skills?.length) === (prompt === 'A') ? 'Y' : 'N', skillRead: !!skills?.length }
    },
    session: async session => {
      const call = agentCalls(session, [])
      await call('prepare_trial', { baseline: true })
      await call('propose_candidate', trialProposal)
      const second = { prompt: 'B', expected: 'Y', exact: true, candidate: 1 }
      await call('add_probe', { ...second, side: 'candidate' })
      await call('add_probe', { ...second, side: 'both' })
      const failed = await call('add_probe', { prompt: 'C', expected: 'Y', exact: true, candidate: 1, side: 'both' })
      assert.equal(failed.side, 'candidate')
      await call('finish', { candidate: 1, reason: '按输入分别列出得失。' })
    },
  })
  const run = await completed(flow.start({ goal: '核对编号。', trial: 'A', expected: 'Y', exact: true }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(attempts, 1)
  const report = await app.inject({ url: runs + '/' + run.id + '/download?format=report' })
  assert.equal(report.statusCode, 200)
  const { assessment, evidenceReport } = report.json<Run>()
  assert.deepEqual(evidenceReport?.pairedCases, [1, 2])
  assert.deepEqual([assessment?.paired, assessment?.gains, assessment?.losses, assessment?.unverifiedPairs], [2, 1, 1, 1])
  assert.equal(assessment?.observations?.selected.first.unverified, 1)
  const third = evidenceReport?.publicAttempts?.filter(entry => entry.example === 3)
  assert.deepEqual(third?.map(t => [t.side, t.status]).sort(), [['candidate', 'failed'], ['original', 'completed']])
  assert.equal(third?.find(t => t.side === 'candidate')?.executionId, run.comparisons![2].executionIds?.candidate)
})

for (const mode of ['absent', 'paired', 'split']) test('commissioned counts survive selection of the starting version, ' + mode, async t => {
  const goal = '两个不同输入都必须各测起始版和候选版一次。'
  const compare = mode !== 'absent'
  const { flow, app, completed } = await fixture(t, {
    designTool,
    answer: async () => ({ output: 'Y', skillRead: null }),
    session: async session => {
      const call = agentCalls(session, [])
      await call('record_requirements', { measurements: [
        { quote: goal, side: 'both', scope: 'all', unit: 'inputs', count: 2 },
      ] })
      await call('prepare_trial', { baseline: true })
      if (compare) await call('propose_candidate', trialProposal)
      if (mode === 'split') await call('propose_candidate', {
        ...trialProposal, test: false, author: [{ ...trialProposal.author[0], body: '复查编号后分流。' }],
      })
      await call('add_probe', { prompt: 'B', exact: true, expected: 'Y', side: compare ? 'both' : 'original',
        candidate: mode === 'split' ? 2 : compare ? 1 : 0 })
      const finish = { candidate: 0, recommendation: 'keep', reason: '起始版可用。' }
      await call('finish', { ...finish, ...(mode !== 'paired' && { stopReason: '没有单个候选版测完两题。' }) })
    },
  })
  const run = await completed(flow.start({ goal, trial: 'A', expected: 'Y', exact: true }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  const view = (await app.inject({ url: runs + '/' + run.id })).json<Run>()
  const quota = view.commissionProgress?.requirements.find(row => row.quote === goal)
  if (mode === 'split') assert.deepEqual(run.attempts?.map(a =>
    a.comparisons?.filter(row => row.candidateVerdict).map(row => row.check.prompt)), [['A'], ['B']])
  assert.equal(quota?.missing, mode === 'split' ? 1 : compare ? 0 : 2)
  assert.equal(quota?.candidate, compare ? 1 : undefined)
  assert.equal(view.assessment?.fulfillment, mode === 'paired' ? 'met' : 'unverified')
  assert.equal(view.assessment?.observations?.selected.first.passed, 2)
  if (mode !== 'paired') assert.match(view.assessment?.gaps?.join('') ?? '', /尚缺/)
  if (compare) {
    const withdrawn = structuredClone(run)
    withdrawn.materialGroups!.find(g => g.id === 'development-inputs')!.revokedAt = Date.now()
    assert.equal(commissionProgress(withdrawn).requirements.find(row => row.quote === goal)?.missing, 4)
  }
})

for (const stopped of [true, false]) test('the report distinguishes stopping without a target from selecting a failed baseline, stopped=' + stopped, async t => {
  const { flow, app, completed } = await fixture(t, {
    designTool,
    answer: async () => ({ output: 'N', skillRead: null }),
    session: async session => {
      const call = agentCalls(session, [])
      await call('prepare_trial', { baseline: true })
      if (stopped) await call('propose_candidate', trialProposal)
      await call('finish', stopped ? { stop: true, reason: '未选择版本。' } : { candidate: 0, reason: '保留起始版成绩。' })
    },
  })
  const run = await completed(flow.start({ goal: '核对编号。', trial: 'A', expected: 'Y', exact: true, policy: 'specified' }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  const response = await app.inject({ url: runs + '/' + run.id + '/download?format=report' })
  assert.equal(response.statusCode, 200)
  const report = response.json<Run>()
  if (stopped) {
    assert.equal(report.assessment?.fulfillment, 'notAssessed')
    assert.equal(report.stoppedWithoutTarget, true)
    assert.deepEqual(report.assessment?.gaps, run.assessment?.gaps)
  } else {
    assert.equal(report.versionKind, 'baseline')
    assert.equal(report.assessment?.fulfillment, 'unmet')
    assert.equal(report.assessment?.observations?.selected.first.failed, 1)
  }
})

for (const workers of [1, 2, 3]) test(
  'selection and resume keep measured public slots after the middle dispatch fails, workers=' + workers,
  { timeout: 20000 }, async t => {
    const old = process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY
    process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY = String(workers)
    t.after(() => {
      if (old === undefined) delete process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY
      else process.env.HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY = old
    })
    const third = Promise.withResolvers<void>()
    let count = 1
    let paused = false
    let before: ReturnType<typeof publicMeasurements> = []
    const expected = workers === 1 ? [1] : [1, 3]
    const { flow, records, completed } = await fixture(t, {
      designTool,
      createTask: async () => task('public-' + (++count)),
      answer: async ({ prompt, skills = [] }) => {
        if (skills.length && prompt === 'public-2') {
          if (workers > 1) await third.promise
          throw new Error('第二例执行中断。')
        }
        if (skills.length && prompt === 'public-3') third.resolve()
        return { output: prompt + (skills.length ? ' A' : ' B'), skillRead: skills.length ? true : null }
      },
      session: async session => {
        const call = agentCalls(session, [])
        await call('prepare_trial', { baseline: true })
        assert.ok((await call('add_probe', { purpose: '日常任务核对' })).example)
        assert.ok((await call('add_probe', { purpose: '日常任务核对' })).example)
        const result = await call('propose_candidate', {
          reason: '核实分流', hypothesis: prediction,
          author: [{ name: 'routing', description: '按工单类型分流。', body: '按内部记录顺序处理。', summary: '常规分流' }],
        })
        assert.ok(result.error)
        const run = records.get(records.list()[0].id)!
        before = publicMeasurements(run, 1).filter(m => m.candidate === 1)
        await call('finish', { candidate: 1, reason: '验证已完成案例的装后表现。', installationTrials: expected.map(example => ({ example })), stopReason: '另一个输入执行中断，仍需核实。' })
      },
      acceptanceSession: async session => {
        if (!paused) {
          paused = true
          throw new Error('模拟验收中断')
        }
        const params = { findings: [], limitations: ['not sufficient for replacing the deployment'], disputes: [] }
        await fieldCalls(session)('submit_assessment', params)
      },
      })
    const saved = await completed(flow.start({ goal: '按类型分流并保留编号。', trial: 'public-1', deliveryReview: true }).id)
    assert.deepEqual(before.map(m => m.example), expected)
    assert.equal(saved.stage, 'failed', saved.error)
    assert.equal(saved.resumable, true)
    await new Promise(resolve => setImmediate(resolve))
    const run = await completed(flow.resume(saved.id).id)
    assert.equal(run.stage, 'ready', run.error)
    const retained = run.comparisons!.filter(row => row.kind === 'development')
    assert.deepEqual(retained.map(row => row.publicCase?.example), workers === 1 ? [1, 2] : [1, 2, 3])
    assert.deepEqual(run.unmeasuredProbes?.map(row => row.caseNo) ?? [], workers === 1 ? [3] : [])
    const failed = retained[1]
    assert.equal(failed.candidateVerdict, undefined)
    assert.equal(run.executionHistory!.find(t => t.id === failed.executionIds?.candidate)?.status, 'failed')
    assert.deepEqual(retained.filter(row => row.candidateVerdict).map(row => row.executionIds?.candidate), before.map(m => m.execution))
    assert.equal(run.delivery?.business?.cases.length, expected.length)
    assert.deepEqual(run.delivery?.trials?.map(row => row.publicCase?.example), expected)
    const tool = publicEvidenceTool({ run, log() {} }, model.apiKey)
    const cases = JSON.parse(publicReviewData(run, 1)).cases
    assert.deepEqual(cases.map((c: { example: number }) => c.example), retained.map(row => row.publicCase?.example))
    for (const { execution, example } of before) {
      const page = await tool.execute({ candidate: 1, execution }) as { text: string }
      const read = JSON.parse(page.text)
      assert.equal(read.measurement.example, example)
      assert.equal(read.answer.output, 'public-' + example + ' A')
    }
  },
)

function fieldCalls(session: SessionInput) {
  const invoke = agentCalls(session, [])
  return async (name: string, args: Record<string, unknown>) => {
    session.onModelActivity?.('started')
    session.onModelActivity?.('completed')
    return invoke(name, args)
  }
}

test('observeOnly version zero runs the same starting components as the public trial, even on a continuation', async t => {
  const { flow, completed } = await fixture(t, {
    answer: async ({ skills = [], prompt }) => ({
      output: prompt + (skills.length ? ' A' : ' ?'),
      skillRead: !!skills.length,
    }),
  })
  const parent = await completed(flow.start({ ...exactTrial, recommendationRequest: 'required', policy: 'repair' }).id)
  assert.equal(parent.selectionRationale?.decision, 'adopt')
  assert.equal(parent.delivery?.status, 'unverified')
  flow.engines.session = async session => {
    const call = agentCalls(session, [])
    const roster = await call('list_candidates', {})
    const observed = await call('add_probe', { observeOnly: true, candidate: 0, prompt: 'fresh observation' })
    assert.ok(!observed.error, observed.error)
    const reply = await call('inspect_trial_execution', { execution: observed.execution, view: 'answer' })
    assert.deepEqual(reply, { execution: observed.execution, submission: 'verified', output: observed.answer.output })
    const trial = await call('prepare_trial', { baseline: true })
    assert.equal(observed.answer.skillRead, trial.original.skillRead)
    assert.deepEqual(roster.baseline, trial.original.skillRead ? parent.skills!.map(skill => skill.name) : [])
    const source = await call('read_candidate', { candidate: 0, name: parent.skills![0].name })
    assert.equal(!source.error, trial.original.skillRead)
    await call('finish', { candidate: 0, reason: '保留起始版。' })
  }
  for (const baselineId of [undefined, parent.id]) {
    const run = await completed(flow.start({
      goal: '分流', trial: 'new public trial', expected: 'new public trial A', exact: true,
      parentId: parent.id, baselineId, policy: 'specified',
    }).id)
    assert.equal(run.stage, 'unchanged', run.error)
    const row = run.publicObservations![0]
    const item = run.executionHistory!.find(e => e.id === row.executionIds!.original)!
    const official = run.executionHistory!.find(e => e.id === run.comparisons![0].executionIds!.original)!
    assert.equal(item.components, official.components)
    assert.equal(item.components, digest(baselineId ? parent.skills!.map(componentDigest) : []))
    assert.equal(publicTrialSubmission(run, item)?.submitted.skillRead, !!baselineId)
    const swapped = { ...run, baselineId: baselineId ? undefined : parent.id }
    assert.equal(publicTrialSubmission(swapped, item), undefined)
  }
})

test('observeOnly can reopen an interrupted local seal only through its verified retry', async t => {
  const active = Promise.withResolvers<void>()
  const input = { candidate: 0, prompt: 'observe-recovery', observeOnly: true }
  let calls = 0
  const { flow, completed } = await fixture(t, {
    answer: async ({ signal, prompt }) => {
      if (prompt !== input.prompt) return { output: 'official', skillRead: null }
      calls++
      active.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { output: 'sealed reply', skillRead: null }
    },
    session: async session => {
      const call = agentCalls(session, [])
      const { job } = await call('add_probe', { ...input, background: true })
      await active.promise
      await call('cancel_trial_job', { id: job.id })
      const result = await call('add_probe', input)
      assert.equal(result.reused, true, result.error)
      const answer = await call('inspect_trial_execution', { execution: result.execution, view: 'answer' })
      assert.equal(answer.output, 'sealed reply', answer.error)
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: '保留起始版。' })
    },
  })
  const run = await completed(flow.start({
    goal: '核对交接', policy: 'specified', trial: 'official-task', expected: 'official', exact: true,
  }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(calls, 1)
  assert.equal(run.executionHistory?.filter((e) => e.status === 'reused').length ?? 0, 0)
  const [prior] = run.executionHistory!
  assert.equal(run.publicObservations?.[0]?.executionIds?.original, prior.id)
  assert.equal(run.publicObservations?.[0]?.reusedExecutions?.original?.executionId, prior.id)
  assert.equal(run.publicObservations?.[0]?.reusedExecutions?.original?.sourceRunId, run.id)
  assert.equal(publicTrialSubmission(run, prior)?.submitted.output, 'sealed reply')
  run.publicObservations![0].reusedExecutions!.original!.sourceRunId = 'another-run'
  assert.equal(publicTrialSubmission(run, prior), undefined)
})

test('a trial can finish with a verified observation of the selected version, without a scoring task', async t => {
  const requests: string[] = []
  const { flow, completed } = await fixture(t, {
    designTool,
    createTask: async () => assert.fail('no additional test requested'),
    reviewTask: async () => assert.fail('an observation needs no judge'),
    answer: async ({ prompt }) => {
      requests.push(prompt)
      return { output: 'A short sample', skillRead: null }
    },
    session: async session => {
      const call = agentCalls(session, [])
      const draft = await call('propose_candidate', {
        test: false, reason: 'Alternative phrasing',
        author: [{ name: 'brief', description: 'Write briefly', body: 'Use short sentences.', summary: 'Short prose' }],
      })
      assert.equal(draft.candidate, 1, draft.error)
      const answer = await call('add_probe', { candidate: 0, prompt: 'Describe a trail.', observeOnly: true })
      assert.equal(answer.answer.output, 'A short sample')
      await call('finish', { candidate: 0, reason: 'Show the original answer' })
    },
  })
  const run = await completed(flow.start({ goal: 'Preview the writing style', policy: 'trial' }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.deepEqual(requests, ['Describe a trail.'])
  assert.equal(run.publicObservations?.[0].original?.output, 'A short sample')
  assert.equal(run.assessment?.fulfillment, 'notAssessed')
})

test('observeOnly dispatches one chosen actor, persists a receipt and never changes formal progress', async t => {
  const observed: string[] = []
  const checks: string[] = []
  const visible: string[] = []
  const input = { observeOnly: true, prompt: 'preview', inputs: { 'in.txt': 'new-day' }, deliverables: ['out.txt'] }
  const { flow, completed, records } = await fixture(t, {
    designTool,
    createTask: async () => assert.fail('no generated test or reference'),
    reviewTask: async ({ check }) => {
      checks.push(check.prompt)
      assert.notEqual(check.prompt, input.prompt)
      return { status: 'accept', reason: 'checked' }
    },
    answer: async ({ skills, files, prompt }) => {
      const side = skills?.[0]?.name ?? 'original'
      if (prompt === input.prompt) {
        observed.push(side)
        assert.ok(files && files.inputs['in.txt'] === 'new-day')
        assert.doesNotMatch(JSON.stringify(files), /FORMAL|PRIVATE/)
        return { output: 'preview ' + side, skillRead: null, artifacts: { 'out.txt': 'submitted ' + side } }
      }
      return { output: 'FORMAL', skillRead: null }
    },
    session: async session => {
      const call = agentCalls(session, visible)
      const draft = await call('propose_candidate', {
        reason: '检查分流', test: false,
        author: [{ name: 'routing', description: '工单分流。', body: '按类型分流。', summary: '分流' }],
      })
      assert.equal(draft.candidate, 1, draft.error)
      const first = await call('add_probe', input)
      assert.equal(first.graded, false, first.error)
      assert.equal(first.diagnosticOnly, true)
      assert.equal(first.candidate, 1)
      assert.equal(first.reused, false)
      assert.equal(first.answer.artifacts['out.txt'], 'submitted routing')
      const inspect = await call('inspect_trial_execution', { execution: first.execution, file: 'artifacts/out.txt' })
      assert.equal(inspect.text, 'submitted routing', inspect.error)
      const repeat = await call('add_probe', { ...input, purpose: 'different purpose', candidate: 1 })
      assert.equal(repeat.execution, first.execution)
      assert.equal(repeat.durationMs, first.durationMs)
      assert.equal(repeat.reused, true)
      const job = await call('add_probe', { ...input, candidate: 0, background: true })
      const original = (await call('wait_trial_job', { id: job.job.id })).result
      assert.equal(original.answer.output, 'preview original')
      assert.notEqual(original.execution, first.execution)
      assert.equal((await call('list_candidates', {})).editingCandidate, 1)
      assert.ok((await call('finish', { candidate: 1, reason: '尚无正式依据' })).error)
      const trial = await call('prepare_trial', { baseline: true })
      assert.ok(!trial.error, trial.error)
      assert.ok((await call('finish', { candidate: 1, reason: '观察不能替代候选试用' })).error)
      const test = await call('check_candidate', { candidate: 1 })
      assert.equal(test.extra.length, 0)
      assert.ok((await call('record_experiment', {
        candidate: 1, control: 0, examples: [2], conditions: '观察', lesson: '分流', conclusion: 'supported',
      })).error)
      await call('finish', { candidate: 0, reason: '保留原版。' })
    },
  })
  const run = await completed(flow.start({
    goal: '工单分流', trial: 'check', expected: 'FORMAL', exact: true, policy: 'specified',
  }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.deepEqual(observed, ['routing', 'original'])
  assert.deepEqual(checks, [])
  assert.equal(run.comparisons?.length, 1)
  assert.equal(run.attempts?.[0].comparisons?.length, 1)
  assert.equal(run.publicObservations?.length, 2)
  for (const row of run.publicObservations!) {
    assert.ok(!row.grading && !row.review && !row.originalVerdict && !row.candidateVerdict)
    assert.equal(row.check.expected, '')
    assert.equal(row.revision, 1)
    assert.equal(row.observeOnly, true)
  }
  assert.ok(!run.unmeasuredProbes?.length && !run.diagnosticProbes?.length)
  assert.equal(run.steps?.filter(s => s.trialExecution && s.tool === 'add_probe' && s.reused).length, 1)
  const files = { inputs: input.inputs, outputs: {} }
  assert.ok(records.usedForDevelopment(run.id, input.prompt, files))
  assert.ok(!records.usedForDevelopment('another-project', input.prompt, files))
})

test('observeOnly rejects credentials and grading fields before dispatch', async t => {
  const visible: string[] = []
  const calls: string[] = []
  const proposal = { observeOnly: true, prompt: 'daily', outputMode: 'fixed', inputs: { 'in.txt': 'public' }, deliverables: ['out.txt'] }
  const { flow, completed } = await fixture(t, {
    createTask: async () => assert.fail('the author supplied the task'),
    answer: async ({ prompt, files }) => {
      calls.push(prompt)
      return { output: 'done', skillRead: null, artifacts: { 'out.txt': files?.inputs['in.txt'] ?? '' } }
    },
    session: async session => {
      const call = agentCalls(session, visible)
      await assert.rejects(
        call('add_probe', { ...proposal, inputs: { 'in.txt': 'Authorization: Bearer secret-token' } }),
        /无效的工具请求/,
      )
      for (const extra of [
        { candidate: 1 },
        { expected: 'foo' }, { scoring: {} },
        { inputs: { '../escape.txt': 'input' } }, { outputs: { 'out.txt': '' } },
        { service: { routes: [{ method: 'GET', path: '/abc', response: 'text', expect: 'required' }] } },
      ]) {
        const result = await call('add_probe', { ...proposal, ...extra })
        assert.ok(result.error, JSON.stringify(extra))
      }
      assert.equal((await call('add_probe', { ...proposal, outputs: {} })).answer.artifacts['out.txt'], 'public')
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: '保留原版。' })
    },
  })
  const run = await completed(flow.start({
    goal: '制作文件', dailyRequest: 'daily', trial: 'formal', expected: 'EXPECTED-KEY', reference: 'PRIVATE-MANUAL',
    policy: 'specified',
  }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(run.publicObservations?.length, 1)
  assert.equal(run.publicObservations![0].check.fileTask?.actorView, 'daily')
  assert.deepEqual(calls, ['daily', 'formal'])
})

test('observeOnly reopens the exact daily receipt and recollects when the private collection contract changes', async t => {
  let count = 0
  let prior = ''
  let originalMs = -1
  const input = {
    observeOnly: true, prompt: 'daily', candidate: 0, outputMode: 'fixed', inputs: { 'in.txt': 'D' }, deliverables: ['first.txt'],
  }
  const { flow, completed, db, engines } = await fixture(t, {
    answer: async ({ prompt, files }) => {
      if (prompt === 'daily') count++
      return { output: 'FORMAL', skillRead: null, artifacts: files && { [files.outputs[0]]: 'submitted' } }
    },
    session: async session => {
      const call = agentCalls(session, [])
      const row = await call('add_probe', input)
      assert.ok(!row.error, row.error)
      if (!prior) {
        prior = row.execution
        originalMs = row.durationMs
        throw new Error('restart after observation')
      }
      assert.equal(row.reused, true)
      assert.equal(row.execution, prior)
      assert.equal(row.durationMs, originalMs)
      const fresh = await call('add_probe', { ...input, deliverables: ['second.txt'] })
      assert.equal(fresh.reused, false)
      assert.notEqual(fresh.execution, prior)
      assert.deepEqual(fresh.answer.artifacts, { 'second.txt': 'submitted' })
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: '保留原版。' })
    },
  })
  const paused = await completed(flow.start({
    goal: '总览', trial: 'formal', expected: 'FORMAL', dailyRequest: 'daily', policy: 'specified',
  }).id)
  assert.equal(paused.stage, 'failed')
  assert.equal(count, 1)
  await flow.close()
  const reopened = new Records(db)
  const next = new Workflow(flow.runtime, reopened, engines)
  try {
    const final = Promise.withResolvers<Run>()
    reopened.watch(paused.id, run => { if (terminal(run.stage)) final.resolve(run) })
    next.resume(paused.id)
    const run = await final.promise
    assert.equal(run.stage, 'unchanged', run.error)
    assert.equal(count, 2)
    const [first, second] = run.executionHistory!.filter(e => e.task.includes('观察'))
    assert.equal(first.input, second.input)
    assert.notEqual(first.version, second.version)
    assert.equal(run.comparisons?.length, 1)
    assert.equal(run.publicObservations?.length, 2)
    assert.equal(run.publicObservations![0].original!.artifacts!['first.txt'], 'submitted')
    const read = (owner: Run) => inspectTrialExecution(owner, [], []).execute({ execution: first.id, view: 'answer' })
    assert.deepEqual(await read(run), { execution: first.id, submission: 'verified', output: 'FORMAL' })
    const alias = structuredClone(run)
    alias.comparisons![0].executionIds = { original: first.id }
    await assert.rejects(read(alias), /有效的执行编号/)
    // The actor sees the same daily request for both observations. Neither a
    // swapped collection path nor a changed version can inherit the receipt.
    for (const change of [
      (_: Run, item: typeof first) => { delete item.receipt },
      (_: Run, item: typeof first) => { item.receipt!.complete = false },
      (_: Run, item: typeof first) => { item.receipt!.sessionId = '' },
      (_: Run, item: typeof first) => { item.receipt!.evidenceDigest = '' },
      (_: Run, item: typeof first) => { item.receipt!.operationId = second.id },
      (_: Run, item: typeof first) => { item.receipt!.requestDigest = second.receipt!.requestDigest },
      (_: Run, item: typeof first) => { item.version = item.receipt!.version = second.version },
      (_: Run, item: typeof first) => { item.components = digest(['other']) },
      (_: Run, item: typeof first) => { delete item.dependencies },
      (_: Run, item: typeof first) => { item.grading = 'graded' },
      (copy: Run) => { copy.projectId = 'another-project' },
      (copy: Run) => { copy.publicObservations![0].check.fileTask!.deliverables = ['second.txt'] },
      (copy: Run) => { copy.publicObservations![0].check.expected = 'FORMAL' },
      (copy: Run) => { copy.publicObservations![0].candidateNo = 1 },
      (copy: Run) => { copy.publicObservations![0].original!.output = 'other' },
    ]) {
      const copy = structuredClone(run)
      const item = copy.executionHistory!.find(e => e.id === first.id)!
      change(copy, item)
      assert.equal(publicTrialSubmission(copy, item), undefined)
      await assert.rejects(read(copy), /公开答卷/)
    }
  } finally {
    await next.close()
    reopened.close()
  }
})

test('cancelling an observation keeps its exposure and retries only on an explicit request', async t => {
  let calls = 0
  const active = Promise.withResolvers<void>()
  const input = { candidate: 0, prompt: 'observe-day', observeOnly: true }
  const { flow, completed, records } = await fixture(t, {
    answer: async ({ signal, prompt }) => {
      if (prompt !== input.prompt) return { output: 'official', skillRead: null }
      if (++calls === 1) {
        active.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        signal.throwIfAborted()
      }
      if (calls === 2) throw new Error('临时执行失败')
      return { output: 'ok', skillRead: null }
    },
    session: async session => {
      const call = agentCalls(session, [])
      const { job } = await call('add_probe', { ...input, background: true })
      await active.promise
      assert.ok(records.usedForDevelopment(records.list()[0].id, input.prompt))
      assert.ok((await call('add_probe', input)).error)
      const cancelled = await call('cancel_trial_job', { id: job.id })
      assert.equal(cancelled.job.status, 'cancelled')
      assert.equal(cancelled.result, undefined)
      assert.equal((await call('add_probe', { ...input, deliverables: ['another.txt'] })).dispatched, false)
      assert.equal(calls, 1)
      const failed = await call('add_probe', input)
      assert.equal(failed.graded, false)
      assert.equal(failed.diagnosticOnly, true)
      assert.ok(failed.error)
      assert.equal(failed.answer, undefined)
      assert.equal(calls, 2)
      assert.equal((await call('add_probe', input)).reused, false)
      assert.equal((await call('add_probe', input)).reused, true)
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: '保留原版' })
    },
  })
  const run = await completed(flow.start({
    goal: '核对交接', policy: 'specified', trial: 'official-task', expected: 'official', exact: true,
  }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(calls, 3)
  const history = run.executionHistory!.filter(t => t.task.includes('观察'))
  assert.deepEqual(history.map(t => t.status), ['interrupted', 'failed', 'completed'])
  assert.equal(history[1].retryOf, history[0].id)
  assert.equal(history[2].retryOf, history[1].id)
  assert.equal(run.publicObservations?.length, 1)
  assert.equal(run.publicObservations![0].executionIds!.original, history[2].id)
  assert.equal(run.comparisons?.length, 1)
})

test('a scored run of the same prompt is fresh and cannot grade an observation retrospectively', async t => {
  let n = 0
  const { flow, completed, records } = await fixture(t, {
    answer: async () => ({ output: ++n === 1 ? 'one-off preview' : 'official', skillRead: null }),
    session: async session => {
      const call = agentCalls(session, [])
      const input = { candidate: 0, observeOnly: true, prompt: 'daily-order' }
      const before = await call('add_probe', input)
      assert.equal(before.graded, false)
      assert.equal(before.answer.output, 'one-off preview')
      const checked = await call('prepare_trial', { baseline: true })
      assert.equal(checked.original.output, 'official')
      assert.equal(checked.verdict.status, 'pass')
      const again = await call('add_probe', input)
      assert.equal(again.execution, before.execution)
      assert.equal(again.answer.output, before.answer.output)
      await call('finish', { candidate: 0, reason: '正式试用成功' })
    },
  })
  const run = await completed(flow.start({
    goal: '核对交接', policy: 'specified', trial: 'daily-order', expected: 'official', exact: true,
  }).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(n, 2)
  const observation = run.publicObservations![0]
  assert.equal(observation.originalVerdict, undefined)
  assert.equal(observation.grading, undefined)
  assert.notEqual(run.comparisons![0].executionIds!.original, observation.executionIds!.original)
  assert.equal(records.usedForDevelopment(run.id, 'daily-order'), true)
})

test('a damaged observation cannot be reused, silently replaced, or promoted to a scored case', async t => {
  const input = { observeOnly: true, candidate: 0, prompt: 'observed task' }
  let execution = ''
  let count = 0
  const { app, flow, records, completed } = await fixture(t, {
    answer: async ({ prompt }) => {
      if (prompt === input.prompt) count++
      return { output: 'original text', skillRead: null }
    },
    session: async session => {
      const call = agentCalls(session, [])
      const result = await call('add_probe', input)
      if (!execution) {
        execution = result.execution
        throw new Error('simulated restart')
      }
      assert.ok(result.error)
      assert.equal(result.graded, false)
      assert.equal(result.answer, undefined)
      assert.equal((await call('inspect_trial_execution', { execution })).submission, 'unverified')
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: '保留原版' })
    },
  })
  const paused = await completed(flow.start({
    goal: '核对清单', policy: 'specified', trial: 'official only', expected: 'original text', exact: true,
  }).id)
  assert.ok(execution)
  paused.publicObservations![0].original!.output = 'corrupted response'
  records.put(paused)
  await new Promise(resolve => setImmediate(resolve))
  const run = await completed(flow.resume(paused.id).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(count, 1)
  assert.equal(run.comparisons?.length, 1)
  assert.equal(run.publicObservations![0].executionIds!.original, execution)
  const visible = (await app.inject({ url: runs + '/' + run.id })).json()
  assert.equal(visible.publicObservations[0].original, undefined)
})

test('a field reviewer can audit adverse public observations without grading, nominating or counting them', async t => {
  let reviewed = false
  const order = (value: string) => ({ 'order.txt': value })
  const task = (value: string) => ({ inputs: order(value), outputs: {}, deliverables: ['report.txt'] })
  const { flow, visible, completed } = await fixture(t, {
    answer: async ({ files }) => ({
      output: 'received', skillRead: false,
      artifacts: { 'report.txt': files!.inputs['order.txt'] === 'edge' ? 'wrong' : 'processed' },
    }),
    session: async session => {
      const call = agentCalls(session, visible)
      const result = await call('add_probe', {
        observeOnly: true, prompt: 'process', candidate: 0, inputs: order('edge'), deliverables: ['report.txt'],
        purpose: 'not a reviewer instruction',
      })
      assert.equal(result.answer?.artifacts?.['report.txt'], 'wrong', result.error)
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: 'inspect original' })
    },
    grade: async () => assert.fail('no rubric or key'),
    acceptanceSession: async session => {
      const call = fieldCalls(session)
      if (session.tools.some(s => s.name === 'review_scope')) {
        assert.doesNotMatch(JSON.stringify(session.context), /edge|not a reviewer instruction/)
        await call('submit_assessment', { focus: 'file', disconfirm: 'wrong order', paired: false, rationale: 'original' })
        return
      }
      const state = await call('acceptance_state', {})
      assert.equal(state.publicObservations.diagnosticOnly, true)
      assert.deepEqual(state.publicObservations.entries, [{ observation: 1, side: 'original', recorded: true }])
      const sample = await call('acceptance_state', { publicObservation: 1 })
      assert.equal(sample.diagnosticOnly, true, sample.error)
      assert.equal(sample.graded, false)
      assert.deepEqual(sample.input.inputs, order('edge'))
      assert.equal(sample.answer.artifacts['report.txt'], 'wrong')
      assert.doesNotMatch(JSON.stringify(sample), /not a reviewer instruction|secret-order-732/)
      assert.ok((await call('acceptance_state', { publicObservation: 2 })).error)
      assert.deepEqual((await call('acceptance_state', {})).evidence, state.evidence)
      const result = await call('submit_assessment', {
        findings: [], limitations: ['ungraded development issue'], disputes: [],
      })
      assert.ok(session.isDone(), JSON.stringify(result))
      reviewed = true
    },
  })
  const run = await completed(flow.start({
    goal: 'Process orders', trial: 'process', fileTask: { ...task('first-order'), presenceOnly: ['report.txt'] },
    deliveryReview: true,
  }).id)
  assert.equal(run.stage, 'unchanged', run.error ?? run.stage)
  assert.equal(reviewed, true)
  assert.equal(run.acceptance!.field!.report!.coverage.cases, 1)
  assert.equal(run.publicObservations?.length, 1)
  assert.doesNotMatch(visible.join(''), /secret-order-732/)
})

for (const source of ['import', 'author'])
test(source + ' can select either tested dependency version without inheriting the other score', { skip: !process.env.HG_CODEX_BIN && !process.env.HG_BWRAP_BIN && 'Requires Bubblewrap' }, async t => {
  const root = await wheelhouse(t)
  const add = (version: string) => writeFile(join(root, 'calculator-' + version + '-py3-none-any.whl'),
    wheel('calculator', version, 'release = ' + version))
  const remote = fixtureOrigin()
  remote.files.set('skills/sample-table/scripts/compute.py', 'import calculator\nprint(calculator.release)')
  remote.files.set('skills/sample-table/requirements.txt', 'calculator>=1')
  const calls: string[] = []
  const { flow, records, completed } = await fixture(t, {
    designTool,
    discoveryTransport: () => remote.io,
    session: async session => {
      const call = fieldCalls(session)
      let selection
      if (source === 'import') {
        const search = await call('search_plugins', { query: 'tables', providers: ['skills-sh'] })
        const found = await call('inspect_plugin', { id: search.candidates[0].id })
        const imported = await call('import_plugin', { inspectionId: found.inspectionId })
        assert.ok(imported.components, JSON.stringify(imported))
        selection = { catalogIds: [imported.components[0].catalogId] }
      } else {
        selection = { author: [{
          name: 'sample-table', description: 'Choose the local calculator.', summary: 'Show the calculator version.',
          body: 'Run python3 .agents/skills/sample-table/scripts/compute.py to identify the release.',
          files: { 'scripts/compute.py': [
            '# /// script', '# dependencies = ["calculator>=1"]', '# ///', 'import calculator', 'print(calculator.release)',
          ].join('\n') },
        }] }
      }
      await call('prepare_trial', { baseline: false })
      const draft = await call('propose_candidate', { ...selection, reason: 'try a helper' })
      assert.ok(draft.preparationError, JSON.stringify(draft))
      assert.equal(calls.length, 0)
      await add('1')
      const blocked = await call('add_probe', { observeOnly: true, prompt: 'new input', candidate: draft.candidate })
      assert.ok(blocked.error, JSON.stringify(blocked))
      assert.equal(calls.length, 0)
      const checked = await call('propose_candidate', {
        retain: ['sample-table'], test: false, reason: 'verify the project setup',
      })
      assert.ok(checked.draft && !checked.preparationError, JSON.stringify(checked))
      assert.match(checked.prerequisites.join(' '), /空项目.*calculator==1.*HG_CUSTOMIZATION_WHEELHOUSE/)
      const detail = await call('list_candidates', { candidate: checked.candidate })
      assert.deepEqual(detail.prerequisites, checked.prerequisites)
      assert.equal(calls.length, 0)
      const first = await call('propose_candidate', { retain: ['sample-table'], reason: 'first runtime' })
      assert.equal(first.verdict?.status, 'pass', JSON.stringify(first))
      assert.equal(first.candidate, checked.candidate)
      assert.deepEqual(first.prerequisites, checked.prerequisites)
      await add('2')
      const second = await call('propose_candidate', { retain: ['sample-table'], reason: 'new runtime', refreshDependencies: true })
      assert.equal(second.verdict?.status, 'fail', JSON.stringify(second))
      assert.notEqual(first.candidate, second.candidate)
      await call('finish', { candidate: first.candidate, reason: 'Use the working combination' })
    },
    answer: async ({ skills, prompt }) => {
      const version = skills?.[0]?.wheels?.pins[0] ?? ''
      calls.push(version)
      return { output: prompt + (version === 'calculator==1' ? ' A' : ' B'), skillRead: true }
    },
  })
  const result = await completed(flow.start({
    ...fixedRequest, goalAllowOutboundSearch: true, installationTrials: [{}],
    materialGroups: [{ id: 'development-inputs', label: '公开试用', purpose: 'development', allowOutboundSearch: true }],
  }).id)
  assert.equal(result.stage, 'ready', result.error ?? JSON.stringify(result.steps?.slice(-1)))
  assert.deepEqual(calls, ['calculator==1', 'calculator==2', 'calculator==1'])
  const { componentChanges } = await import('../src/contrast.ts')
  assert.deepEqual(componentChanges(result.attempts![1].skills, result.attempts![2].skills)[0]?.parts, ['runtime'])
  const archive = unzipSync(records.archive(result.id)!)
  const guide = strFromU8(archive['README.md'])
  assert.match(guide, /sample-table.*calculator==1.*HG_CUSTOMIZATION_WHEELHOUSE/)
  assert.ok(!guide.includes(root) && !guide.includes('calculator==2'))
  const manifest = JSON.parse(strFromU8(archive['manifest.json']))
  assert.deepEqual(manifest.components[0].dependencies.packages, ['calculator>=1'])
  assert.deepEqual(manifest.dependencyLock.components[0].wheels.pins, ['calculator==1'])
  const reuse = flow.start({ ...fixedRequest, trial: 'new input', expected: 'new input A', parentId: result.id, reuseSkill: true })
  const reused = await completed(reuse.id)
  assert.equal(reused.stage, 'ready', JSON.stringify([reused.error, reused.activities.slice(-3)]))
  assert.equal(calls.at(-1), 'calculator==1')
})

test('continuations let research keep its authorized originals without granting new or replaced inputs', async t => {
  const clues: string[][] = []
  const { app, completed } = await fixture(t, {
    designTool,
    session: async s => {
      const call = agentCalls(s, [])
      if (s.finish === 'finish_public_research') {
        const grant = (s.context as { authorizedForOutbound: {
          trial?: string; attachments?: { name: string; id: string; output?: true }[]
        } }).authorizedForOutbound
        const seen = [grant.trial ?? '']
        for (const file of grant.attachments ?? []) {
          const read = await call('read_search_attachment', { id: file.id })
          assert.equal(file.output, file.name === 'out.txt' ? true : undefined)
          seen.push(file.output ? 'reference=' + read.content : read.content)
        }
        clues.push(seen)
        await call('finish_public_research', { summary: 'Finished lookup.' })
        return
      }
      await call('run_public_research', {})
      await call('prepare_trial', { baseline: true })
      await call('finish', { candidate: 0, reason: 'Keep the original.' })
    },
    answer: async () => ({ skillRead: null, output: '', artifacts: { 'out.txt': 'ok' } }),
  })
  const submit = async (fields: object, inputs?: Record<string, string>) => {
    const issued = await app.inject({ method: 'POST', url: runs, payload: {
      ...fields, ...(inputs && { fileTask: { inputs, outputs: { 'out.txt': 'ok' } } }),
    } })
    assert.equal(issued.statusCode, 202, issued.body)
    const run = await completed(issued.json().id)
    assert.equal(run.stage, 'unchanged', run.error)
    return run.id
  }
  const group = { id: 'development-inputs', purpose: 'development', allowOutboundSearch: true }
  const files = { 'original.txt': 'public example', 'change.txt': 'old example' }
  const parentId = await submit({ goal: 'Compare labels', trial: 'Inspect files', policy: 'trial', materialGroups: [group] }, files)
  const changed = { ...files, 'change.txt': 'replacement', 'added.txt': 'internal example' }
  await submit({ parentId, trialMandatory: true })
  const next = await submit({ parentId }, changed)
  await submit({ parentId: next, trialMandatory: true })
  await submit({ parentId: next, materialGroups: [group] }, changed)
  await submit({ parentId: next, materialGroups: [{ id: group.id, purpose: group.purpose,
    searchInputs: [{ field: 'trial' }, { field: 'input', file: 'original.txt' }] }] }, changed)
  await submit({ parentId, materialGroups: [{ ...group, allowOutboundSearch: false }] }, changed)
  assert.deepEqual(clues, [
    ['Inspect files', 'public example', 'old example', 'reference=ok'],
    ['Inspect files', 'public example', 'old example', 'reference=ok'],
    ['Inspect files'],
    ['Inspect files'],
    ['Inspect files', 'public example', 'replacement', 'internal example', 'reference=ok'],
    ['Inspect files', 'public example'],
  ])
})

test('internal-only sources can be tried without giving the author access to their implementation', async t => {
  const remote = fixtureOrigin()
  const path = 'skills/sample-table/SKILL.md'
  remote.files.set(path, remote.files.get(path)!.replace('name: sample-table', 'name: sample-table\nlicense: Trial-Only'))
  const reads: boolean[][] = []
  const { app, completed } = await fixture(t, {
    designTool, discoveryTransport: () => remote.io,
    session: async s => {
      const call = agentCalls(s, [])
      const found = await call('search_plugins', { query: 'tables', providers: ['skills-sh'] })
      const checked = await call('inspect_plugin', { id: found.candidates[0].id })
      const imported = await call('import_plugin', { inspectionId: checked.inspectionId })
      const id = imported.components[0].catalogId
      const text = await call('inspect_skill', { id })
      const file = await call('read_skill_file', { id, path: 'references/table.csv' })
      await call('prepare_trial', { baseline: true })
      const tried = await call('propose_candidate', { catalogIds: [id], reason: 'Use table.' })
      const content = await call('read_candidate', { candidate: tried.candidate, name: 'sample-table' })
      reads.push([!!text.markdown, !!file.content, !!content.markdown])
      assert.equal(tried.candidate, 1, JSON.stringify(tried))
      await call('finish', { candidate: 0, reason: 'Discard this trial.' })
    },
  })
  for (const trialOnly of [false, true]) {
    const issued = await app.inject({ method: 'POST', url: runs, payload: {
      ...example, policy: 'trial', trialOnly, goalAllowOutboundSearch: true,
      materialGroups: [{ id: 'development-inputs', purpose: 'development', allowOutboundSearch: true }],
    } })
    assert.equal(issued.statusCode, 202, issued.body)
    const result = await completed(issued.json().id)
    assert.equal(result.stage, 'unchanged', result.error)
    assert.equal(!!result.trialOnly, trialOnly)
  }
  assert.deepEqual(reads, [[false, false, false], [true, true, true]])
})

test('a lookup reply resumes the same agent and authorizes just the declaration shown by the service', async t => {
  const { checkSessionDependencies, checkSessionOutboundSearch } = await import('../src/controls.ts')
  const saved = process.env
  const root = await mkdtemp(join(tmpdir(), 'hg-package-question-'))
  process.env = { ...saved, HG_CUSTOMIZATION_DIR: root, HG_CUSTOMIZATION_ANALYSIS_PACKAGES: '' }
  t.after(async () => { process.env = saved; await rm(root, { recursive: true, force: true }) })
  const { received } = mockSource(t)
  const packages = ['accumulator>=1', 'part==1']
  const request = { question: 'Check the data?', packageLookup: { purpose: 'analysis', packages } }
  const seen: unknown[] = []
  const { app, flow, records, completed } = await fixture(t, {
    session: async session => {
      const call = agentCalls(session, [])
      const { pendingMessages } = session.context as { pendingMessages?: { messageId: string; packageLookup: unknown }[] }
      for (const m of pendingMessages ?? []) {
        seen.push(m.packageLookup)
        await call('reply_to_user', { messageId: m.messageId, reply: 'Received.' })
      }
      if (!pendingMessages?.length && seen.length) {
        await call('ask_user', { question: 'What should I do next?' })
        return
      }
      const result = await call('analyze_python', { code: 'import accumulator; print(accumulator.part.n)', packages })
      if (!seen.length) {
        assert.match(result.error, /ask_user/)
        assert.equal(received.length, 0)
        await call('ask_user', request)
      } else {
        assert.ok(received.includes('https://pypi.org/simple/accumulator/'))
        if (process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN) assert.equal(result.stdout, '1\n')
        await call('ask_user', { question: 'Any other questions?' })
      }
    },
  })
  const pending = await completed(flow.start({ ...fixedRequest, goalAllowOutboundSearch: false }).id)
  const id = pending.id
  assert.equal(pending.stage, 'waiting', pending.error)
  const lookup = { ...request.packageLookup, hosts: ['pypi.org', 'files.pythonhosted.org'] }
  assert.deepEqual((await app.inject({ method: 'GET', url: runs + '/' + id })).json().packageLookup, lookup)
  assert.match(pending.question!, /pypi\.org.*files\.pythonhosted\.org.*间接依赖/)
  const operationId = crypto.randomUUID()
  const reply = { operationId, text: 'Continue', resolvesClarification: true, questionId: pending.questionId }
  const send = (fields: object) => app.inject({ method: 'POST', url: runs + '/' + id + '/messages', payload: { ...reply, ...fields } })
  const permitted = (names: string[]) => checkSessionDependencies(pending, records, names).allowed
  assert.equal(permitted(packages), false)
  assert.equal((await send({ allowPackageLookup: true, questionId: 'stale' })).statusCode, 409)
  assert.equal((await send({ allowPackageLookup: true })).statusCode, 202)
  const next = await completed(id)
  assert.equal(next.stage, 'waiting', next.error)
  assert.equal(next.packageLookup, undefined)
  assert.deepEqual(seen, [{ ...lookup, allowed: true }])
  assert.equal((await send({})).statusCode, 409)
  assert.equal((await send({ operationId: crypto.randomUUID(), questionId: next.questionId, allowPackageLookup: true })).statusCode, 409)
  assert.equal(permitted(packages.toReversed()), true)
  assert.equal(permitted(['accumulator>=1']), false)
  assert.equal(permitted(['accumulator>=2', 'part==1']), false)
  assert.equal(checkSessionOutboundSearch(next, records).allowed, false)
  const copy = flow.start({ parentId: id, goal: 'Follow-up commission' })
  assert.equal(checkSessionDependencies(copy, records, packages).allowed, false)
  assert.equal((await completed(copy.id)).stage, 'waiting')
  flow.updateRunControls(id, { action: 'withdraw_message', messageId: operationId })
  assert.equal(permitted(packages), false)
})
