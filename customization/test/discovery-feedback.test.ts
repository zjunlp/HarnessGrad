import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Attempt, Comparison, Run, Skill } from '../contract.ts'
import { contrastReport } from '../src/contrast.ts'
import { Records } from '../src/records.ts'
import type { DiscoveryCandidate } from '../src/discovery-contract.ts'
import { rankDiscoveries, recordSearch, sourceOrder } from '../src/discovery-feedback.ts'

const pin = 'a'.repeat(40)

function hit(id: string): DiscoveryCandidate {
  const listing = { provider: 'github' as const, id, url: 'https://github.com/org/' + id }
  return {
    id,
    listing,
    listings: [listing],
    name: 'route',
    description: 'Route tickets',
    source: { kind: 'github', repo: 'org/' + id, ref: pin },
  }
}

function receipt(id: string, version = pin) {
  return { candidate: hit(id), catalogId: id + '/route@' + version, version, subdir: 'route' }
}

function skill(id: string, version = pin): Skill {
  return { name: 'route', origin: { id: receipt(id, version).catalogId, version }, markdown: id, summary: id }
}

function task(id: string, extra: Partial<Run> = {}): Run {
  return {
    id,
    projectId: 'project',
    title: 'PRIVATE',
    goal: 'PRIVATE',
    mode: 'offline',
    executionEnvironment: 'fixture-environment',
    stage: 'ready',
    actor: 'fixture',
    planner: 'fixture',
    harnessVersion: 'fixture',
    activities: [],
    createdAt: 1,
    updatedAt: 1,
    restored: true,
    ...extra,
  }
}

function pair(kind: Comparison['kind'], passed: boolean): Comparison {
  const a = { output: 'PRIVATE correct', skillRead: true, skillReads: ['route'], durationMs: 2 }
  const b = { ...a, output: 'PRIVATE wrong' }
  const yes = { status: 'pass' as const, reason: 'PRIVATE' }
  const no = { status: 'fail' as const, reason: 'PRIVATE' }
  return {
    ...(kind === 'development' && { publicCase: publicRef() }),
    kind,
    source: 'user',
    check: { prompt: 'PRIVATE input', expected: a.output, match: 'exact', label: 'PRIVATE', purpose: 'test' },
    original: passed ? b : a,
    candidate: passed ? a : b,
    originalVerdict: passed ? no : yes,
    candidateVerdict: passed ? yes : no,
  }
}

test('importing, observing use or activating a version supplies hints without changing provider order', () => {
  const current = task('now', { stage: 'designing', discoveries: [receipt('new')] })
  const imports = task('project', {
    projectId: undefined,
    discoveries: [receipt('selected'), receipt('seen'), receipt('seen'), receipt('seen', '2')],
  })
  const read = pair('development', true)
  read.candidate!.skillReads = []
  read.candidate!.executions = [{ component: 'route', kind: 'mcp', entry: 'test', status: 'succeeded' }]
  const seen = task('seen', {
    attempts: [{ comparisons: [read], skills: [skill('seen')], changes: [], reason: 'fixture' }],
    skills: [skill('seen')],
    comparisons: [read],
  })
  const history = [
    seen,
    imports,
    seen,
    task('selected', { active: true, skills: [skill('selected')] }),
    task('wrong-version', { active: true, skills: [skill('new', '3')], comparisons: [read] }),
    task('failed', { stage: 'failed', discoveries: [receipt('first')] }),
    task('foreign', { projectId: 'private', active: true, discoveries: [receipt('second')] }),
  ]
  const hits = ['first', 'new', 'seen', 'second', 'selected'].map(hit)
  hits[0].feedback = 'PRIVATE stale feedback'
  const copy = structuredClone({ hits, history })
  const result = rankDiscoveries(hits, current, history)
  assert.deepEqual(
    result.map((h) => h.id),
    hits.map((h) => h.id),
  )
  assert.match(result[4].feedback!, /当前启用/)
  assert.match(result[2].feedback!, /导入 2 .*1 次定制/)
  assert.doesNotMatch(result[1].feedback!, /读取|启用/)
  assert.ok(!result[0].feedback && !result[3].feedback)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  assert.deepEqual({ hits, history }, copy)
})

test('reading or running an MCP script without calling the service supplies no discovery credit', () => {
  const service = { ...skill('service'), kind: 'mcp' as const }
  const row = pair('ablation', true)
  row.candidate!.executions = [
    { kind: 'python', component: service.name, entry: 'scripts/server.py', status: 'succeeded' },
    { kind: 'mcp', component: service.name, entry: 'run', status: 'unknown' },
  ]
  const current = task('now', { discoveries: [receipt('service')] })
  function feedback() {
    const old = task('old', {
      skills: [service],
      comparisons: [row],
      contrasts: [{ candidate: 1, report: contrastReport(0, [], [service], [row]) }],
    })
    return rankDiscoveries([hit('service')], current, [old])[0].feedback!
  }
  assert.doesNotMatch(feedback(), /读取|通过/)
  row.candidate!.executions[1].status = 'succeeded'
  assert.match(feedback(), /读取.*包含该组件的一方通过 1 次/)
})

test('a change of goal, reference, cited material or runtime makes old results informational only', () => {
  const current = task('now')
  const hits = [hit('first'), hit('a'), hit('last')]
  const rows = [pair('ablation', false)]
  const report = contrastReport(0, [skill('a')], [], rows)
  const old = task('old', {
    discoveries: [receipt('a')],
    comparisons: rows,
    contrasts: [{ candidate: 1, report }],
  })
  const changed: Partial<Run>[] = [
    { goal: 'revised' },
    { reference: 'revised' },
    { actor: 'new' },
    { planner: 'new' },
    { actorThinkingLevel: 'default' },
    { plannerThinkingLevel: 'default' },
    { modelRoute: 'new' },
    { executionEnvironment: 'updated-installation' },
    { executionEnvironment: undefined },
    { harness: 'pi' },
    { harnessVersion: 'new' },
    { mode: 'live' },
    { policy: 'trial' },
    {
      selectedAttempt: 1,
      attempts: [
        {
          reason: '',
          changes: [],
          skills: [skill('a')],
          citations: [{ component: 'route', evidenceId: 'missing', claim: 'PRIVATE' }],
        },
      ],
    },
  ]
  for (const extra of changed) {
    const ranked = rankDiscoveries(hits, { ...current, ...extra }, [old])
    assert.deepEqual(
      ranked.map((c) => c.id),
      hits.map((c) => c.id),
    )
    assert.match(ranked[1].feedback!, /仅供参考/)
    assert.doesNotMatch(ranked[1].feedback!, /通过|PRIVATE/)
  }
  assert.equal(rankDiscoveries(hits, current, [old])[0].id, 'a')
  const levels = { plannerThinkingLevel: 'high', actorThinkingLevel: 'low' } as const
  const configured = { ...old, ...levels }
  for (const config of [
    { ...levels, plannerThinkingLevel: 'medium' },
    { ...levels, actorThinkingLevel: 'medium' },
  ] as const) {
    const result = rankDiscoveries(hits, { ...current, ...config }, [configured])
    assert.equal(result[0].id, 'first')
    assert.match(result[1].feedback!, /仅供参考/)
  }
  assert.equal(rankDiscoveries(hits, { ...current, ...levels }, [configured])[0].id, 'a')
})

test('a corrected parent trial keeps old wins out of ranking when the child tests another input', (t) => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const hits = ['first', 'a', 'last'].map(hit)
  const rows = [pair('ablation', false)]
  const report = contrastReport(0, [skill('a')], [], rows)
  const old = task('old', {
    stage: 'unchanged', trial: rows[0].check.prompt, expected: rows[0].check.expected, exact: true,
    discoveries: [receipt('a')], comparisons: rows, contrasts: [{ candidate: 1, report }],
  })
  const revised = task('revised', {
    stage: 'unchanged', parentId: old.id, trial: old.trial, expected: 'revised', exact: true,
  })
  const child = task('child', { parentId: revised.id, trial: 'new input', expected: 'another answer', exact: true })
  records.put(old)
  records.put(revised)
  const history = records.projectHistory(child)
  assert.equal(rankDiscoveries(hits, { ...child, parentId: old.id }, history)[0].id, 'a')
  for (const stage of ['unchanged', 'paused'] as const) {
    records.put({ ...revised, stage })
    for (const current of [child, { ...child, comparisons: [pair('regression', false)] }]) {
      const ranked = rankDiscoveries(hits, current, records.projectHistory(child), records)
      assert.deepEqual(ranked.map((c) => c.id), hits.map((c) => c.id))
      assert.match(ranked[1].feedback!, /仅供参考/)
      assert.doesNotMatch(ranked[1].feedback!, /通过/)
    }
  }
})

test('moving refs and unverified releases never transfer a past win to a current search result', () => {
  function ranked(source: DiscoveryCandidate['source'], version: string) {
    const entry = { ...receipt('a', version), candidate: { ...hit('a'), source } }
    const rows = [pair('ablation', false)]
    const report = contrastReport(0, [skill('a', version)], [], rows)
    const old = task('old', {
      discoveries: [entry],
      comparisons: rows,
      contrasts: [{ candidate: 1, report }],
    })
    return rankDiscoveries([hit('first'), entry.candidate, hit('last')], task('now'), [old])
  }
  const git = { kind: 'github' as const, repo: 'org/a' }
  const claw = { kind: 'clawhub' as const, owner: 'org', slug: 'a' }
  const sauce = { kind: 'opensauce' as const, id: 'OS-000001', version: '1.0.0' }
  for (const results of [
    ranked(git, pin),
    ranked({ ...git, ref: 'main' }, pin),
    ranked({ ...git, ref: 'v1.0' }, pin),
    ranked({ ...git, ref: pin }, 'b'.repeat(40)),
    ranked(claw, '1.0.0'),
    ranked(sauce, '1.0.0'),
  ]) {
    assert.deepEqual(
      results.map((c) => c.id),
      ['first', 'a', 'last'],
    )
    assert.match(results[1].feedback!, /不参与排序/)
    assert.doesNotMatch(results[1].feedback!, /通过/)
  }
  assert.equal(ranked({ ...claw, version: '1.0.0' }, '1.0.0')[0].id, 'a')
  assert.equal(ranked({ ...sauce, sha256: 'c'.repeat(64) }, '1.0.0')[0].id, 'a')
})

test('private, disputed and unobserved trials and joint changes cannot supply individual wins', () => {
  const current = task('current', { discoveries: [receipt('a')] })
  const hidden = pair('validation', false)
  const unobserved = pair('ablation', false)
  unobserved.original!.skillReads = []
  unobserved.original!.executions = [{ component: 'route', kind: 'python', entry: 'test', status: 'failed' }]
  const disputed = pair('regression', false)
  disputed.review = { status: 'revise', reason: 'PRIVATE' }
  const broken = pair('development', false)
  broken.error = 'PRIVATE'
  const rows = [unobserved, hidden, disputed, broken]
  const report = contrastReport(0, [skill('a')], [], rows)
  const old = task('prior', { comparisons: rows, contrasts: [{ candidate: 1, report }] })
  const [a] = rankDiscoveries([hit('a')], current, [old])
  assert.doesNotMatch(a.feedback!, /通过|PRIVATE/)
  const valid = pair('ablation', false)
  old.comparisons = [valid]
  const joint = contrastReport(0, [skill('a'), { ...skill('b'), name: 'other' }], [], [valid])
  old.contrasts = [{ candidate: 1, report: joint }]
  assert.doesNotMatch(rankDiscoveries([hit('a')], current, [old])[0].feedback!, /通过/)
  old.contrasts = [{ candidate: 1, report: contrastReport(0, [skill('a')], [], [valid]) }]
  assert.match(rankDiscoveries([hit('a')], current, [old])[0].feedback!, /包含该组件的一方通过 1 次/)
  // A historical report can predate detection of inconsistent text grades.
  valid.candidate!.output = valid.original!.output
  assert.doesNotMatch(rankDiscoveries([hit('a')], current, [old])[0].feedback!, /通过/)
  delete valid.candidate
  assert.doesNotMatch(rankDiscoveries([hit('a')], current, [old])[0].feedback!, /通过/)
})

test('baseline removal evidence stays bound to the bare candidate after choosing zero', () => {
  const row = pair('development', true)
  row.candidate!.skillReads = []
  row.executionIds = { original: 'original', candidate: 'bare' }
  const without: Attempt = { skills: [], versionKind: 'bare', comparisons: [row], reason: '', changes: [] }
  const kept = { ...row, candidate: undefined, candidateVerdict: undefined, executionIds: { original: 'original' } }
  const run = task('past', {
    stage: 'unchanged', versionKind: 'baseline', baselineId: 'installed', comparisons: [kept], attempts: [without],
    contrasts: [{ candidate: 1, report: contrastReport(0, [skill('old')], [], [row]) }],
  })
  const current = task('now', { discoveries: [receipt('old')] })
  const feedback = () => rankDiscoveries([hit('old')], current, [run])[0].feedback!
  assert.match(feedback(), /另一方通过 1 次/)
  row.executionIds.original = 'different'
  assert.doesNotMatch(feedback(), /通过/)
})

test('a matched public replacement favors the actual winning side and ignores stale grading rules', () => {
  const row = pair('development', true)
  const control: Attempt = {
    skills: [skill('old')],
    comparisons: [pair('development', false)],
    changes: [],
    reason: '',
  }
  const variant: Attempt = { skills: [skill('next')], comparisons: [row], changes: [], reason: '' }
  row.executionIds = { candidate: 'next-result' }
  control.comparisons![0].executionIds = { candidate: 'old-result' }
  const report = contrastReport(1, control.skills, variant.skills, [row], control)
  const run = task('now', {
    discoveries: [receipt('old'), receipt('next')],
    attempts: [control, variant],
    comparisons: [row],
    contrasts: [{ candidate: 2, report }],
    stage: 'improving',
  })
  const hits = ['old', 'unknown', 'next'].map(hit)
  const ranked = rankDiscoveries(hits, run, [])
  assert.deepEqual(
    ranked.map((h) => h.id),
    ['next', 'unknown', 'old'],
  )
  assert.match(ranked[2].feedback!, /另一方通过 1 次/)
  run.contrasts!.push({
    candidate: 1, report: contrastReport(2, variant.skills, control.skills, control.comparisons!, variant),
  })
  assert.deepEqual(rankDiscoveries(hits, run, []), ranked)
  // A ruling on the published comparison can postdate both branch copies.
  const disputed = structuredClone(run)
  disputed.comparisons = [{ ...row, reassessment: { outcome: 'unresolved', reason: 'review pending' } }]
  assert.ok(rankDiscoveries(hits, disputed, []).every(h => !h.feedback?.includes('通过')))
  const stale = structuredClone(control)
  stale.comparisons![0].reassessment = { outcome: 'unresolved', reason: 'review pending' }
  assert.equal(contrastReport(1, stale.skills, variant.skills, [row], stale).checks[0].outcome, 'unresolved')
  control.comparisons![0].check.expected = 'revised'
  assert.ok(rankDiscoveries(hits, run, []).every((h) => !h.feedback?.includes('通过')))
})

test('two generations of reused public submissions count once after reloading project history', t => {
  const records = new Records(':memory:')
  t.after(() => records.close())
  const current = task('current', { discoveries: [receipt('old'), receipt('next')] })
  function save(id: string, parentId?: string) {
    const attempts: Attempt[] = ['old', 'next'].map((name, i) => ({
      skills: [skill(name)], changes: [], reason: '',
      comparisons: [{ ...pair('development', !!i), executionIds: { candidate: id + name } }],
    }))
    const [before, after] = attempts
    const rows = after.comparisons!
    const report = contrastReport(1, before.skills, after.skills, rows, before)
    records.put(task(id, {
      attempts, comparisons: rows, parentId, stage: 'unchanged', contrasts: [{ candidate: 2, report }],
      executionHistory: ['old', 'next'].map(name => ({
        id: id + name, at: 1, task: 'public', scope: 'development', side: 'candidate',
        version: name, revision: 1, input: 'same', components: name, environment: 'fixture-environment',
        status: parentId ? 'reused' : 'completed',
        ...(parentId && { reusedFrom: { runId: parentId, id: parentId + name } }),
      })),
    }))
  }
  save('initial')
  save('next-run', 'initial')
  save('third', 'next-run')
  const feedback = () => rankDiscoveries([hit('next')], current, records.projectHistory(current))[0].feedback!
  assert.match(feedback(), /1 次定制观察.*包含该组件的一方通过 1 次/)
  save('independent')
  assert.match(feedback(), /2 次定制观察.*包含该组件的一方通过 2 次/)
})

test('mixed public evidence stays in provider order and a same-source revision gets no double credit', () => {
  const current = task('now', { discoveries: [receipt('a'), receipt('a', '2')] })
  const rows = [pair('ablation', true), pair('regression', false)]
  const report = contrastReport(0, [skill('a')], [], rows)
  const old = task('prior', { comparisons: rows, contrasts: [{ candidate: 1, report }] })
  const hits = ['before', 'a', 'after'].map(hit)
  const ranked = rankDiscoveries(hits, current, [old])
  assert.deepEqual(
    ranked.map((h) => h.id),
    hits.map((h) => h.id),
  )
  assert.match(ranked[1].feedback!, /包含该组件的一方通过 1 次，只有另一方通过 1 次/)
  old.contrasts = [{ candidate: 1, report: contrastReport(0, [skill('a')], [skill('a', '2')], rows) }]
  assert.doesNotMatch(rankDiscoveries([hit('a')], current, [old])[0].feedback!, /通过/)
})

test('source metadata alone cannot credit a catalog entry, including old reports without scope', () => {
  const current = task('now', { discoveries: [receipt('a'), receipt('b')] })
  const rows = [pair('ablation', false)]
  const copy = { ...skill('b'), markdown: skill('a').markdown }
  const report = contrastReport(0, [skill('a')], [copy], rows)
  delete report.scope
  const old = task('old', { comparisons: rows, contrasts: [{ candidate: 1, report }] })
  const ranked = rankDiscoveries([hit('b'), hit('a')], current, [old])
  assert.ok(ranked.every((c) => !c.feedback?.includes('通过')))
})

test('repeat fluctuations keep provider order, and conflicting text grades invalidate earlier wins', () => {
  const current = task('now', { discoveries: [receipt('a')] })
  const hits = ['before', 'a', 'after'].map(hit)
  function replay(id: string, row: Comparison) {
    const skills = [{ name: 'other', markdown: 'rules', summary: 'rules' }]
    const report = contrastReport(0, [skill('a'), ...skills], skills, [row])
    return task(id, {
      parentId: 'parent',
      reuseSkill: true,
      omitSkill: 'route',
      comparisons: [row],
      skills,
      contrasts: [{ candidate: 1, report }],
    })
  }
  const first = replay('first', pair('ablation', false))
  const one = rankDiscoveries(hits, current, [first])
  assert.equal(one[0].id, 'a')
  assert.match(one[0].feedback!, /无法判断稳定性/)
  const tie = pair('ablation', false)
  tie.candidate = tie.original
  tie.candidateVerdict = tie.originalVerdict
  const varied = rankDiscoveries(hits, current, [first, replay('second', tie)])
  assert.deepEqual(
    varied.map((c) => c.id),
    hits.map((c) => c.id),
  )
  assert.match(varied[1].feedback!, /一方通过 1 次.*双方结果相同 1 次.*波动/)
  const disputed = pair('ablation', false)
  disputed.originalVerdict = disputed.candidateVerdict
  const conflict = rankDiscoveries(hits, current, [first, replay('second', disputed)])
  assert.deepEqual(
    conflict.map((c) => c.id),
    hits.map((c) => c.id),
  )
  assert.match(conflict[1].feedback!, /评分有冲突/)
  assert.doesNotMatch(conflict[1].feedback!, /通过|波动|PRIVATE/)
  const hidden = replay('second', { ...disputed, kind: 'validation' })
  assert.deepEqual(rankDiscoveries(hits, current, [first, hidden]), one)
  const questioned = replay('second', { ...disputed, review: { status: 'overlap', reason: 'PRIVATE' } })
  assert.deepEqual(rankDiscoveries(hits, current, [first, questioned]), one)
})

test('provider activity stays project-local and never overrides source order', () => {
  const current = task('now', { stage: 'designing' })
  const used = task('used', {
    active: true,
    discoveries: [receipt('used'), receipt('used')],
    skills: [skill('used')],
  })
  const other = task('other', { projectId: 'different' })
  recordSearch(other, { candidates: [], providers: [{ provider: 'clawhub', count: 2 }] })
  recordSearch(current, {
    candidates: [],
    providers: [
      { provider: 'skillsmp', count: 0, error: 'failed' },
      { provider: 'marketplace', count: 1, error: 'partial' },
    ],
  })
  const { order, stats } = sourceOrder(['skillsmp', 'clawhub', 'marketplace', 'github'], current, [
    other,
    used,
  ])
  assert.deepEqual(order, ['skillsmp', 'clawhub', 'marketplace', 'github'])
  assert.equal(stats.get('github')?.activeVersions, 1)
  assert.equal(stats.get('clawhub')?.searches, 0)
  assert.deepEqual(stats.get('marketplace'), { searches: 1, withResults: 1, failures: 1, activeVersions: 0 })
  assert.doesNotMatch(JSON.stringify(current.pluginSearches), /failed|partial/)
})
