import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Attempt, Comparison, Run, Skill } from '../contract.ts'
import { contrastReport } from '../src/contrast.ts'
import { coordinate } from '../src/coordinator.ts'
import { designTool } from '../src/designer.ts'
import { projectPlugin } from '../src/plugins.ts'
import { Records } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'

function part(name: string, owner: string): Skill {
  return {
    name,
    summary: name,
    plugin: projectPlugin(owner, '1.0.0'),
    markdown: '---\nname: ' + name + '\ndescription: Route tickets\n---\nApply the routing policy.\n',
  }
}

const full = [part('route', 'sorting'), part('rules', 'sorting'), part('audit', 'reports')]
const reduced = full.slice(0, 1)

function result(prompt: string, kind: Comparison['kind'] = 'development'): Comparison {
  return {
    ...(kind === 'development' && { materialGroupId: 'development-inputs', caseId: prompt === 'second' ? 'case-2' : 'case-1', publicCase: publicRef(prompt === 'second' ? 2 : 1) }),
    kind,
    source: 'user',
    check: { prompt, expected: 'Q', label: 'routing', purpose: 'test', match: 'exact' },
    original: { output: 'unknown', skillRead: null, durationMs: 4 },
    originalVerdict: { status: 'fail', reason: 'wrong' },
    candidate: { output: 'Q', skillRead: true, skillReads: ['route'], durationMs: 6 },
    candidateVerdict: { status: 'pass', reason: 'correct' },
  }
}

function version(skills: Skill[], comparisons: Comparison[]): Attempt {
  return { skills, comparisons, changes: [], reason: 'test' }
}

test('a session excludes private observations on both sides, a direct replay keeps all tested cases', () => {
  const visible = result('public')
  const hidden = result('public', 'validation')
  hidden.candidate!.skillReads = ['rules']
  const before = version(full, [hidden])
  const session = contrastReport(1, full, reduced, [hidden, visible], before)
  assert.deepEqual(session.checks.map((row) => row.outcome), ['unresolved'])
  assert.equal(session.checks[0].beforeMs, undefined)
  assert.deepEqual(session.checks[0].before, [])
  const replay = contrastReport(0, full, reduced, [{ ...visible, kind: 'ablation' }, hidden])
  assert.deepEqual(replay.checks.map((row) => row.outcome), ['gain', 'gain'])
})

test('resuming a joint removal preserves private receipts and reports new control-only probes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-contrast-recovery-'))
  const env = process.env
  const records = new Records(':memory:')
  t.after(async () => {
    records.close()
    process.env = env
    await rm(dir, { recursive: true, force: true })
  })
  process.env = {
    ...env,
    HG_CUSTOMIZATION_DIR: dir,
    HG_CUSTOMIZATION_PROJECT_LIBRARY: join(dir, 'shared'),
    HG_CUSTOMIZATION_CATALOG_DIR: dir,
    HG_CUSTOMIZATION_RESEARCH: 'off',
  }
  await writeFile(join(dir, 'index.json'), '[]')
  const hidden = result('PRIVATE input', 'validation')
  hidden.check.expected = 'PRIVATE answer'
  hidden.candidate!.output = 'PRIVATE output'
  const stale = result('second')
  stale.check.expected = 'STALE rubric'
  stale.candidate!.output = 'STALE output'
  const control = version(full, [result('first'), result('second'), structuredClone(hidden)])
  const variant = version(reduced, [structuredClone(hidden), structuredClone(stale)])
  const publicExample = result('second')
  publicExample.check.scoring = {
    criteria: [{ id: 'route', kind: 'python', requirement: 'route', script: 'routing' }],
    scripts: { routing: 'PRIVATE script' },
    tests: [{ name: 'PRIVATE author test', output: 'Q', expected: { route: 'pass' } }],
  }
  publicExample.review = {
    status: 'accept',
    reason: 'checked',
    controls: [{ name: 'PRIVATE independent control', output: 'X', expected: { route: 'fail' } }],
  }
  publicExample.grading = {
    status: 'validated',
    version: 'v1',
    methods: [{ id: 'route', kind: 'python', requirement: 'route' }],
    checks: [],
  }
  publicExample.candidateVerdict!.findings = [{
    id: 'route', requirement: 'route', kind: 'python', status: 'pass', reason: 'correct',
  }]
  control.comparisons![1] = structuredClone(publicExample)
  const run: Run = {
    id: 'recover',
    title: 'test',
    goal: 'route tickets',
    trial: 'first',
    trialId: 'case-1',
    primaryCaseId: 'case-1',
    trialSide: 'both',
    harness: 'codex',
    harnessVersion: 'fixture',
    stage: 'improving',
    createdAt: 1,
    updatedAt: 1,
    planner: 'fixture',
    actor: 'fixture',
    mode: 'offline',
    activities: [],
    steps: [{ tool: 'prepare_trial', startedAt: 1, summary: 'trial' }],
    editingAttempt: 2,
    attempts: [control, variant],
    comparisons: [result('first'), publicExample],
    contrasts: [{ candidate: 2, report: contrastReport(0, full, reduced, [hidden]) }],
  }
  const calls: string[] = []
  const unexpected = async (): Promise<never> => assert.fail('unexpected engine call')
  const tested = await coordinate({
    run,
    records,
    log() {},
    request: {
      model: { apiKey: 'offline-fixture-key', model: 'fixture', baseUrl: 'https://fixture.invalid' },
      signal: new AbortController().signal,
    },
    engines: {
      designTool(input) {
        assert.doesNotMatch(JSON.stringify(input.examples), /PRIVATE|STALE/)
        return designTool(input)
      },
      designChecks: unexpected,
      createTask: unexpected,
      reviewTask: unexpected,
      grade: unexpected,
      actors: {},
      async session(session) {
        assert.doesNotMatch(JSON.stringify(session.context), /PRIVATE|STALE/)
        const call = async (name: string, args: Record<string, unknown>) => {
          const { output } = await dispatchTool(session, { kind: 'tool', name, args })
          assert.doesNotMatch(output, /PRIVATE|STALE/)
          return JSON.parse(output)
        }
        const choice = { candidate: 2, reason: 'use routing only' }
        assert.equal((await call('prepare_trial', {})).error, undefined)
        assert.match((await call('finish', choice)).error, /check_candidate/)
        const diff = await call('compare_variant', {
          candidate: 1,
          reason: 'remove reporting and routing rules',
          remove: ['audit', 'rules'],
        })
        assert.equal(diff.candidate, 2)
        assert.equal(diff.extra.length, 1)
        assert.equal(diff.extra[0].check.prompt, 'second')
        assert.equal(diff.report.checks.length, 2)
        await call('check_candidate', { candidate: 1 })
        assert.equal(run.editingAttempt, 2)
        const added = await call('add_probe', { purpose: 'handle an exception', candidate: 1 })
        assert.equal(run.editingAttempt, 2)
        assert.equal(added.example, 3)
        assert.equal(added.answer.output, 'Q')
        const checks = () => run.contrasts!.find((c) => c.report.control === 1)!.report.checks
        assert.deepEqual(checks().map((c) => c.outcome), ['bothPass', 'bothPass', 'unresolved'])
        assert.equal(checks()[2].beforeMs, 6)
        assert.equal(checks()[2].afterMs, undefined)
        await call('check_candidate', { candidate: 2 })
        assert.equal(checks()[2].outcome, 'loss')
        await call('finish', choice)
      },
    },
    tasks: {
      trial: unexpected,
      history: [publicExample.check],
      probe: async () => ({ kind: 'development', source: 'agent', check: result('third').check }),
    },
    async original(row) {
      row.original = result('third').original
      row.originalVerdict = result('third').originalVerdict
    },
    async candidate(row, skills) {
      calls.push(skills.length + '/' + row.check.prompt)
      const source = row.check.scoring ? publicExample : result(row.check.prompt)
      const missed = skills.length === 1 && row.check.prompt === 'third'
      row.candidate = missed ? source.original : source.candidate
      row.candidateVerdict = missed ? source.originalVerdict : source.candidateVerdict
    },
  })
  assert.deepEqual(calls, ['1/first', '1/second', '3/third', '1/third'])
  assert.deepEqual(tested.map((c) => c.check.prompt), ['first', 'second', 'third'])
  assert.equal(run.selectedAttempt, 2)
  assert.equal(run.phase, 'evaluation')
  assert.deepEqual(control.comparisons!.slice(3), [hidden])
  assert.deepEqual(variant.comparisons!.slice(3), [hidden, stale])
  assert.equal(tested[1].check.scoring?.scripts?.routing, 'PRIVATE script')
  assert.equal(tested[1].review?.controls?.[0].name, 'PRIVATE independent control')
  assert.deepEqual(tested[1].grading, publicExample.grading)
})
