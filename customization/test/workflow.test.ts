import type { AnswerAdapter } from '../src/answer-adapters.ts'
import { citedDocuments } from './knowledge-rules-fixture.ts'
import { trials } from '../src/trials.ts'
import { fixtureOrigin } from './discovery-fixture.ts'
import assert from 'node:assert/strict'
import { requirementLink } from '../src/protocol.ts'
import { test, type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strFromU8, unzipSync } from 'fflate'
import { Records, terminal } from '../src/records.ts'
import { Registry } from '../src/registry-store.ts'
import { componentDigest } from '../src/components.ts'
import { Workflow, type Engines } from '../src/workflow.ts'
import { api } from '../src/api.ts'
import { example, type Runtime } from '../src/config.ts'
import { designTool, type design, type Design, type DesignerInput } from '../src/designer.ts'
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
  const { context, instructions, tools } = session
  visible.push(JSON.stringify({ context, instructions, tools }))
  return async (name: string, args: Record<string, unknown>) => {
    const reply = await dispatchTool(session, { kind: 'tool', name, args })
    visible.push(reply.output)
    return JSON.parse(reply.output)
  }
}

// Script the agent's decisions while exercising the workflow's actual session tools.
// Fixtures can supply deliberately malformed components to probe the publication boundary.
function scriptedAgent(decide: typeof design, visible: string[]): Pick<Engines, 'session' | 'designTool'> {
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
      const { goal, reference, previous } = context as Pick<DesignerInput, 'goal' | 'reference' | 'previous'>
      const plan = session.tools.some((tool) => tool.name === 'prepare_acceptance') && {
        rationale: '此处只验证公开首例的分流结果，其他输入由独立会话验收。',
        items: [{
          capability: '保留编号并分流', purpose: '普通工单', evidence: '分别核对工单编号和分流码',
          category: 'routine', method: 'paired', count: 1,
        }],
      }
      const trial = (await call('prepare_trial', plan ? { plan } : {})) as Pick<
        DesignerInput,
        'check' | 'original' | 'verdict' | 'publicExamples'
      >
      let attempt: DesignerInput['attempt']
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
          await call('finish', { candidate: 0, reason })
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
        await call('finish', { candidate: result.candidate, reason })
        break
      }
      assert.ok(session.isDone())
    },
  }
}

async function fixture(t: TestContext, overrides: Partial<Engines & AnswerAdapter> & { design?: typeof design } = {}) {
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
        verify: verify ?? (async () => {}),
      },
      ...actors,
    },
    ...custom,
  }
  const flow = new Workflow(runtime, records, engines)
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

test('answers stay separate, both actors receive the same input, export is verified and survives restart', async (t) => {
  let authorCalls = 0
  let installed = ''
  const { app, completed, db, records, visible } = await fixture(t, {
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
    [
      ['development', 'agent', example.trial],
      ['validation', 'agent', 'new task'],
    ],
  )
  assert.doesNotMatch(visible.join(''), /new task/)
  const spans = run.activities.filter(e => e.trace?.state === 'started')
  const comparison = spans.filter(e => e.trace?.caseNo === 2)
  assert.deepEqual(comparison.map(e => [e.role, e.trace?.work]), [
    ['original', 'answer'], ['candidate', 'answer'], ['reviewer', 'grading'],
  ])
  assert.equal(new Set(comparison.map(e => e.trace?.operationId)).size, comparison.length)
  for (const span of comparison) {
    assert.equal(span.trace?.candidate, 1)
    assert.ok(run.activities.some(e => e.trace?.operationId === span.trace?.operationId &&
      e.trace?.state === 'completed' && e.role === span.role))
  }
  assert.doesNotMatch(JSON.stringify(comparison), /new task/)
  const restore = spans.find(e => e.trace?.work === 'delivery')
  assert.ok(restore?.trace?.operationId)
  assert.ok(spans.some(e => e.trace?.work === 'answer' && e.trace.parentId === restore.trace?.operationId))
  assert.equal(run.restored, true)
  await assert.rejects(stat(installed), { code: 'ENOENT' })
  const archive = await app.inject({ url: run.downloadUrl! })
  assert.equal(archive.statusCode, 200)
  const files = unzipSync(archive.rawPayload)
  const path = 'skills/' + plan.name + '/SKILL.md'
  assert.deepEqual(Object.keys(files).sort(), ['README.md', 'manifest.json', path])
  assert.equal(strFromU8(files[path]), plan.markdown)
  assert.ok(!strFromU8(files[path]).includes(example.trial))
  const events = await app.inject({ url: runs + '/' + id + '/events' })
  assert.equal(JSON.parse(events.body.slice(6)).stage, 'ready')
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
    assert.deepEqual(reopened.archive(id), archive.rawPayload)
    assert.deepEqual(reopened.get(id), records.get(id))
  } finally {
    reopened.close()
  }
})

test('a revised goal uses the previous Skill, preserving the original and generating a trial if needed', async (t) => {
  const { flow, completed } = await fixture(t, {
    design: async ({ previous }) =>
      change(previous ? { ...plan, summary: 'revised ' + previous[0].name } : plan),
  })
  const original = await completed(flow.start({ goal: 'first' }).id)
  assert.equal(original.trial, plan.trial)
  const result = await completed(flow.start({ goal: 'revise', parentId: original.id }).id)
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

test('invalid inputs, missing parents and changed reuse requests fail before dispatch', async (t) => {
  const { app, flow, completed } = await fixture(t)
  const prev = await completed(flow.start(example).id)
  for (const payload of [
    { goal: ' ' },
    { ...example, model: 'other' },
    { ...example, reuseSkill: true },
    { ...example, goal: 'changed', parentId: prev.id, reuseSkill: true },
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
const privateCheck = {
  ...example,
  expected: example.trial + ' A',
  exact: true,
  validation: { prompt: 'held-out', expected: 'held-out A', exact: true },
}

test('explicit checks never go to the writer or into the package, even when a private case fails', async (t) => {
  const designs: string[] = [],
    prompts: string[] = []
  const reviewed: string[] = []
  const { flow, completed, records, visible } = await fixture(t, {
    designChecks: async () => {
      throw new Error('no check generation expected')
    },
    createTask: async () => assert.fail('user-provided validation takes precedence'),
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
        output: prompt + (skills?.length && prompt !== privateCheck.validation.prompt ? ' A' : ' ?'),
        skillRead: !!skills?.length,
      }
    },
  })
  const r = await completed(flow.start(privateCheck).id)
  assert.equal(r.stage, 'ready')
  assert.equal(r.decision, 'no_selection')
  assert.deepEqual(reviewed, [privateCheck.expected, privateCheck.validation.expected])
  assert.equal(designs.length, 2)
  assert.equal(r.rounds?.length, 1)
  assert.equal(r.attempts?.length, 1)
  assert.ok(!designs.join('').includes('held-out'))
  assert.doesNotMatch(visible.join(''), /held-out|secret-fixture-key/)
  assert.deepEqual(prompts, [example.trial, example.trial, 'held-out', 'held-out', example.trial])
  assert.equal(r.comparisons?.[1].candidateVerdict?.status, 'fail')
  assert.ok(!Object.values(unzipSync(records.archive(r.id)!)).some((f) => strFromU8(f).includes('held-out')))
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
  const r = await completed(flow.start(privateCheck).id)
  assert.equal(r.stage, 'ready')
  assert.equal(r.decision, 'adopt')
  assert.deepEqual(attempts, ['first', example.trial + ' ?'])
  assert.deepEqual(
    r.attempts?.map((a) => a.verdict?.status),
    ['fail', 'pass'],
  )
  const files = unzipSync(records.archive(r.id)!)
  assert.ok(files['skills/fixed-version/SKILL.md'])
  assert.ok(!files['skills/sort-tickets/SKILL.md'])
})

test('selecting the earlier candidate validates, reinstalls and publishes that exact version', async (t) => {
  const visible: string[] = []
  const validated: string[] = []
  let installed = ''
  const { flow, completed, records } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, visible)
      await call('prepare_trial', {})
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
      assert.deepEqual(validated, [])
      await call('finish', { candidate: earlier.candidate, reason: '保留复核规则。' })
      assert.ok(session.isDone())
    },
    answer: async ({ prompt, skills }) => {
      const markdown = skills?.[0]?.markdown
      if (prompt === privateCheck.validation.prompt && markdown) validated.push(markdown)
      return { output: prompt + (markdown?.includes('需复核') ? ' A' : ' ?'), skillRead: !!markdown }
    },
    verify: async ({ project, name }) => {
      installed = await readFile(join(project, '.agents', 'skills', name, 'SKILL.md'), 'utf8')
    },
  })
  const run = await completed(flow.start(privateCheck).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.decision, 'adopt')
  assert.equal(run.selectedAttempt, 1)
  assert.deepEqual(
    run.steps?.map((step) => step.tool),
    ['prepare_trial', 'propose_candidate', 'propose_candidate', 'finish'],
  )
  const [earlier, later] = run.attempts!
  assert.notEqual(earlier.skills[0].markdown, later.skills[0].markdown)
  assert.deepEqual(run.skills, earlier.skills)
  assert.deepEqual(run.candidate, earlier.answer)
  assert.deepEqual(validated, [earlier.skills[0].markdown])
  assert.equal(installed, earlier.skills[0].markdown)
  const files = unzipSync(records.archive(run.id)!)
  assert.equal(strFromU8(files['skills/' + plan.name + '/SKILL.md']), earlier.skills[0].markdown)
  assert.doesNotMatch(visible.join(''), /held-out/)
})

test('an identical public answer keeps its rubric verdict across a component removal, with a separate ZIP check', async (t) => {
  let installed = false
  const answers: number[] = []
  const graded: string[] = []
  const { flow, completed } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, [])
      await call('prepare_trial', {})
      const full = await call('propose_candidate', {
        reason: '分流并核对工单。',
        hypothesis: prediction,
        author: [
          { name: 'routing', description: '书店分流。', body: '逐条分流。', summary: '分流' },
          { name: 'audit', description: '书店复核。', body: '逐条核对。', summary: '复核' },
        ],
      })
      const reduced = await call('compare_without', {
        candidate: full.candidate,
        name: 'audit',
        reason: '核对移除复核步骤的影响。',
      })
      await call('finish', { candidate: reduced.candidate, reason: '选定简版。' })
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
  const { binding: reducedEvidence, ...reducedVerdict } = variant.verdict!
  assert.deepEqual(fullVerdict, reducedVerdict)
  assert.deepEqual(fullEvidence?.observations, reducedEvidence?.observations)
  assert.notEqual(fullEvidence?.executionId, reducedEvidence?.executionId)
  assert.deepEqual(control.answer?.skillReads, ['routing', 'audit'])
  assert.deepEqual(variant.answer?.skillReads, ['routing'])
  assert.equal(run.contrasts![0].report.checks[0].outcome, 'bothPass')
  assert.deepEqual(answers, [0, 2, 1, 1])
  assert.deepEqual(graded, ['unknown', 'E4', 'zip-E4'])
  assert.ok(run.activities.some((a) => a.role === 'reviewer' && a.text.includes('与候选 1 完全一致')))
  assert.equal(run.delivery?.smoke, 'pass')
})

test('a resumed public trial cannot inherit a private, stale, uncertain or different answer grade', async (t) => {
  const visible: string[] = []
  const graded: string[] = []
  let interrupted = false
  const { flow, completed, records } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, visible)
      await call('prepare_trial', {})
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

test('removing a component and adding a probe requires rechecking an earlier version before selection', async (t) => {
  const visible: string[] = []
  const answered: [string, number][] = []
  const probe = task('priority case')
  const purpose = '检查需复核优先级'
  let writes = 0,
    reviews = 0
  const { flow, completed } = await fixture(t, {
    designTool,
    createTask: async (input) => {
      assert.equal(input.purpose, purpose)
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
      await call('prepare_trial', {})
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
      const reduced = await call('compare_without', {
        candidate: full.candidate,
        name: 'priority',
        reason: '检查常规分流是否已足够。',
      })
      assert.deepEqual(full.skills, ['routing', 'priority'])
      assert.deepEqual(reduced.skills, ['routing'])
      assert.deepEqual([full.verdict.status, reduced.verdict.status], ['pass', 'pass'])
      const pending = await call('add_probe', { purpose })
      assert.equal(pending.pendingReview, purpose)
      assert.equal(pending.completedExamples, 1)
      assert.match(pending.error, /只重试验题/)
      assert.match(pending.next, /finish/)
      const added = await call('add_probe', { purpose })
      assert.equal(writes, 1)
      assert.equal(reviews, 2)
      assert.equal(added.check.prompt, probe.prompt)
      assert.equal(added.candidate, reduced.candidate)
      assert.equal(added.assessment.status, 'fail')
      const choice = { candidate: full.candidate, reason: '需要保留优先级规则。' }
      const blocked = await call('finish', choice)
      assert.match(blocked.error, /check_candidate/)
      assert.equal(session.isDone(), false)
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
  const run = await completed(flow.start(privateCheck).id)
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
      ['validation', privateCheck.validation.prompt],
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
    [privateCheck.validation.prompt, 0],
    [privateCheck.validation.prompt, 2],
    [example.trial, 2], // Public smoke checks from the actual ZIP
    [probe.prompt, 2],
  ])
  assert.deepEqual(
    run.contrasts?.[0].report.checks.map((row) => row.outcome),
    ['bothPass', 'loss'],
  )
  assert.deepEqual(
    run.delivery?.trials?.map((c) => c.check.prompt),
    [example.trial, probe.prompt],
  )
  assert.doesNotMatch(visible.join(''), /held-out/)
})

test('all public probes remain excluded from later user and generated holdouts in this project', async (t) => {
  const probes = ['first probe', 'second probe']
  const repeated = probes[1]
  const generated = [...probes, repeated, 'fresh case']
  const { flow, completed, records, app } = await fixture(t, {
    createTask: async () => task(generated.shift()!),
    session: async (session) => {
      const call = agentCalls(session, [])
      const { check } = await call('prepare_trial', {})
      if (check.prompt === example.trial) {
        for (const purpose of probes) await call('add_probe', { purpose })
        await call('ask_user', { question: '哪条规则优先？' })
        return
      }
      const choice = { candidate: 0, reason: '检查原版表现。' }
      await call('finish', choice)
      assert.ok(session.isDone())
    },
  })
  const first = await completed(flow.start(privateCheck).id)
  assert.equal(first.stage, 'waiting', first.error)
  assert.deepEqual(
    first.comparisons?.map((c) => c.check.prompt),
    [example.trial, ...probes],
  )
  assert.equal(records.usedForDevelopment(first.id, repeated), true)
  assert.equal(records.usedForDevelopment('other-project', repeated), false)
  const next = { parentId: first.id, goal: example.goal, trial: 'next', expected: 'next A' }
  const copy = { prompt: repeated, expected: 'any answer' }
  for (const cases of [
    { validation: { ...copy, prompt: probes[0] } },
    { validation: privateCheck.validation, additionalValidations: [copy] },
  ]) {
    const result = await app.inject({ method: 'POST', url: runs, payload: { ...next, ...cases } })
    assert.equal(result.statusCode, 400)
    assert.match(result.json().message, /试用/)
  }
  assert.equal(records.list().length, 1)
  const paused = await completed(flow.start(next).id)
  assert.equal(paused.stage, 'paused', paused.error)
  assert.equal(paused.pendingSelection, 0)
  assert.equal(paused.comparisons?.some(c => c.kind === 'validation'), false)
  assert.equal(paused.executionHistory?.some(row => row.scope === 'validation'), false)
  assert.deepEqual(generated, ['fresh case'])
  await new Promise(resolve => setImmediate(resolve))
  const followUp = await completed(flow.resume(paused.id).id)
  assert.equal(followUp.stage, 'unchanged', followUp.error)
  assert.deepEqual(
    followUp.comparisons?.filter((c) => c.kind === 'validation').map((c) => c.check.prompt),
    ['fresh case'],
  )
  assert.equal(records.usedForDevelopment(first.id, 'fresh case'), false)
  assert.deepEqual(generated, [])
})

test('a previous validation is history, a new trial retains user regression coverage, and selection is reversible', async (t) => {
  const { app, flow, completed, db, records } = await fixture(t)
  const first = await completed(flow.start(privateCheck).id)
  const activate = (id: string) => app.inject({ method: 'POST', url: runs + '/' + id + '/activate' })
  assert.equal((await activate(first.id)).statusCode, 200)
  const next = await completed(
    flow.start({
      ...privateCheck,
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
      ['validation', 'history'],
      ['regression', 'history'],
    ],
  )
  assert.equal(next.decision, 'no_selection')
  assert.equal(records.get(first.id)?.active, true)
  assert.equal((await activate(next.id)).json().active, true)
  assert.equal(records.get(first.id)?.active, false)
  assert.equal((await activate(first.id)).statusCode, 200)
  const reopened = new Records(db)
  try {
    assert.equal(reopened.get(first.id)?.active, true)
    assert.equal(reopened.get(next.id)?.active, false)
  } finally {
    reopened.close()
  }
  for (const payload of [
    { ...privateCheck, harnessVersion: '../../binary' },
    { ...privateCheck, validation: { prompt: example.trial, expected: 'x' } },
    {
      ...privateCheck,
      parentId: first.id,
      trial: 'different',
      validation: { prompt: example.trial, expected: 'x' },
    },
  ])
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
  assert.equal(next.decision, 'keep')
  assert.equal(next.comparisons?.length, 2)
  assert.equal(records.archive(next.id), undefined)
  assert.equal(records.get(first.id)?.stage, 'waiting')
})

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
  const first = await completed(flow.start(privateCheck).id)
  assert.equal(first.plannerThinkingLevel, 'default')
  assert.equal(first.actorThinkingLevel, 'default')
  counts.length = 0
  const next = await completed(
    flow.start({ ...example, parentId: first.id, reuseSkill: true, omitSkill: extra.name }).id,
  )
  assert.equal(next.stage, 'ready')
  assert.equal(next.decision, 'no_selection')
  assert.equal(decisions, 1)
  assert.deepEqual(counts, [2, 1, 2, 1, 1]) // Final call is the reinstalled public trial.
  assert.deepEqual(
    next.contrasts?.[0].report.changes.map((c) => c.name),
    [extra.name],
  )
  assert.deepEqual(
    next.comparisons?.map((c) => c.check),
    first.comparisons?.map((c) => c.check),
  )
  assert.deepEqual(next.skills, [plan])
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
  const first = await completed(flow.start(privateCheck).id)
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
  chooseLevels(flow, 'default', 'default')
  const legacy = { ...first }
  delete legacy.plannerThinkingLevel
  delete legacy.actorThinkingLevel
  flow.records.put(legacy, flow.records.archive(first.id))
  assert.throws(() => flow.previewVariant(legacy, variant), /旧记录.*思考强度/)
  assert.throws(() => flow.start({ ...reuse, variant }), /旧记录.*思考强度/)
  const saved = (await app.inject({ method: 'GET', url: runs + '/' + legacy.id })).json()
  assert.equal(saved.id, legacy.id)
  assert.equal(saved.actorThinkingLevel, undefined)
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
      await call('prepare_trial', {})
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

test('the planner and HTTP route use the same grouped changes without revealing private checks', async (t) => {
  const observed: string[] = []
  const { app, flow, completed } = await fixture(t, {
    designTool,
    session: async (session) => {
      const call = agentCalls(session, observed)
      await call('prepare_trial', {})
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
      assert.match((await call('propose_candidate', attempt)).error, /hypothesis/)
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
  const first = await completed(flow.start(privateCheck).id)
  assert.equal(first.stage, 'ready', first.error)
  assert.deepEqual(
    first.skills?.map((c) => c.plugin?.name),
    ['bookshop', 'bookshop', 'bookshop'],
  )
  assert.doesNotMatch(observed.join(''), /held-out/)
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
    { ...payload, validation: privateCheck.validation },
    { ...payload, omitSkill: 'rules' },
  ])
    assert.equal((await post(invalid)).statusCode, 400)
  const accepted = await post(payload)
  assert.equal(accepted.statusCode, 202, accepted.body)
  const replay = await completed(accepted.json().id)
  assert.equal(replay.stage, 'ready', replay.error)
  assert.equal(replay.decision, 'no_selection')
  assert.equal(replay.expected, first.expected)
  assert.equal(replay.exact, first.exact)
  assert.equal(replay.contrasts?.[0].report.checks.length, first.comparisons?.length)
  assert.deepEqual(replay.contrasts?.[0].report.changes, first.contrasts?.[0].report.changes)
})

test('all requested acceptance checks run with separate expectations, and one miss blocks recommendation', async (t) => {
  const view: string[] = []
  const { app, completed, visible } = await fixture(t, {
    design: async (input) => {
      view.push(JSON.stringify(input))
      return change(plan)
    },
  })
  const extra = { prompt: 'reserved-02', expected: 'must not leak', exact: true }
  const payload = { ...privateCheck, additionalValidations: [extra] }
  const r = await completed((await app.inject({ method: 'POST', url: runs, payload })).json().id)
  assert.equal(r.stage, 'ready')
  assert.equal(r.decision, 'no_selection')
  assert.deepEqual(
    r.comparisons?.map((c) => c.candidateVerdict?.status),
    ['pass', 'pass', 'fail'],
  )
  assert.doesNotMatch(view.join(''), /held-out|reserved-02|must not leak/)
  assert.doesNotMatch(visible.join(''), /held-out|reserved-02|must not leak/)
  for (const data of [
    { ...payload, validation: undefined },
    { ...payload, additionalValidations: [privateCheck.validation] },
    { ...payload, additionalValidations: [{ prompt: 'x' }] },
  ])
    assert.equal((await app.inject({ method: 'POST', url: runs, payload: data })).statusCode, 400)
})

test('only confirmed public examples carry forward while project rules stay unchanged', async (t) => {
  const views: string[][] = []
  const { flow, completed, visible, records, engines } = await fixture(t, {
    design: async ({ publicExamples }) => {
      views.push(publicExamples?.map((c) => c.prompt) ?? [])
      return change(plan)
    },
  })
  const run = async (trial: string, parentId?: string, goal = 'same') =>
    completed(flow.start({ ...privateCheck, goal, trial, parentId, expected: trial + ' A' }).id)
  const first = await run('first')
  const second = await run('second', first.id)
  const published = { ...first, ...citedDocuments('old', 'new'), pendingSelection: 2 }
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
  target.pendingSelection = 2
  assert.equal(tasks.history.length, 0)
  target.pendingSelection = 0
  assert.equal(tasks.history.length, 0)
  // Downloads that neither version cites do not change the effective rules.
  published.selectedAttempt = 0
  assert.deepEqual(tasks.history.map((c) => c.prompt), ['first'])
  const third = await run('third', second.id)
  assert.deepEqual(
    third.comparisons?.map((c) => c.check.prompt),
    ['third', 'held-out', 'second', 'first'],
  )
  const changed = await run('fourth', third.id, 'new requirements')
  assert.equal(changed.comparisons?.length, 2)
  assert.deepEqual(views, [[], ['first'], ['second', 'first'], []])
  assert.doesNotMatch(visible.join(''), /held-out/)
})

test('a public authoring correction stays with Pi while a failed private handoff resumes outside its session', async (t) => {
  const trace: string[] = []
  let trials = 0,
    validations = 0,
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
    reviewTask: async ({ check }) => {
      if (check.prompt === 'reserved-data' && validations === 1)
        throw new SubmissionIssue('reserved-data 参数未通过格式检查。')
      return { status: 'accept', reason: 'OK' }
    },
    answer: async ({ prompt }) => {
      executions++
      return { output: prompt + ' A', skillRead: null }
    },
    session: async (session) => {
      const call = agentCalls(session, trace)
      assert.match((await call('prepare_trial', {})).error, /缺少完整题目/)
      assert.equal((await call('prepare_trial', {})).verdict.status, 'pass')
      const decision = { candidate: 0, reason: '已核对' }
      await call('finish', decision)
      assert.equal(session.isDone(), true)
      assert.equal(validations, 0)
    },
  })
  const paused = await completed(flow.start({ goal: 'test' }).id)
  assert.equal(paused.stage, 'paused', paused.error)
  assert.equal(paused.phase, 'evaluation')
  assert.equal(paused.pendingSelection, 0)
  assert.equal(paused.error, '独立验题尚未完成，已保留选版。可恢复后继续核对。')
  assert.doesNotMatch(JSON.stringify([paused.error, paused.activities, paused.steps]), /reserved-data/)
  const before = trace.length
  await new Promise(resolve => setImmediate(resolve))
  const run = await completed(flow.resume(paused.id).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(validations, 2)
  assert.equal(executions, 2)
  assert.equal(trace.length, before)
  assert.deepEqual(
    run.steps?.map((s) => s.outcome),
    ['error', 'done', 'done'],
  )
  assert.doesNotMatch(trace.join(''), /reserved-data/)
})

test('a disputed user example is tried as given, marked for review and never silently endorsed', async (t) => {
  const { flow, completed, visible } = await fixture(t, {
    reviewTask: async ({ kind }) =>
      kind === 'development'
        ? { status: 'clarify', reason: '请确认题面' }
        : { status: 'accept', reason: '已核对' },
  })
  const run = await completed(flow.start(privateCheck).id)
  assert.equal(run.stage, 'ready')
  assert.equal(run.decision, 'no_selection')
  assert.match(run.conclusion!, /疑问/)
  assert.equal(run.comparisons?.[0].review?.status, 'clarify')
  assert.equal(run.comparisons?.[0].candidateVerdict?.status, 'pass')
  assert.match(visible.join(''), /请确认题面/)
  assert.doesNotMatch(visible.join(''), /held-out/)
})

test('a conflict in an explicit private requirement waits for clarification and never reaches the author', async (t) => {
  const { flow, completed, visible } = await fixture(t, {
    reviewTask: async ({ kind }) =>
      kind === 'validation'
        ? { status: 'clarify', question: 'held-out', reason: '请确认优先级' }
        : { status: 'accept', reason: '已核对' },
  })
  const run = await completed(flow.start(privateCheck).id)
  assert.equal(run.stage, 'waiting')
  assert.equal(run.steps?.at(-1)?.tool, 'finish')
  assert.equal(run.steps?.at(-1)?.outcome, 'done')
  assert.equal(run.pendingSelection, 1)
  assert.equal(run.phase, 'evaluation')
  assert.equal(run.decision, 'clarify')
  assert.equal(run.executionHistory?.some(row => row.scope === 'validation'), false)
  assert.match(run.question!, /优先级/)
  assert.doesNotMatch(JSON.stringify([visible, run.question, run.steps]), /held-out/)
  assert.equal(run.downloadUrl, undefined)
})

test('explicit exact examples are executable requirements in specified mode only', async (t) => {
  const calls: string[] = []
  const { flow, completed, visible } = await fixture(t, {
    reviewTask: async ({ kind }) => {
      calls.push(String(kind))
      return { status: 'accept', reason: 'reviewed' }
    },
  })
  const specified = await completed(flow.start({ ...privateCheck, policy: 'specified' }).id)
  assert.equal(specified.stage, 'ready', specified.error)
  assert.equal(specified.decision, 'adopt')
  assert.deepEqual(calls, [])
  assert.ok(specified.comparisons?.every((row) => !row.review))
  assert.deepEqual(
    specified.comparisons?.map((c) => c.candidateVerdict?.status),
    ['pass', 'pass'],
  )
  assert.doesNotMatch(visible.join(''), /held-out/)
  await completed(flow.start({ ...privateCheck, policy: 'specified', exact: false }).id)
  assert.deepEqual(calls, ['development'])
  calls.length = 0
  await completed(flow.start({ ...privateCheck, policy: 'independent' }).id)
  assert.deepEqual(calls, ['development', 'validation'])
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
    validation: check(prompt),
    additionalValidations: more.map(check),
  }
  const response = await app.inject({ method: 'POST', url: runs, payload })
  assert.equal(response.statusCode, 202)
  const run = await completed(response.json().id)
  assert.equal(run.stage, 'ready', run.error)
  assert.deepEqual(run.comparisons?.map((r) => r.check.prompt), [trial, prompt, ...more])
  assert.ok(run.comparisons?.every((r) => r.candidateVerdict?.status === 'pass'))
  const repeated = { ...payload, validation: check(trial) }
  assert.equal((await app.inject({ method: 'POST', url: runs, payload: repeated })).statusCode, 400)
})

test('a specified overlapping case is executed privately without recommending the result', async (t) => {
  const { flow, completed, visible } = await fixture(t, {
    reviewTask: async ({ kind }) =>
      kind === 'validation'
        ? { status: 'overlap', reason: '规则已覆盖' }
        : { status: 'accept', reason: '已核对' },
  })
  const run = await completed(flow.start(privateCheck).id)
  assert.equal(run.stage, 'ready')
  assert.equal(run.comparisons?.[1].candidateVerdict?.status, 'pass')
  assert.equal(run.comparisons?.[1].review?.status, 'overlap')
  assert.equal(run.decision, 'no_selection')
  assert.match(run.limitations!.join(''), /未用新任务验证/)
  assert.doesNotMatch(visible.join(''), /held-out/)
})

test('file trial and private acceptance can share instructions, never expected artifacts', async (t) => {
  const seen: string[] = []
  const { app, completed, flow, visible } = await fixture(t, {
    answer: async () => {
      throw new Error('wrong harness')
    },
    actors: {
      pi: {
        answer: async (input) => {
          seen.push(JSON.stringify(input))
          assert.deepEqual(input.files!.outputs, ['out.csv'])
          const id = input.files!.inputs['id.txt']
          return {
            output: '',
            skillRead: !!input.skills?.length,
            artifacts: input.skills?.length
              ? { 'out.csv': 'result\n' + (id === 'x' ? 'PUBLIC_RESULT' : 'PRIVATE_RESULT') }
              : undefined,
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
    validation: { prompt: '按规则处理', fileTask: file('HIDDEN_ROW', 'PRIVATE_RESULT') },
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
    [
      ['fail', 'pass'],
      ['fail', 'pass'],
    ],
  )
  assert.doesNotMatch(visible.join(''), /HIDDEN_ROW|PRIVATE_RESULT/)
  assert.doesNotMatch(seen.join(''), /PRIVATE_RESULT|PUBLIC_RESULT/)
  assert.equal(seen.length, 5)
  assert.doesNotMatch(seen.at(-1)!, /HIDDEN_ROW/)
  assert.equal(done.delivery?.smoke, 'pass')
  assert.equal(
    (await submit({ ...payload, validation: { ...payload.validation, fileTask: file('x', 'different') } }))
      .statusCode,
    400,
  )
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
  })
  flow.runtime.modelRoute = 'original'
  chooseLevels(flow, 'high', 'low')
  const id = flow.start(example).id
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
  assert.equal(calls.length, 6)
  assert.equal(ready.delivery?.trial?.check.prompt, example.trial)
  assert.ok(ready.elapsedMs! >= paused.elapsedMs)
})

test('resume a public trial in another service process from the saved candidate without exposing private input', async (t) => {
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
  const run = flow.start({ ...example, validation: { prompt: 'secret test', expected: 'secret test A' } })
  await waiting.promise
  await flow.close()
  const paused = flow.records.get(run.id)!
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.selectedAttempt, 1)
  assert.equal(paused.steps?.at(-1)?.outcome, 'interrupted')
  // A crash leaves the last pre-abort snapshot. Recovery must not call the model.
  flow.records.put({ ...paused, stage: 'comparing', resumedAt: paused.updatedAt })
  const records = new Records(db)
  const next = new Workflow(flow.runtime, records, flow.engines)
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
    assert.equal(originals, 2)
    assert.match(visible.join(''), /resume/)
    assert.doesNotMatch(visible.join(''), /secret test/)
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
  const failed = await completed(flow.start(example).id)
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

test('private failure reopens design, keeps the failed check and requires fresh evidence', async (t) => {
  let authors = 0
  const generated: string[] = []
  const observations: string[] = []
  const { flow, completed, visible, records } = await fixture(t, {
    design: async () => {
      authors++
      return change(authors === 1 ? plan : { ...plan, markdown: plan.markdown + 'Preserve exceptions.\n' })
    },
    createTask: async ({ previous }) => {
      assert.ok(previous?.includes('held-out'))
      generated.push('private boundary')
      return task('private boundary')
    },
    answer: async ({ prompt, skills = [] }) => {
      const version = skills[0]?.markdown.includes('exceptions')
        ? 'patched'
        : skills.length
          ? 'first'
          : 'original'
      observations.push(prompt + ' ' + version)
      const pass = version === 'patched' || (version === 'first' && prompt === example.trial)
      return { output: pass ? prompt + ' A' : prompt + ' ?', skillRead: !!skills.length }
    },
    verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
  })
  const r = await completed(flow.start(privateCheck).id)
  assert.equal(r.stage, 'ready', r.error)
  assert.equal(r.rounds?.length, 1)
  assert.equal(r.rounds?.[0].comparisons[1].candidateVerdict?.status, 'fail')
  assert.equal(r.attempts?.length, 2)
  assert.equal(r.selectedAttempt, 2)
  assert.equal(r.decision, 'adopt')
  assert.equal(r.delivery?.smoke, 'pass')
  assert.equal(r.delivery?.remove, 'pass')
  assert.deepEqual(
    r.comparisons?.map((c) => c.source),
    ['user', 'history', 'agent'],
  )
  assert.equal(observations.filter((x) => x === 'held-out original').length, 1)
  assert.equal(observations.filter((x) => x === 'held-out patched').length, 1)
  assert.deepEqual(generated, ['private boundary'])
  assert.doesNotMatch(visible.join(''), /held-out|private boundary/)
  assert.match(visible.join(''), /保留的验收要求未全部通过/)
  assert.ok(records.previouslyChecked(r.id, 'held-out'))
  assert.ok(
    !Object.values(unzipSync(records.archive(r.id)!)).some((f) =>
      /held-out|private boundary/.test(strFromU8(f)),
    ),
  )
})

test('ungraded preview makes no request for a grader, reviewer or independent task', async (t) => {
  const forbidden = async (): Promise<never> => {
    throw new Error('unexpected model call')
  }
  const { flow, completed } = await fixture(t, {
    grade: forbidden,
    reviewTask: forbidden,
    designChecks: forbidden,
    createTask: forbidden,
  })
  const run = await completed(flow.start({ ...example, policy: 'trial' }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.decision, 'no_selection')
  assert.equal(run.comparisons?.length, 1)
  assert.equal(run.comparisons![0].candidateVerdict?.status, 'uncertain')
  assert.ok(run.candidate?.output)
  assert.equal(run.delivery?.smoke, 'uncertain')
})

test('specified and repair check distinct business requirements, baseline choice remains project local', async (t) => {
  const { flow, completed, records } = await fixture(t, {
    answer: async ({ skills = [], prompt }) => ({
      output: prompt + (skills.length || prompt === 'held-out' ? ' A' : ' ?'),
      skillRead: !!skills.length,
    }),
    createTask: async () => assert.fail('no invented holdouts for explicit requirements'),
  })
  const base = await completed(flow.start({ ...privateCheck, policy: 'repair' }).id)
  assert.equal(base.decision, 'adopt', base.error)
  assert.throws(() => flow.start({ ...privateCheck, baselineId: base.id }), /本项目/)
  const other = await completed(flow.start({ ...privateCheck, policy: 'specified' }).id)
  assert.throws(() => flow.start({ ...privateCheck, parentId: other.id, baselineId: base.id }), /本项目/)
  flow.engines.session = async (session) => {
    const call = agentCalls(session, [])
    const trial = await call('prepare_trial', {})
    assert.equal(trial.verdict.status, 'pass')
    assert.equal(trial.original.skillRead, true)
    await call('finish', { candidate: 0, reason: '保留起始版本' })
  }
  const keep = await completed(
    flow.start({ ...privateCheck, policy: 'specified', parentId: base.id, baselineId: base.id }).id,
  )
  assert.equal(keep.stage, 'unchanged', keep.error)
  assert.equal(keep.decision, 'keep')
  assert.equal(records.select(keep)?.id, base.id)
  assert.equal(records.archive(keep.id), undefined)
})

test('a failed public task after reinstallation blocks publication but still checks removal', async (t) => {
  let replay = false
  let removed = 0
  const { flow, completed, records } = await fixture(t, {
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
  const r = await completed(flow.start(privateCheck).id)
  assert.equal(r.stage, 'failed')
  assert.equal(r.delivery?.smoke, 'fail')
  assert.equal(r.delivery?.remove, 'pass')
  assert.equal(removed, 1)
  assert.equal(r.decision, 'no_selection')
  assert.equal(r.nextAction?.action, 'repair_execution')
  assert.equal(records.archive(r.id), undefined)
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
        await call('prepare_trial', {})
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
    const run = await completed(flow.start({ ...privateCheck, policy: 'specified' }).id)
    assert.equal(run.stage, 'ready', run.error)
    assert.equal(run.evidence?.[0].excerpt, '651')
    assert.equal(run.researchJobs?.[0].status, 'done')
    assert.equal(run.attempts?.length, 1)
    assert.equal(run.attempts![0].citations![0].evidenceId, run.evidence![0].id)
    const archive = unzipSync(records.archive(run.id)!)
    assert.ok(!Object.values(archive).some((f) => strFromU8(f).includes('93 * 7')))
  },
)

const deliveryGoal = '保留业务编号，按规则分流。'
const privatePlan = (...groups: { reservedInputs?: number[]; method?: string; repeats?: number }[]) => ({
  rationale: '分开观察各项要求，避免混淆失败原因',
  items: groups.map((options, index) => ({
    conditionIds: ['C' + (index + 1)], count: 1, method: 'paired', category: 'targeted',
    capability: '分流', purpose: '独立核对规则 ' + (index + 1), evidence: '核对输出记录中的对应值', ...options,
  })),
})
const criterion = (description: string) => ({
  requirement: deliveryGoal,
  description,
  method: '比较实际输出',
  kind: 'behavior',
})
const reviewResult = (id: string, proofId: string | undefined, status = 'passed') => ({
  id,
  proofIds: proofId ? [proofId] : [],
  status,
  reason: '核对实际交付结果',
})
const checkCoverage: Engines['reviewTask'] = async ({ requirements }) => ({
  status: 'accept',
  reason: 'checked',
  covers: requirements,
})

test('a locked request saving can support a delivered quality tie without exposing the private review', async t => {
  const quote = '答题模型每题平均请求次数至少减少 1 次。'
  const { flow, completed, records, visible } = await fixture(t, {
    reviewTask: checkCoverage,
    answer: async ({ prompt, skills }) => ({
      output: prompt + ' A', skillRead: !!skills?.length,
      usage: { requests: skills?.length ? 1 : 2, reportedRequests: 1, input: 12, output: 3 },
    }),
    acceptanceSession: async session => {
      const call = agentCalls(session, [])
      await call('add_conditions', { conditions: [criterion('分流规则')] })
      const basis = {
        purpose: 'final',
        efficiency: [{
          metric: 'requests', role: 'objective', quote, target: '1 次',
          rationale: 'private-rationale 比较触发答题模型请求的次数，按输入求均值。',
        }],
      }
      const locked = await call('plan_cases', { plan: privatePlan({}), basis })
      assert.equal(locked.basis.efficiency[0].target, '1 次')
      const { proof } = await call('run_case', {
        planId: 'V1', conditionIds: ['C1'], purpose: '核对分流规则',
        prompt: 'private-pair', expected: 'private-pair A', match: 'exact',
      })
      await call('submit_assessment', { results: [reviewResult('C1', proof.id)] })
    },
  })
  const run = await completed(flow.start({ goal: deliveryGoal + quote, trial: 'public' }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.assessment?.comparison, 'tie')
  assert.equal(run.assessment?.gains, 0)
  const requests = run.assessment?.efficiency?.find(item => item.metric === 'requests')
  assert.equal(requests?.pairs, 1)
  assert.equal(requests?.delta, -1)
  assert.equal(requests?.status, 'met')
  assert.equal(run.decision, 'adopt')
  assert.doesNotMatch(visible.join(''), /private-(pair|rationale)/)
  for (const file of Object.values(unzipSync(records.archive(run.id)!)))
    assert.doesNotMatch(strFromU8(file), /private-(pair|rationale)/)
})

test('author can start a private preparation; reviewer supplements only the uncovered condition', async (t) => {
  const order: string[] = []
  const blocked = Promise.withResolvers<void>()
  const { flow, completed, visible, records, app } = await fixture(t, {
    reviewTask: async (input) => {
      const review = await checkCoverage(input)
      return input.check.prompt === 'private-A'
        ? { ...review, covers: input.requirements?.slice(0, 1) }
        : review
    },
    acceptanceSession: async (session) => {
      assert.equal(session.hostedSearch, false)
      const call = agentCalls(session, [])
      const prep = !session.tools.some((t) => t.name === 'run_case')
      if (prep) {
        order.push('preparing')
        await blocked.promise
        const added = await call('add_conditions', {
          conditions: [criterion('业务编号'), criterion('分流规则')],
        })
        assert.equal(added.conditions.length, 2)
        await call('save_note', { note: 'private-note' })
        await call('submit_assessment', { summary: 'private-method', plan: privatePlan({}, {}) })
        order.push('prepared')
        return
      }
      assert.match(JSON.stringify(session.context), /private-note/)
      order.push('assess')
      const run = async (prompt: string, ids: string[]) =>
        call('run_case', {
          conditionIds: ids,
          planId: prompt === 'private-A' ? 'V1' : 'V2',
          purpose: prompt,
          prompt,
          expected: prompt + ' A',
          match: 'exact',
        })
      const one = await run('private-A', ['C1', 'C2'])
      assert.deepEqual(one.remainingConditions, ['C2'])
      const first = reviewResult('C1', one.proof.id)
      const attempted = await call('submit_assessment', {
        results: [first, reviewResult('C2', one.proof.id)],
      })
      assert.match(attempted.error, /C2/)
      assert.deepEqual(attempted.saved, ['C1'])
      assert.deepEqual(attempted.pending, ['C2'])
      assert.deepEqual((await call('acceptance_state', {})).pendingOpinions, ['C2'])
      const two = await run('private-B', ['C2'])
      await call('submit_assessment', {
        results: [reviewResult('C2', two.proof.id)],
      })
      assert.equal(session.isDone(), true)
    },
  })
  const author = flow.engines.session
  flow.engines.session = async (session) => {
    const call = agentCalls(session, visible)
    assert.equal((await call('prepare_acceptance', {})).status, 'preparing')
    assert.deepEqual(await call('acceptance_status', {}), { status: 'preparing' })
    order.push('author')
    blocked.resolve()
    await author(session)
  }
  const run = await completed(flow.start({ goal: deliveryGoal, trial: 'public' }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.deepEqual(order, ['preparing', 'author', 'prepared', 'assess'])
  assert.equal(run.decision, 'adopt')
  assert.equal(run.acceptance!.status, 'completed')
  assert.deepEqual(run.coverage, [
    { ...requirementLink(run, 'goal', deliveryGoal), requirement: deliveryGoal, source: 'goal', checks: [2, 3], independent: [2, 3], status: 'passed' },
  ])
  assert.doesNotMatch(visible.join(''), /private-(A|B|note|method)/)
  assert.ok(run.acceptance!.notes.includes('private-note'))
  const snap = (await app.inject({ method: 'GET', url: runs + '/' + run.id })).json()
  assert.equal(snap.acceptance.conditions.length, 2)
  assert.doesNotMatch(JSON.stringify(snap.acceptance), /private-(note|method)/)
  for (const file of Object.values(unzipSync(records.archive(run.id)!)))
    assert.doesNotMatch(strFromU8(file), /private-(A|B|note|method)/)
})

test('only an observed failure returns the public requirement to the author; next revision needs fresh evidence', async (t) => {
  let authors = 0
  let assessments = 0
  const { flow, completed, visible } = await fixture(t, {
    design: async () =>
      change(++authors === 1 ? plan : { ...plan, markdown: plan.markdown + 'Do not forget exceptions.\n' }),
    answer: async ({ prompt, skills = [] }) => {
      const pass = skills.length && (prompt === 'public' || skills[0].markdown.includes('exceptions'))
      return { output: prompt + (pass ? ' A' : ' ?'), skillRead: !!skills.length }
    },
    reviewTask: checkCoverage,
    acceptanceSession: async (session) => {
      const call = agentCalls(session, [])
      if (!session.tools.some((tool) => tool.name === 'run_case')) {
        if (!assessments) await call('add_conditions', { conditions: [criterion('private-scope')] })
        await call('submit_assessment', {
          summary: 'private-strategy', plan: privatePlan({}),
          basis: { purpose: assessments ? 'final' : 'diagnostic' },
        })
        return
      }
      const n = ++assessments
      if (n !== 1) {
        const state = await call('acceptance_state', {})
        assert.equal(state.conditions.length, 1)
        assert.ok(state.notes.includes('private-strategy'))
        assert.equal(state.proofs.find((p: { comparison: number }) => p.comparison === 2).independent, false)
      }
      const prompt = 'private-example-' + n
      const { proof } = await call('run_case', {
        planId: 'V1', conditionIds: ['C1'],
        purpose: prompt,
        prompt,
        expected: prompt + ' A',
        match: 'exact',
      })
      await call('submit_assessment', {
        results: [reviewResult('C1', proof.id, n === 1 ? 'failed' : 'passed')],
        ...(n === 1 && { returnForRevision: true, revisionItems: [{ id: 'C1', cause: 'format' }] }),
      })
    },
  })
  const run = await completed(flow.start({ goal: deliveryGoal, trial: 'public' }).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.decision, 'adopt')
  assert.equal(authors, 2)
  assert.equal(assessments, 2)
  const first = run.rounds![0]
  assert.equal(first.acceptance!.basis?.purpose, 'diagnostic')
  assert.equal(run.acceptance!.basis?.purpose, 'final')
  assert.deepEqual(run.comparisons![1].usedInReview, [1])
  assert.equal(first.acceptance!.conditions[0].status, 'failed')
  assert.equal(run.acceptance!.conditions[0].status, 'passed')
  assert.deepEqual(run.coverage![0].independent, [3])
  assert.match(first.feedback, /保留业务编号/)
  assert.match(first.feedback, /输出格式不符/)
  assert.doesNotMatch(visible.join(''), /private-(scope|strategy|summary|example)/)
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
      const call = agentCalls(session, [])
      if (!session.tools.some((tool) => tool.name === 'run_case')) {
        await call('add_conditions', { conditions: [criterion('分流要求'), criterion('编号要求')] })
        await call('submit_assessment', { summary: '分开核实', plan: privatePlan({}, {}) })
        return
      }
      if (!reviewers++) {
        await call('run_case', {
          planId: 'V1', conditionIds: ['C1'],
          purpose: '私有任务',
          prompt: 'private-restart',
          expected: 'private-restart A',
          match: 'exact',
        })
        throw new Error('模拟验收进程退出')
      }
      const state = await call('acceptance_state', {})
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      await call('submit_assessment', {
        stopReason: '尚无合适的独立编号样本',
        results: [reviewResult('C1', proof.id), reviewResult('C2', undefined, 'missing')],
      })
    },
  })
  const first = await completed(flow.start({ goal: deliveryGoal, trial: 'public' }).id)
  assert.equal(first.stage, 'failed')
  assert.equal(first.phase, 'evaluation')
  await new Promise((resolve) => setImmediate(resolve))
  const run = await completed(flow.resume(first.id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.decision, 'no_selection')
  assert.equal(run.rounds?.length ?? 0, 0)
  assert.equal(authors, 1)
  assert.equal(reviewers, 2)
  assert.equal(prompts.filter((p) => p === 'private-restart').length, 2)
  assert.deepEqual(
    run.acceptance!.conditions.map((c) => c.status),
    ['passed', 'missing'],
  )
  assert.equal(run.coverage![0].status, 'unverified')
  assert.equal(run.delivery?.smoke, 'pass')
})

test('a private review can fail independently, resume and complete out of order without another selection', async t => {
  const reviews: string[] = []
  const answers: string[] = []
  const first = 'private-1'
  const second = 'private-2'
  const interrupted = Promise.withResolvers<void>()
  let opens = 0
  let locked = 0
  const { flow, app, completed, visible } = await fixture(t, {
    design: async () => {
      locked++
      return { action: 'keep', reason: '保留原版', changes: [], skills: [] }
    },
    reviewTask: async input => {
      if (input.kind !== 'validation') return checkCoverage(input)
      const { prompt } = input.check
      reviews.push(prompt)
      if (prompt === first && reviews.filter(p => p === first).length < 3)
        throw new SubmissionIssue('私有格式错误 private-defect')
      return checkCoverage(input)
    },
    answer: async ({ prompt }) => {
      answers.push(prompt)
      return { output: prompt + ' A', skillRead: null }
    },
    acceptanceSession: async session => {
      const call = agentCalls(session, [])
      if (!session.tools.some(t => t.name === 'run_case')) {
        await call('add_conditions', { conditions: [criterion('业务编号'), criterion('分流规则')] })
        await call('submit_assessment', {
          summary: 'private-prep',
          plan: privatePlan({ reservedInputs: [1] }, { reservedInputs: [2] }),
        })
        assert.ok(session.isDone())
        return
      }
      opens++
      const state = await call('acceptance_state', {})
      assert.deepEqual(state.pendingReviews, [1])
      assert.deepEqual(state.progress.items.map((p: { measured: number }) => p.measured), [0, 1])
      const accepted = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      assert.equal(accepted.status, 'pass')
      assert.ok((await call('review_reserved', { index: 2 })).error)
      if (opens === 1) {
        const issue = await call('review_reserved', { index: 1 })
        assert.match(issue.error, /验题/)
        assert.doesNotMatch(JSON.stringify(issue), /private-defect/)
        assert.deepEqual((await call('acceptance_state', {})).pendingReviews, [1])
        interrupted.resolve()
        await new Promise((_, reject) =>
          session.signal.addEventListener('abort', () => reject(session.signal.reason), { once: true }))
      }
      const retried = await call('review_reserved', { index: 1 })
      assert.equal(retried.comparison, 3)
      assert.equal(retried.graded, true)
      assert.equal(retried.proof.status, 'pass')
      assert.equal(retried.progress.remaining, 0)
      assert.ok((await call('review_reserved', { index: 1 })).error)
      assert.equal((await call('acceptance_state', {})).pendingReviews, undefined)
      await call('submit_assessment', {
        results: [reviewResult('C1', retried.proof.id), reviewResult('C2', accepted.id)],
      })
      assert.ok(session.isDone())
    },
  })
  const userCase = (prompt: string) => ({ prompt, expected: prompt + ' A', exact: true })
  const id = flow.start({
    goal: deliveryGoal, trial: 'public', validation: userCase(first), additionalValidations: [userCase(second)],
  }).id
  const early = await Promise.race([interrupted.promise, completed(id)])
  assert.equal(early?.stage, undefined, early?.error)
  const paused = await flow.pause(id)
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.phase, 'evaluation')
  assert.deepEqual(paused.pendingReviews, [1])
  assert.equal(paused.comparisons?.[1].reservedIndex, 2)
  assert.equal(paused.comparisons?.[1].planId, 'V2')
  const before = paused.comparisons![1].executionIds?.original
  assert.ok(before)
  const view = (await app.inject({ url: runs + '/' + id })).json()
  assert.equal(view.acceptance.progress.pendingReviews, 1)
  assert.equal(view.reservedDrafts, undefined)
  assert.equal(view.pendingReviews, undefined)
  assert.doesNotMatch(JSON.stringify(view), /private-defect|private-prep/)
  const run = await completed(flow.resume(id).id)
  assert.equal(run.stage, 'unchanged', run.error)
  assert.equal(run.decision, 'keep')
  assert.equal(locked, 1)
  assert.equal(opens, 2)
  assert.deepEqual(reviews, [first, second, first, first])
  assert.deepEqual(answers, ['public', second, first])
  assert.equal(run.comparisons![1].executionIds?.original, before)
  assert.deepEqual(run.comparisons!.slice(1).map(r => [r.reservedIndex, r.planId]), [[2, 'V2'], [1, 'V1']])
  assert.equal(run.steps?.filter(s => s.tool === 'finish').length, 1)
  assert.equal(run.pendingReviews, undefined)
  assert.equal(run.reservedDrafts, undefined)
  assert.doesNotMatch(visible.join(''), /private-|review_reserved/)
})

test('a pause during handoff preserves each reviewed reservation and the selected candidate', async t => {
  const waiting = Promise.withResolvers<void>()
  const reviews: string[] = []
  const { flow, completed, app, visible } = await fixture(t, {
    reviewTask: async input => {
      if (input.kind === 'validation') {
        reviews.push(input.check.prompt)
        if (reviews.length === 2) {
          waiting.resolve()
          await new Promise((_, reject) =>
            input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }))
        }
      }
      return checkCoverage(input)
    },
    acceptanceSession: async session => {
      const call = agentCalls(session, [])
      if (!session.tools.some(t => t.name === 'run_case')) {
        await call('add_conditions', { conditions: [criterion('编号'), criterion('分流')] })
        await call('submit_assessment', {
          summary: 'private-prepared',
          plan: privatePlan({ reservedInputs: [1] }, { reservedInputs: [2] }),
        })
        return
      }
      const state = await call('acceptance_state', {})
      const proof = (n: number) => state.proofs.find((p: { comparison: number }) => p.comparison === n)
      assert.equal(state.progress.remaining, 0)
      await call('submit_assessment', {
        results: [reviewResult('C1', proof(2).id), reviewResult('C2', proof(3).id)],
      })
    },
  })
  const { id } = flow.start({
    goal: deliveryGoal, trial: 'public', validation: privateCheck.validation,
    additionalValidations: [{ prompt: 'private-next', expected: 'private-next A', exact: true }],
  })
  const early = await Promise.race([waiting.promise, completed(id)])
  assert.equal(early?.stage, undefined, early?.error)
  const paused = await flow.pause(id)
  assert.equal(paused.phase, 'evaluation')
  assert.equal(paused.pendingSelection, 1)
  assert.equal(paused.reservedChecks?.length, 1)
  assert.equal(paused.reservedChecks?.[0].reservedIndex, 1)
  assert.equal(paused.comparisons?.length, 1)
  const view = (await app.inject({ url: runs + '/' + id })).json()
  assert.equal(view.reservedChecks, undefined)
  assert.equal(view.reservedDrafts, undefined)
  assert.equal(view.comparisons.length, 1)
  const before = visible.length
  const run = await completed(flow.resume(id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.decision, 'adopt')
  assert.equal(run.selectedAttempt, 1)
  assert.equal(run.pendingSelection, undefined)
  assert.equal(run.reservedChecks, undefined)
  assert.deepEqual(reviews, ['held-out', 'private-next', 'private-next'])
  assert.equal(run.steps?.filter(s => s.tool === 'finish').length, 1)
  assert.equal(run.comparisons?.length, 3)
  assert.equal(run.executionHistory?.filter(row => row.scope === 'validation').length, 4)
  assert.equal(visible.length, before)
  assert.doesNotMatch(visible.join(''), /private-|held-out|review_reserved/)
})

test('a user check is reviewed once for the conditions it actually exercises, before additional probes', async (t) => {
  let reviews = 0
  let derived = 0
  const { flow, completed, visible } = await fixture(t, {
    reviewTask: async (input) => {
      if (input.kind !== 'validation') return checkCoverage(input)
      reviews++
      assert.equal(input.requirements?.length, 2)
      const condition = input.check.prompt === 'held-out A' ? '分流规则' : '顺序要求'
      return { status: 'accept', reason: '范围已核对', covers: input.requirements.filter((r) => r.includes(condition)) }
    },
    createTask: async (input) => {
      assert.equal(input.resumeInput?.prompt, 'held-out B')
      assert.doesNotMatch(JSON.stringify(input), /held-out A A|unpublished-method/)
      derived++
      return task(input.resumeInput!.prompt)
    },
    acceptanceSession: async (session) => {
      const call = agentCalls(session, [])
      if (!session.tools.some((t) => t.name === 'run_case')) {
        await call('add_conditions', { conditions: [criterion('分流规则'), criterion('顺序要求')] })
        await call('submit_assessment', {
          summary: 'unpublished-method',
          plan: privatePlan({ reservedInputs: [1] }, { method: 'selected', repeats: 1 }),
        })
        return
      }
      const state = await call('acceptance_state', {})
      const measured = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      assert.deepEqual(measured.conditionIds, ['C1'])
      const second = await call('run_case', {
        planId: 'V2', prompt: 'held-out B',
        conditionIds: ['C2'],
        purpose: '顺序变化',
      })
      assert.equal(second.proof.status, 'pass')
      assert.deepEqual(second.proof.conditionIds, ['C2'])
      const wrong = await call('run_case', {
        planId: 'V2', prompt: 'held-out C',
        conditionIds: ['C2'],
        purpose: '顺序变化',
      })
      assert.ok(wrong.error)
      await call('submit_assessment', {
        results: [reviewResult('C1', measured.id), reviewResult('C2', second.proof.id)],
      })
    },
  })
  const run = await completed(
    flow.start({
      goal: deliveryGoal,
      trial: 'public',
      validation: { prompt: 'held-out A', expected: 'held-out A A', exact: true },
    }).id,
  )
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.decision, 'adopt')
  assert.equal(reviews, 2)
  assert.equal(derived, 1)
  const [, held, second] = run.comparisons!
  assert.equal(held.planId, 'V1')
  assert.equal(second.planId, 'V2')
  assert.equal(second.original, undefined)
  assert.equal(second.repetitions?.length, 1)
  assert.equal(second.repetitions![0].candidateVerdict?.status, 'pass')
  assert.notEqual(second.executionIds!.candidate, second.repetitions![0].executionIds!.candidate)
  assert.equal(run.executionHistory?.filter(e => e.scope === 'validation').length, 4)
  assert.equal(run.assessment!.independentGains, 1)
  assert.deepEqual(run.coverage![0].independent, [2, 3])
  assert.doesNotMatch(visible.join(''), /held-out A|held-out B|unpublished-method/)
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

test('a focused public input skips writing but never the independent answer or review', async (t) => {
  const purpose = '检查低温临界点'
  const prompt = '判断温度：0'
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
    reviewTask: async ({ check }) => {
      if (check.prompt === prompt && ++reviews === 1) throw new SubmissionIssue('retry')
      return { status: 'accept', reason: '核对通过' }
    },
    session: async (s) => {
      const call = agentCalls(s, [])
      await call('prepare_trial', {})
      const input = { purpose, prompt }
      assert.match((await call('add_probe', { ...input, expected: 'proposedAnswer' })).error, /独立/)
      assert.match((await call('add_probe', input)).error, /验题/)
      const result = await call('add_probe', input)
      assert.equal(result.check.expected, '冷')
      assert.match((await call('add_probe', input)).error, /重复/)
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
  assert.equal(reviews, 2)
  assert.deepEqual(
    run.comparisons?.map((row) => row.check.prompt),
    ['判断温度：12', prompt],
  )
})

test('a fixed file probe only accepts the original input paths and the solver alone defines the output', async (t) => {
  const trial = '汇总数据'
  const next = { 'input.csv': 'value\n4\n7\n' }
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
      await call('prepare_trial', {})
      const args = { purpose: '多行求和', prompt: trial }
      assert.match((await call('add_probe', { purpose: args.purpose, inputs: next })).error, /prompt/)
      assert.match((await call('add_probe', { ...args, prompt: '  ' })).error, /输入/)
      assert.match(
        (await call('add_probe', { ...args, inputs: { ...next, 'extra.txt': 'new' } })).error,
        /路径/,
      )
      await call('add_probe', { ...args, inputs: next })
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

test('public file probes can change only the request, including when the task has no input files', async (t) => {
  for (const inputs of [{}, { 'store.txt': '书店' }] as Record<string, string>[]) {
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
        await call('prepare_trial', {})
        const probe = { purpose: '更换收据的收件人', prompt, inputs }
        assert.match((await call('add_probe', { purpose: probe.purpose, prompt })).error, /inputs/)
        const result = await call('add_probe', probe)
        assert.deepEqual(result.check.fileTask.outputs, outputs)
        assert.match((await call('add_probe', probe)).error, /重复/)
        await call('finish', { candidate: 0, reason: '已核对' })
      },
      answer: async ({ prompt: current }) => ({
        output: '',
        artifacts: { 'receipt.txt': current === first ? '甲' : '乙' },
        skillRead: null,
      }),
    })
    const fileTask = { inputs, outputs: { 'receipt.txt': '甲' } }
    const run = await completed(flow.start({ goal: '收据只写姓名', trial: first, fileTask, policy: 'specified' }).id)
    assert.equal(run.stage, 'unchanged', run.error)
    assert.deepEqual(seen, [prompt])
    assert.deepEqual(run.comparisons?.map((row) => row.originalVerdict?.status), ['pass', 'pass'])
  }
})

test('a discovered component survives a session restart, trial, restore and export without entering the shared catalog', async (t) => {
  const remote = fixtureOrigin()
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
      assert.match((await call('inspect_skill', { id: catalogId })).markdown, /supplied table/)
      const file = await call('read_skill_file', { id: catalogId, path: 'references/table.csv' })
      assert.match(JSON.stringify(file), /case,A/)
      await call('prepare_trial', {})
      const proposal = await call('propose_candidate', {
        catalogIds: [catalogId],
        reason: 'Use table.',
        hypothesis: prediction,
      })
      assert.equal(proposal.candidate, 1, JSON.stringify(proposal))
      await call('finish', { candidate: 1, reason: 'Use tested version.' })
    },
    verify: async ({ project, name }) => {
      assert.equal(
        await readFile(join(project, '.agents/skills', name, 'references/table.csv'), 'utf8'),
        'key,value\ncase,A',
      )
    },
  })
  const interrupted = await completed(flow.start({ ...example, policy: 'trial' }).id)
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
  const origin = JSON.parse(strFromU8(files['manifest.json'])).components[0].origin
  assert.equal(origin.source, 'https://github.com/team/rules/tree/' + 'a'.repeat(40) + '/skills/sample-table')
  assert.equal(origin.license, 'MIT')
  assert.doesNotMatch((await app.inject({ url: '/api/customization/catalog' })).body, /sample-table/)
  assert.doesNotMatch((await app.inject({ url: '/api/customization/library' })).body, /sample-table/)
})

test(
  'one validated mixed plan scores both actors, a private check and the reinstalled ZIP',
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
        scoring,
        validation: { prompt: 'second', scoring },
        policy: 'specified',
      },
    })
    assert.equal(posted.statusCode, 202, posted.body)
    const run = await completed(posted.json().id)
    assert.equal(run.stage, 'ready', run.error)
    assert.deepEqual(prompts.sort(), ['first', 'first', 'first', 'second', 'second'])
    for (const item of run.comparisons!) {
      assert.equal(item.originalVerdict?.status, 'fail')
      assert.equal(item.candidateVerdict?.status, 'pass')
      assert.equal(item.grading?.checks.length, 2)
      assert.equal(item.originalVerdict?.version, item.grading?.version)
      assert.equal(item.candidateVerdict?.version, item.grading?.version)
    }
    assert.notEqual(run.comparisons![0].grading?.version, run.comparisons![1].grading?.version)
    assert.equal(run.delivery?.trial?.candidateVerdict?.version, run.comparisons![0].grading?.version)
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
  assert.equal(run.delivery?.smoke, 'pass')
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

test('the inbox answers public progress once, without cancelling or disclosing a holdout', async (t) => {
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  let calls = 0
  const { flow, completed, app } = await fixture(t, {
    respond: async ({ context }) => {
      assert.doesNotMatch(JSON.stringify(context), /held-out|secret-fixture-key/)
      calls++
      return { action: 'answer', reply: '正在核对公开试用。' }
    },
    answer: async ({ prompt, skills }) => {
      entered.resolve()
      await proceed.promise
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: true }
    },
  })
  const { id } = flow.start(privateCheck)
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
  assert.equal(calls, 1)
  assert.equal(run.conversation?.messages[0].state, 'answered')
  assert.equal((await send('现在做什么？')).json().conversation.messages[0].reply, '正在核对公开试用。')
  assert.equal(run.conversation?.nextRunId, undefined)
})

test('a change received during packaging supersedes the old release before publication', async (t) => {
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const { flow, completed, records } = await fixture(t, {
    respond: async () => ({ action: 'revise', reply: '补充例外。' }),
    verify: async () => {
      entered.resolve()
      await proceed.promise
    },
  })
  const { id } = flow.start(fixedRequest)
  await entered.promise
  try {
    flow.message(id, { operationId: messageId, text: '补充一个工单类别，已有规则不变。' })
  } finally {
    proceed.resolve()
  }
  const parent = await completed(id)
  assert.equal(parent.stage, 'cancelled')
  assert.equal(records.archive(id), undefined)
  const next = await completed(parent.conversation!.nextRunId!)
  assert.equal(next.stage, 'ready', next.error)
  assert.equal(next.projectId, id)
  assert.equal(next.parentId, id)
  assert.equal(next.conversation?.revision, 2)
  assert.ok(next.goal.endsWith('已有规则不变。'))
  assert.equal(next.conversation?.messages[0].state, 'applied')
  assert.equal(next.executionHistory?.filter((e) => e.status === 'reused').length, 2)
  assert.equal(
    next.executionHistory?.filter((e) => e.scope === 'installation' && e.status === 'completed').length,
    1,
  )
  assert.equal(records.list().find((item) => item.id === id)?.nextRunId, next.id)
  assert.throws(() => flow.resume(id))
})

test('a paused message creates no paid work and a possible grading conflict needs explicit review', async (t) => {
  let calls = 0
  const { flow, completed, records } = await fixture(t, {
    respond: async () => {
      calls++
      return { action: 'confirm', reply: '请更新旧预期。' }
    },
  })
  const { id } = flow.start(fixedRequest)
  await flow.pause(id)
  flow.message(id, { operationId: messageId, text: '原规则改为转给蓝组。' })
  assert.equal(calls, 0)
  const parent = await completed(flow.resume(id).id)
  assert.equal(calls, 1)
  const next = records.get(parent.conversation!.nextRunId!)!
  assert.equal(next.stage, 'waiting')
  assert.equal(next.executionHistory, undefined)
  assert.throws(() => flow.message(next.id, { operationId: anotherId, text: '好的' }), /请先编辑/)
  const update = { ...fixedRequest, goal: next.goal, parentId: next.id, expected: 'B' }
  const edit = flow.start({ ...update, operationId: messageId })
  assert.equal(flow.start({ ...update, operationId: anotherId }).id, edit.id)
  assert.throws(() => flow.start({ ...update, expected: 'C' }), /已有答复/)
  await completed(edit.id)
})

test('two clients replying to one question enqueue one successor, conflicting replies have no effect', async (t) => {
  const { flow, completed, records, app } = await fixture(t, {
    design: async () => ({
      action: 'clarify',
      skills: [],
      changes: [],
      reason: '确认',
      question: '应交给哪个组？',
    }),
  })
  const parent = await completed(flow.start(example).id)
  assert.equal(parent.stage, 'waiting')
  const send = (operationId: string, text: string) =>
    app.inject({ method: 'POST', url: runs + '/' + parent.id + '/messages', payload: { operationId, text } })
  const [first, second] = await Promise.all([send(messageId, '蓝组'), send(anotherId, '蓝组')])
  assert.equal(first.statusCode, 202)
  assert.equal(second.statusCode, 202)
  const id = first.json().conversation.nextRunId
  assert.ok(id)
  assert.equal(second.json().conversation.nextRunId, id)
  assert.equal((await send(anotherId, '绿组')).statusCode, 409)
  assert.equal(records.list().length, 2)
  const next = await completed(id)
  assert.match(next.goal, /应交给哪个组？[\s\S]*蓝组/)
  assert.equal(next.conversation!.previousRunId, parent.id)
})

test('a saved public submission can be regraded across requirement revisions but changed input executes again', async (t) => {
  const calls: string[] = []
  const { flow, completed, records } = await fixture(t, {
    answer: async ({ prompt, skills }) => {
      calls.push(prompt)
      return { output: prompt + (skills?.length ? ' A' : ' ?'), skillRead: true }
    },
  })
  const first = await completed(flow.start(fixedRequest).id)
  assert.equal(first.stage, 'ready', first.error)
  const before = calls.length
  const update = await completed(
    flow.start({ ...fixedRequest, parentId: first.id, reuseSkill: true, expected: 'new reference' }).id,
  )
  assert.equal(update.stage, 'ready', update.error)
  assert.equal(calls.length, before)
  assert.equal(update.executionHistory?.filter((e) => e.status === 'reused').length, 2)
  assert.equal(update.comparisons![0].candidateVerdict?.status, 'fail')
  assert.equal(records.get(first.id)!.comparisons![0].candidateVerdict?.status, 'pass')
  const changed = await completed(
    flow.start({ ...fixedRequest, parentId: first.id, reuseSkill: true, trial: 'another input' }).id,
  )
  assert.equal(changed.stage, 'ready', changed.error)
  assert.equal(calls.filter((c) => c === 'another input').length, 2)
  assert.notEqual(update.conversation!.revision, changed.conversation!.revision)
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
  assert.deepEqual(calls, ['faulty', 'replacement', 'replacement'])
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
  assert.equal(run.executionHistory![1].reusedFrom?.id, paused.executionHistory![0].id)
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

test('an optional unmeasured development probe is still public and never becomes an independent task', async (t) => {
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
  assert.throws(
    () =>
      flow.start({
        ...fixedRequest,
        parentId: run.id,
        validation: { prompt: 'exposed', expected: 'different' },
      }),
    /参与试用/,
  )
})

test('a generated trial stays out of user requirements when a message changes the goal', async (t) => {
  const seen: (string | undefined)[] = []
  const entered = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>()
  const { flow, records, completed } = await fixture(t, {
    designChecks: async ({ trial }) => {
      seen.push(trial)
      return { development: task('generated ' + seen.length), criteria: ['A'] }
    },
    respond: async ({context}) => {
      assert.equal((context as {trial?: string}).trial, undefined)
      return { action: 'revise', reply: '调整业务范围。' }
    },
    verify: async () => {
      entered.resolve()
      await proceed.promise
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
  const next = await completed(older.conversation!.nextRunId!)
  assert.equal(next.stage, 'ready', next.error)
  assert.equal(records.requirements(older)?.trial, undefined)
  assert.equal(records.requirements(next)?.trial, undefined)
  assert.deepEqual(seen, [undefined, undefined])
  assert.equal(older.trial, 'generated 1')
  assert.equal(next.trial, 'generated 2')
  assert.equal(next.comparisons![0].check.inputSource, 'agent')
})

test('repeating the same requirements makes a separate run without inventing a user change', async (t) => {
  const { flow, records, completed } = await fixture(t)
  const first = await completed(flow.start(fixedRequest).id)
  const repeat = await completed(flow.start({ ...fixedRequest, parentId: first.id }).id)
  assert.equal(repeat.stage, 'ready', repeat.error)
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
      const call = agentCalls(session, [])
      if (!session.tools.some((tool) => tool.name === 'run_case')) {
        await call('add_conditions', { conditions: [criterion('分流规则')] })
        await call('submit_assessment', { summary: '核对同题波动', plan: privatePlan({ method: 'selected', repeats: 2 }) })
        return
      }
      const state = await call('acceptance_state', {})
      if (!state.progress.measured) {
        await call('run_case', {
          planId: 'V1', conditionIds: ['C1'], purpose: '核对分流规则',
          prompt: 'private-stability', expected: 'private-stability A', match: 'exact',
        })
        assert.fail('expected the actor interruption')
      }
      assert.equal(state.progress.measured, 1)
      assert.equal(state.progress.measuredRepeats, 2)
      assert.equal(state.repeatFailed, true)
      const proof = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      assert.deepEqual(proof.failedFor, ['C1'])
      const failed = await call('inspect_execution', { comparison: 2, repeat: 2 })
      assert.equal(failed.output, 'wrong on retry')
      await call('submit_assessment', { results: [reviewResult('C1', proof.id, 'failed')] })
    },
  })
  const first = await completed(flow.start({ goal: deliveryGoal, trial: 'public' }).id)
  assert.equal(first.stage, 'failed', first.error)
  assert.equal(calls.length, 3)
  const saved = first.comparisons![1].repetitions![0].executionIds!.candidate
  const paused = (await app.inject({ method: 'GET', url: runs + '/' + first.id })).json()
  assert.equal(paused.acceptance.casePlan.progress.measuredRepeats, 1)
  assert.doesNotMatch(JSON.stringify(paused), /private-stability/)
  await new Promise(resolve => setImmediate(resolve))
  const run = await completed(flow.resume(first.id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.comparisons![1].repetitions![0].executionIds!.candidate, saved)
  assert.deepEqual(calls, Array(4).fill('candidate'))
  assert.equal(run.assessment?.fulfillment, 'unmet')
  assert.equal(run.decision, 'no_selection')
  assert.match(run.limitations!.join(''), /复测未通过/)
})

for (const origin of ['candidate', 'platform'] as const) {
  test('preflight records ' + origin + ' dependency failure before any actor dispatch', async t => {
    const { mkdir, writeFile } = await import('node:fs/promises')
    const root = await mkdtemp(join(tmpdir(), 'hg-preflight-'))
    const info = join(root, 'sample-1.dist-info')
    const previous = process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
    process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = root
    t.after(async () => {
      if (previous === undefined) delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
      else process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = previous
      await rm(root, { recursive: true, force: true })
    })
    async function provide() {
      await mkdir(info, { recursive: true })
      await writeFile(join(info, 'METADATA'), 'Name: sample\nVersion: 1\n')
      await writeFile(join(root, 'sample.py'), 'value=42\n')
    }
    await provide()
    let dispatched = 0
    let returned = false
    const { experimentSummary } = await import('../src/experiment-summary.ts')
    const { flow, completed, records } = await fixture(t, {
      designTool,
      session: async session => {
        const call = agentCalls(session, [])
        const draft = await call('propose_candidate', {
          reason: '准备工具',
          author: [{
            name: 'distribution', description: '工单分类', body: '运行工单分类。', summary: '分类',
            runtime: { packages: ['sample==1'] },
          }],
        })
        assert.equal(draft.draft, true, JSON.stringify(draft))
        await call('prepare_trial', { baseline: false })
        // A valid empty store rejects this requirement. Removing the entire
        // configured store instead makes the platform unavailable.
        await rm(origin === 'platform' ? root : info, { recursive: true })
        const failure = await call('check_candidate', { candidate: draft.candidate })
        returned = true
        assert.equal(dispatched, 0)
        assert.equal(failure.side, 'candidate')
        assert.match(failure.error, /执行前.*sample==1/)
        const diagnostic = await call('inspect_trial_execution', { execution: failure.execution })
        assert.equal(diagnostic.status, 'failed')
        assert.equal(diagnostic.failureOrigin, 'candidate')
        assert.equal(diagnostic.missing, undefined)
        assert.equal(diagnostic.dependencies, undefined)
        const current = experimentSummary(records.get(records.list()[0].id)!).candidate
        assert.equal(current.unavailable, 1)
        assert.equal(current.assessed, 0)
        assert.equal(current.pending, 0)
        await provide()
        const retried = await call('check_candidate', { candidate: draft.candidate })
        assert.equal(retried.verdict.status, 'pass')
        await call('finish', { candidate: draft.candidate, reason: '重试已通过' })
      },
      answer: async ({ prompt }) => {
        dispatched++
        return { output: prompt + ' A', skillRead: true }
      },
    })
    const result = await completed(flow.start(fixedRequest).id)
    assert.equal(result.stage, origin === 'platform' ? 'paused' : 'ready', result.error)
    assert.equal(returned, origin === 'candidate')
    const [failure, retry] = result.executionHistory!
    assert.equal(failure.status, 'failed')
    assert.equal(failure.failureOrigin, origin)
    assert.ok(failure.endedAt! >= failure.at)
    assert.match(failure.reason!, /未启动答题底座/)
    assert.ok(!JSON.stringify(failure).includes(root))
    assert.equal(failure.receipt, undefined)
    assert.equal(failure.answerDigest, undefined)
    const count = experimentSummary(result).candidate
    assert.equal(count.failedAttempts, 1)
    assert.equal(count.planned, 1)
    if (origin === 'candidate') {
      assert.equal(count.passed, 1)
      assert.equal(retry.retryOf, failure.id)
      assert.notEqual(retry.version, failure.version)
      assert.equal(retry.status, 'completed')
    } else {
      assert.equal(count.unknown, 1)
      assert.equal(count.unavailable, 0)
      assert.equal(dispatched, 0)
      assert.equal(result.attempts?.[0].comparisons?.[0].candidateVerdict, undefined)
      assert.equal(retry, undefined)
    }
  })
}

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
      const call = agentCalls(session, [])
      if (!session.tools.some(tool => tool.name === 'run_case')) {
        await call('add_conditions', { conditions: [criterion('分流规则')] })
        await call('submit_assessment', { summary: '分别检查', plan: privatePlan({ method: 'selected' }) })
        return
      }
      await call('run_case', {
        planId: 'V1', conditionIds: ['C1'], purpose: '核对分流规则',
        prompt: 'stability-probe', expected: 'stability-probe A', match: 'exact',
      })
      const args = { comparison: 2, total: 1, reason: '补查同题重复提交是否产生不同结果' }
      const updated = await call('repeat_case', args)
      assert.equal(updated.progress.plannedRepeats, 0)
      assert.equal(updated.progress.observedRepeats, 1)
      assert.equal(updated.progress.failedRepeats, 1)
      assert.deepEqual(updated.proof.failedFor, ['C1'])
      await call('repeat_case', args)
      assert.equal(answers, 2)
      await call('submit_assessment', { results: [reviewResult('C1', updated.proof.id, 'failed')] })
    },
  })
  const run = await completed(flow.start({ goal: deliveryGoal, trial: 'public' }).id)
  assert.equal(answers, 2)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.assessment?.fulfillment, 'unmet')
  assert.equal(run.decision, 'no_selection')
})

test('a revision keeps unanswered reservations pending, even after a private restart', async t => {
  const waiting = Promise.withResolvers<void>()
  const reviews: string[] = []
  const calls: string[] = []
  let authors = 0
  let opened = 0
  const first = 'private-pending'
  const second = 'private-measured'
  const { flow, completed, visible } = await fixture(t, {
    design: async () => change(++authors === 1 ? plan : { ...plan, markdown: plan.markdown + 'Cover exceptions.\n' }),
    reviewTask: async input => {
      if (input.kind === 'validation') {
        reviews.push(input.check.prompt)
        if (reviews.length === 1) throw new SubmissionIssue('private authoring error')
        return { status: 'accept', reason: 'ok', covers: [input.requirements![input.check.prompt === first ? 0 : 1]] }
      }
      return checkCoverage(input)
    },
    answer: async ({ prompt, skills = [] }) => {
      calls.push(prompt)
      const pass = skills.length && (prompt === 'public' || skills[0].markdown.includes('exceptions'))
      return { output: prompt + (pass ? ' A' : ' ?'), skillRead: !!skills.length }
    },
    acceptanceSession: async session => {
      const tool = agentCalls(session, [])
      if (!session.tools.some(t => t.name === 'run_case')) {
        await tool('add_conditions', { conditions: [criterion('编号'), criterion('分流')] })
        await tool('submit_assessment', {
          summary: 'private preparation', basis: { purpose: 'diagnostic' },
          plan: privatePlan({ reservedInputs: [1], method: 'selected' }, { reservedInputs: [2] }),
        })
        assert.ok(session.isDone())
        return
      }
      const state = await tool('acceptance_state', {})
      const measured = state.proofs.find((p: { comparison: number }) => p.comparison === 2)
      assert.deepEqual(state.pendingReviews, [1])
      if (++opened === 1) {
        await tool('submit_assessment', {
          results: [reviewResult('C2', measured.id, 'failed')],
          returnForRevision: true, revisionItems: [{ id: 'C2', cause: 'incorrect' }],
        })
        assert.ok(session.isDone())
        return
      }
      assert.equal(measured.independent, false)
      if (opened === 2) {
        waiting.resolve()
        await new Promise((_, reject) =>
          session.signal.addEventListener('abort', () => reject(session.signal.reason), { once: true }))
      }
      const recovered = await tool('review_reserved', { index: 1 })
      assert.equal(recovered.graded, true)
      assert.deepEqual(recovered.progress.items.map((item: { measured: number }) => item.measured), [1, 0])
      await tool('submit_assessment', {
        stopReason: '第二项仍缺新的独立输入',
        results: [reviewResult('C1', recovered.proof.id), reviewResult('C2', undefined, 'missing')],
      })
      assert.ok(session.isDone())
    },
  })
  const userCase = (prompt: string) => ({ prompt, expected: prompt + ' A', exact: true })
  const { id } = flow.start({
    goal: deliveryGoal, trial: 'public', validation: userCase(first), additionalValidations: [userCase(second)],
  })
  const early = await Promise.race([waiting.promise, completed(id)])
  assert.equal(early?.stage, undefined, early?.error)
  const paused = await flow.pause(id)
  assert.deepEqual(paused.pendingReviews, [1])
  assert.equal(paused.rounds?.length, 1)
  assert.equal(paused.selectedAttempt, 2)
  const run = await completed(flow.resume(id).id)
  assert.equal(run.stage, 'ready', run.error)
  assert.equal(run.decision, 'no_selection')
  assert.equal(authors, 2)
  assert.equal(opened, 3)
  assert.deepEqual(reviews, [first, second, first])
  assert.deepEqual(calls.filter(p => p !== 'public'), [second, second, second, first])
  assert.equal(run.comparisons![1].source, 'history')
  assert.deepEqual(run.comparisons![1].usedInReview, [1])
  assert.equal(run.comparisons![2].reservedIndex, 1)
  assert.equal(run.comparisons![2].candidateOnly, true)
  assert.equal(run.comparisons![2].planId, 'V1')
  assert.equal(run.comparisons![2].usedInReview, undefined)
  assert.equal(run.pendingReviews, undefined)
  assert.doesNotMatch(visible.join(''), /private-|review_reserved/)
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
  const first = await completed(flow.start(privateCheck).id)
  assert.equal(first.stage, 'ready')
  first.comparisons!.push({
    kind: 'validation', source: 'agent',
    check: { ...first.comparisons![1].check, prompt: 'sealed-private' },
    seal: { binding: 'locked', risks: ['H1'], durations: { original: 1, candidate: 1 } },
    executionIds: { original: 'sealed-original', candidate: 'sealed-candidate' },
  })
  records.put(first, records.archive(first.id))
  calls.length = 0
  const next = await completed(flow.start({
    ...example, parentId: first.id, reuseSkill: true, omitSkill: extra.name,
  }).id)
  assert.equal(next.stage, 'ready', next.error)
  assert.equal(calls.length, 5)
  assert.equal(calls.includes('sealed-private'), false)
  assert.equal(next.comparisons!.length, 2)
  assert.equal(records.get(first.id)?.comparisons?.[2].seal?.binding, 'locked')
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
      const { job } = await call('prepare_trial', { background: true })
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
      assert.ok((await call('prepare_trial', {})).error)
      assert.ok(Array.isArray((await call('inspect_trial_execution', {})).executions))
      const cancelled = await call('cancel_trial_job', { id })
      assert.equal(cancelled.job.status, 'cancelled')
      assert.equal(cancelled.job.progress.status, 'interrupted')
      assert.equal(cancelled.result, undefined)
      assert.equal(stopped, true)
      assert.equal(session.signal.aborted, false)
      assert.equal(starts, 1)
      const retry = await call('prepare_trial', { waitMs: 0 })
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
        assert.equal(attempts, 1)
      }
      const { job } = await call('prepare_trial', { background: true })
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
    respond: async () => ({ action: 'revise', reply: '调整适用范围。' }),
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
        await call('prepare_trial', { background: true })
        await update.promise
        await call('inspect_trial_job', {})
        return
      }
      await call('prepare_trial', {})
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
  assert.equal(previous.stage, 'cancelled')
  assert.equal(previous.trialJobs?.[0].status, 'interrupted')
  assert.equal(previous.executionHistory?.[0].status, 'interrupted')
  assert.equal(previous.executionHistory?.[0].answerDigest, undefined)
  const revised = await completed(previous.conversation!.nextRunId!)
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
      await call('prepare_trial', {})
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
      const note = await call('record_experiment', {
        candidate: 3, conclusion: 'refuted', lesson: 'No gain from combining both',
        conditions: 'Same store routing policy', examples: [1],
      })
      assert.equal(note.evidence[0].outcome, 'bothPass')
      assert.equal((await call('propose_candidate', request)).candidate, 3)
      await call('finish', { candidate: 3, reason: 'Combine tested rules' })
    },
  })
  const result = await completed(flow.start(privateCheck).id)
  assert.equal(result.stage, 'ready', result.error)
  assert.equal(result.attempts?.length, 3)
  assert.equal(result.attempts[2].lessons?.[0].conclusion, 'refuted')
  assert.equal(result.executionHistory?.filter(e => e.scope === 'development').length, 4)
  assert.doesNotMatch(observed.join(''), /held-out/)
})
