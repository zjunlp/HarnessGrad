import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Attempt, Comparison, Component } from '../contract.ts'
import { assembleComponents } from '../src/components.ts'
import { makeVariant, contrastReport, componentChanges, observedChange } from '../src/contrast.ts'
import { modelJSON } from '../src/planner-data.ts'
import { pluginPlan, projectPlugin, packageChoices } from '../src/plugins.ts'

function part(name: string, extra: Partial<Component> = {}): Component {
  return {
    name,
    summary: name,
    markdown: '---\nname: ' + name + '\ndescription: Test procedure\n---\nUse the routing labels.\n',
    ...extra,
  }
}

test('one authored plugin groups components, identifies host resources and rejects split versions', () => {
  const plugin = projectPlugin('order-routing', '2.0.0')
  const tools = [
    part('rules', { kind: 'instruction', plugin }),
    part('route', { plugin, requires: [{ name: 'rules' }] }),
  ]
  const [deployment] = pluginPlan(assembleComponents(tools, 'pi'), 'pi')
  assert.deepEqual(
    deployment.components.map((x) => [x.name, x.nativeFile, x.requires]),
    [
      ['rules', 'AGENTS.md', []],
      ['route', undefined, ['rules']],
    ],
  )
  assert.equal(deployment.harness, 'pi')
  assert.throws(
    () => assembleComponents([tools[0], { ...tools[1], plugin: { ...plugin, version: '1.0.0' } }], 'pi'),
    /混用/,
  )
  assert.throws(() => projectPlugin('other/name', '1.0.0'))
})

test('same plugin name and version from different feeds stay separate; a duplicate target has no group shortcut', () => {
  const plugin = projectPlugin('daily-routing', '2.0.0')
  const first = {
    name: 'audit',
    version: '1',
    id: 'alpha/audit@1',
    description: 'Daily audit',
    catalogGroup: 'one',
    plugin,
  }
  const second = { ...first, name: 'notes', id: 'beta/notes@1', catalogGroup: 'two' }
  assert.equal(packageChoices([first, second]).size, 2)
  assert.equal(packageChoices([first, { ...first, id: 'gamma/audit@1' }]).size, 0)
})

test('replace a consumer and remove its former dependency in one comparison', () => {
  const base = assembleComponents(
    [part('routing', { requires: [{ name: 'codes' }] }), part('codes')],
    'codex',
  )
  const replacement = part('routing', { origin: { id: 'other/routing@2', version: '2' } })
  const next = makeVariant(
    base,
    { remove: ['codes'], replace: [{ name: 'routing', catalogId: replacement.origin!.id }] },
    'codex',
    undefined,
    () => replacement,
  )
  assert.deepEqual(next.skills, [replacement])
})

test('a variant can replace one exact version and remove several others without editing the original', () => {
  const base = [part('route'), part('audit'), part('notes')]
  const one = structuredClone(base)
  const alt = part('route', { origin: { id: 'routing/route@2', version: '2' } })
  const replace = [{ name: 'route', catalogId: alt.origin!.id }]
  let reads = 0
  const load = (id: string, project?: string) => {
    reads++
    assert.equal(project, 'alpha')
    assert.equal(id, alt.origin?.id)
    return alt
  }
  const changed = makeVariant(base, { remove: ['audit', 'notes'], replace }, 'codex', 'alpha', load)
  assert.deepEqual(base, one)
  assert.equal(reads, 1)
  assert.deepEqual(changed.skills, [alt])
  assert.deepEqual(
    componentChanges(base, changed.skills).map((c) => c.action),
    ['replace', 'remove', 'remove'],
  )
  assert.throws(() => makeVariant(base, { remove: ['route'], replace }, 'codex', 'alpha', load), /一次/)
  assert.throws(() => makeVariant([alt], { replace }, 'codex', 'alpha', load), /已安装/)
  assert.throws(
    () => makeVariant(base, { replace }, 'codex', 'alpha', () => ({ ...alt, name: 'other' })),
    /同名/,
  )
  assert.throws(
    () => makeVariant(base, { replace }, 'codex', 'alpha', () => ({ ...alt, kind: 'instruction' })),
    /同类型/,
  )
  assert.throws(() => makeVariant(base, { remove: ['route', 'audit', 'notes'] }, 'codex'), /没有可试用/)
})

test('replacements cannot implicitly change a pinned provider or ignore the selected harness', () => {
  const base = assembleComponents(
    [part('route', { requires: [{ name: 'lookup' }] }), part('lookup')],
    'codex',
  )
  const changed = part('lookup', { origin: { id: 'new/lookup@2', version: '2' } })
  changed.markdown += 'New meaning.\n'
  const variant = { replace: [{ name: 'lookup', catalogId: changed.origin!.id }] }
  assert.throws(() => makeVariant(base, variant, 'codex', undefined, () => changed), /版本与本次内容冲突/)
  assert.throws(
    () => makeVariant(base, variant, 'codex', undefined, () => ({ ...changed, runtime: { harness: 'pi' } })),
    /当前底座/,
  )
  assert.throws(() => makeVariant(base, { remove: ['lookup'] }, 'codex'), /缺少必需/)
})

test('reports match the exact same case and count direct tool invocation separately from correctness', () => {
  const make = (prompt: string): Comparison => ({
    kind: 'development', publicCase: publicRef(),
    source: 'agent',
    check: { prompt, label: 'same', purpose: 'priority', match: 'exact', expected: 'yes' },
    candidate: { output: 'no', skillRead: true, durationMs: 7, skillReads: ['other'] },
    candidateVerdict: { status: 'fail', reason: 'wrong' },
  })
  const passed = make('priority yes')
  passed.candidate = {
    output: 'yes',
    skillRead: true,
    durationMs: 3,
    executions: [{ kind: 'mcp', component: 'rule', entry: 'server', status: 'succeeded' }],
  }
  passed.candidateVerdict = { status: 'pass', reason: 'ok' }
  passed.executionIds = { candidate: 'earlier-execution' }
  passed.candidateVerdict.binding = {
    side: 'candidate', executionId: 'earlier-execution', answerSha256: 'answer', observations: [], integrity: 'verified',
  }
  const base = [part('other'), part('rule', { kind: 'mcp' })]
  const first: Attempt = { skills: base, reason: 'first', changes: [], comparisons: [passed] }
  const report = contrastReport(1, base, [base[0]], [make('priority no'), make('priority yes')], first)
  assert.deepEqual(
    report.checks.map((c) => c.outcome),
    ['unresolved', 'loss'],
  )
  assert.deepEqual(report.checks[1].before, ['rule'])
  assert.deepEqual(report.checks[1].after, [])
  assert.equal(report.checks[1].beforeMs, 3)
  assert.equal(report.checks[1].afterMs, 7)

  const reused = { sourceRunId: 'old', executionId: 'old-control', reusedAt: 5, conditions: { inputDigest: 'same' } }
  const trial = make('priority yes')
  trial.reusedExecutions = { original: reused }
  assert.equal(contrastReport(1, base, [], [trial], first).checks[0].outcome, 'loss')
  assert.equal(passed.candidateVerdict.binding.side, 'candidate')
  const wrong = structuredClone(first)
  wrong.comparisons![0].candidateVerdict!.binding!.side = 'original'
  assert.equal(contrastReport(1, base, [], [trial], wrong).checks[0].outcome, 'unresolved')
  const inconsistent = structuredClone(first)
  const earlierAnswer = inconsistent.comparisons![0]
  earlierAnswer.repetitions = [{
    ...earlierAnswer, executionIds: { candidate: 'repeat' },
    candidateVerdict: { status: 'fail', reason: 'contradictory grade' },
  }]
  assert.equal(contrastReport(1, base, [], [trial], inconsistent).checks[0].outcome, 'unresolved')
  trial.repetitions = [{ ...trial, candidate: undefined, candidateVerdict: undefined,
    original: passed.candidate, originalVerdict: { status: 'fail', reason: 'unrelated baseline' } }]
  assert.equal(contrastReport(1, base, [], [trial], first).checks[0].outcome, 'loss')
  const reusedControl = { ...first, comparisons: [{ ...passed, reusedExecutions: { candidate: reused } }] }
  assert.equal(contrastReport(1, base, [], [make('priority yes')], reusedControl).checks[0].outcome, 'unresolved')

  const publicCase = { id: 'new', example: 3, revision: 1 }
  const next = { ...make('priority yes'), publicCase }
  const earlier = { ...passed, publicCase: { ...publicCase, id: 'old' } }
  const bare = contrastReport(1, base, [], [next], { ...first, comparisons: [earlier] })
  assert.equal(bare.checks[0].example, 3)
  assert.equal(bare.checks[0].outcome, 'unresolved')
  assert.equal(contrastReport(0, base, [], [next]).checks[0].example, 3)
})

test('distinguishes loading, reading, failed calls and inconsistent scoring on identical text', () => {
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(),
    source: 'agent',
    check: { prompt: 'Route', label: 'Route', purpose: 'priority', match: 'exact', expected: 'Q' },
    original: { output: 'Q', durationMs: 1, skillRead: null },
    originalVerdict: { status: 'fail', reason: 'conflicting old review' },
    candidate: {
      output: 'Q',
      skillRead: true,
      durationMs: 2,
      skillReads: ['rules', 'helper', 'server', 'unrelated'],
      executions: [
        { kind: 'python', component: 'helper', entry: 'lookup', status: 'failed' },
        { kind: 'python', component: 'helper', entry: 'lookup', status: 'failed' },
        { kind: 'mcp', component: 'server', entry: 'lookup', status: 'succeeded' },
        { kind: 'mcp', component: 'server', entry: 'lookup', status: 'unknown' },
      ],
    },
    candidateVerdict: { status: 'pass', reason: 'ok' },
  }
  const items = [part('rules', { kind: 'instruction' }), part('helper'), part('server', { kind: 'mcp' })]
  const report = () => contrastReport(0, [], items, [row]).checks[0]
  const check = report()
  assert.equal(check.outcome, 'unresolved')
  assert.equal(check.scoringConflict, true)
  assert.deepEqual(check.observations?.after, [
    { name: 'rules', access: 'loaded' },
    { name: 'helper', access: 'read', calls: { failed: 2 } },
    { name: 'server', calls: { succeeded: 1, unknown: 1 } },
  ])
  row.check.fileTask = { inputs: {}, outputs: { 'code.txt': 'Q' } }
  assert.equal(report().outcome, 'gain')
})

test('propagating a provider pin does not credit loaded consumers or unchanged sibling scripts', () => {
  const install = (change: string) => assembleComponents([
    part('policy', { kind: 'instruction', requires: [{ name: 'routing' }] }),
    part('routing', { requires: [{ name: 'helper' }] }),
    part('helper', { files: { 'scripts/update.py': change, 'scripts/stable.py': 'print(1)' } }),
  ], 'codex')
  const before = install('print(2)'), after = install('print(3)')
  assert.notEqual(before[0].requires![0].sha256, after[0].requires![0].sha256)
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(), source: 'agent',
    check: { prompt: 'Route', label: 'Route', purpose: 'priority', match: 'exact', expected: 'Q' },
    candidate: {
      output: 'Q', skillRead: true, durationMs: 1, skillReads: ['policy', 'routing', 'helper'],
      executions: [{ kind: 'python', component: 'helper', entry: 'scripts/stable.py', status: 'succeeded' }],
    },
  }
  const report = () => contrastReport(1, before, after, [row])
  assert.equal(report().scope, 'single')
  assert.deepEqual(report().changes.map(c => c.name), ['helper'])
  assert.deepEqual(report().checks[0].observations?.after, [])
  row.candidate!.executions![0].entry = 'scripts/update.py'
  assert.deepEqual(report().checks[0].observations?.after, [{ name: 'helper', calls: { succeeded: 1 } }])
})

test('MCP use requires a successful native call, even when the server script ran directly', () => {
  const services = [part('server', { kind: 'mcp' })]
  const changed = new Set(['server'])
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(),
    source: 'agent',
    check: { prompt: 'Route', label: 'Route', purpose: 'priority', match: 'exact', expected: 'Q' },
    candidate: {
      output: 'Q', durationMs: 2, skillRead: true, skillReads: ['server'],
      executions: [
        { kind: 'python', component: 'server', entry: 'scripts/server.py', status: 'succeeded' },
        { kind: 'mcp', component: 'server', entry: 'run', status: 'failed' },
      ],
    },
  }
  const observed = () => observedChange(row, [], services, changed)
  assert.equal(observed(), false)
  assert.deepEqual(contrastReport(0, [], services, [row]).checks[0].observations?.after, [
    { name: 'server', calls: { failed: 1 } },
  ])
  row.candidate!.executions!.push({ kind: 'mcp', component: 'server', entry: 'run', status: 'succeeded' })
  assert.equal(observed(), true)
})

test('reading tool instructions and running a helper do not establish a call to the exported entry', () => {
  const tool = part('convert', { kind: 'tool', entry: 'scripts/main.py' })
  const row: Comparison = {
    kind: 'development', publicCase: publicRef(), source: 'agent',
    check: { prompt: 'Convert', label: 'Convert', purpose: 'format', match: 'exact', expected: 'Q' },
    candidate: {
      output: 'Q', durationMs: 1, skillRead: true, skillReads: [tool.name],
      executions: [{ component: tool.name, kind: 'python', entry: 'scripts/helper.py', status: 'succeeded' }],
    },
  }
  const observed = () => observedChange(row, [], [tool], new Set([tool.name]))
  assert.equal(observed(), false)
  assert.equal(contrastReport(0, [], [tool], [row]).checks[0].observations?.after[0].access, 'read')
  row.candidate!.executions![0].entry = tool.entry!
  assert.equal(observed(), true)
})

test('binary case and answer bodies stay out of model prompts and tool responses, even on resume', () => {
  const body = Buffer.from([0, 1, 2, 3, 4]).toString('base64')
  const sample = {
    check: {
      fileTask: {
        inputs: { a: body, name: 'alpha' },
        outputs: { b: body },
        encodings: { a: 'base64', b: 'base64' },
      },
    },
    candidate: { artifacts: { b: body }, artifactEncodings: { b: 'base64' } },
  }
  const prompt = modelJSON({ resume: [sample] })
  assert.ok(!prompt.includes(body))
  const [row] = JSON.parse(prompt).resume
  for (const info of [row.check.fileTask.inputs.a, row.check.fileTask.outputs.b, row.candidate.artifacts.b])
    assert.deepEqual(info, { binary: true, bytes: 5, contentOmitted: true })
  assert.equal(row.check.fileTask.inputs.name, 'alpha')
  assert.equal(sample.check.fileTask.inputs.a, body)
})
