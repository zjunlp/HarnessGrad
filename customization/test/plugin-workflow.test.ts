import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Harness, Run, StartRequest } from '../contract.ts'
import type { AnswerAdapter } from '../src/answer-adapters.ts'
import { grade } from '../src/checks.ts'
import { componentDigest } from '../src/components.ts'
import { designTool } from '../src/designer.ts'
import { HARNESSES, harnessName } from '../src/harness.ts'
import { receipts } from '../src/registry-manifest.ts'
import { Registry } from '../src/registry-store.ts'
import { Records, terminal } from '../src/records.ts'
import { dispatchTool } from '../src/session-tools.ts'
import { Workflow, type Engines } from '../src/workflow.ts'

const table = 'home H5\npickup P4\n'
const layout = '{ticket}|{code}'
const policy =
  'Use .agents/skills/routing-table/references/table.md to look up the tier code. ' +
  'Fill .agents/skills/routing-layout/assets/layout.txt with the ticket and code.'
const author = [
  {
    kind: 'instruction',
    name: 'routing-policy',
    description: 'Route all parcels',
    summary: 'Apply parcel routing',
    body: policy,
    requires: [{ name: 'routing-table' }, { name: 'routing-layout' }],
  },
  {
    kind: 'reference',
    name: 'routing-table',
    description: 'Parcel tier codes',
    summary: 'Map tiers to codes',
    body: 'Find the row for the requested tier.',
    entry: 'references/table.md',
    files: { 'references/table.md': table },
  },
  {
    kind: 'template',
    name: 'routing-layout',
    description: 'Parcel label',
    summary: 'Format the shipment label',
    body: 'Replace both placeholders in the label.',
    entry: 'assets/layout.txt',
    files: { 'assets/layout.txt': layout },
  },
]

const verify: AnswerAdapter['verify'] = async ({ project, names }) => {
  const rules = join(project, 'AGENTS.md')
  if (names?.includes('routing-policy')) assert.ok((await readFile(rules, 'utf8')).includes(policy))
  else await assert.rejects(access(rules), { code: 'ENOENT' })
  const root = join(project, '.agents/skills')
  assert.equal(await readFile(join(root, 'routing-table/references/table.md'), 'utf8'), table)
  assert.equal(await readFile(join(root, 'routing-layout/assets/layout.txt'), 'utf8'), layout)
}
verify.verifyRemoved = async ({ project }) => {
  await assert.rejects(access(join(project, 'AGENTS.md')), { code: 'ENOENT' })
}

function checkDelivery(run: Run, archive: Uint8Array) {
  assert.equal(run.delivery?.install, 'pass')
  assert.equal(run.delivery?.remove, 'pass')
  const zip = unzipSync(archive)
  const files = Object.fromEntries(Object.entries(zip).map(([path, data]) => [path, strFromU8(data)]))
  assert.doesNotMatch(Object.values(files).join('\n'), /HOLD-|PUBLIC-|offline-fixture-key|method-probe/)
  const manifest = JSON.parse(files['manifest.json'])
  assert.equal(manifest.harness, run.harness)
  assert.equal(receipts(files['manifest.json']).size, run.skills!.length)
  assert.ok(files['README.md'].includes(harnessName(manifest.harness)))
  assert.equal(manifest.harnessVersion, manifest.harness + '-test')
  assert.equal(manifest.components.length, run.skills!.length)
  for (const [i, skill] of run.skills!.entries()) {
    const component = manifest.components[i]
    assert.equal(component.name, skill.name)
    assert.equal(component.path, 'skills/' + skill.name)
    assert.deepEqual(component.files, ['SKILL.md', ...Object.keys(skill.files ?? {}).sort()])
    assert.equal(component.kind, skill.kind)
    assert.equal(component.entry, skill.entry)
    assert.equal(component.sha256, componentDigest(skill))
    assert.deepEqual(component.requires, skill.requires)
    const path = 'skills/' + skill.name + '/'
    assert.equal(files[path + 'SKILL.md'], skill.markdown)
    if (skill.entry) assert.equal(files[path + skill.entry], skill.files![skill.entry])
  }
  if (run.omitSkill) {
    assert.equal(files['AGENTS.md'], undefined)
    assert.equal(files['skills/routing-policy/SKILL.md'], undefined)
  } else {
    assert.ok(files['AGENTS.md'].includes(policy))
    assert.doesNotMatch(files['AGENTS.md'], /description:|---/)
    assert.equal(run.delivery?.smoke, 'pass')
    assert.equal(run.delivery?.trial?.check.prompt, run.trial)
    assert.equal(run.decision, 'no_selection')
  }
}

function scores(run: Run) {
  return run.comparisons?.map((c) => [
    c.kind,
    c.check.prompt,
    c.originalVerdict?.status,
    c.candidateVerdict?.status,
  ])
}

test(
  'project instructions, references and templates survive evaluation, cross-harness reuse and removal',
  { timeout: 15000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hg-plugin-workflow-'))
    const env = process.env
    process.env = {
      ...env,
      HG_CUSTOMIZATION_DIR: dir,
      HG_CUSTOMIZATION_PROJECT_LIBRARY: join(dir, 'shared'),
      HG_CUSTOMIZATION_CATALOG_DIR: dir,
      HG_CUSTOMIZATION_RESEARCH: 'off',
    }
    await writeFile(join(dir, 'index.json'), '[]')
    const records = new Records(join(dir, 'customization.sqlite'))
    const registry = new Registry()
    const source = 'offline'
    const skill = {
      name: 'audit', summary: 'Check audit',
      markdown: '---\nname: audit\ndescription: Check records\n---\n\nCheck audit.\n',
    }
    const [key] = registry.draft({ source, kind: 'local' }, [{ source, skill }])
    assert.ok(registry.change(key, 'published'))
    const id = registry.get(key)!.entry.id
    const model = { model: 'mock', apiKey: 'offline-fixture-key', baseUrl: 'https://fixture.invalid' }
    const goal = 'Map home to H5 and pickup to P4. Print ticket|code.'
    const trial = 'PUBLIC-07 home'
    const visible: string[] = []
    const answered: Record<Harness, string[]> = { codex: [], pi: [], opencode: [], 'deepseek-harness': [] }
    // Simulate the answering model from the actual supplied components, including those recovered from disk.
    function answer(harness: Harness): AnswerAdapter['answer'] {
      return async (input) => {
        const { prompt, skills = [] } = input
        assert.ok(!skills.some(s => s.origin?.id === id))
        assert.doesNotMatch(JSON.stringify(input), /(?:HOLD|PUBLIC)-\d+\||method-probe/)
        answered[harness].push(prompt)
        const [ticket, tier] = prompt.split(' ')
        const rule = skills.find((s) => s.kind === 'instruction')?.markdown.includes(policy)
        const data = skills.find((s) => s.kind === 'reference')?.files?.['references/table.md']
        const format = skills.find((s) => s.kind === 'template')?.files?.['assets/layout.txt']
        const code = data
          ?.split('\n')
          .find((row) => row.startsWith(tier + ' '))
          ?.split(' ')[1]
        const output =
          rule && code && format ? format.replace('{ticket}', ticket).replace('{code}', code) : 'unknown'
        return { output, skillRead: skills.length ? true : null }
      }
    }
    function adapter(harness: Harness): AnswerAdapter {
      const inspect: AnswerAdapter['verify'] = async (input) => {
        assert.equal(input.version, harness + '-test')
        await verify(input)
      }
      inspect.verifyRemoved = verify.verifyRemoved
      return { answer: answer(harness), verify: inspect }
    }
    let sessions = 0
    const engines: Engines = {
      designTool,
      session: async (session) => {
        sessions++
        const { context, instructions, tools } = session
        visible.push(JSON.stringify({ context, instructions, tools }))
        const call = async (name: string, args: Record<string, unknown> = {}) => {
          const { output } = await dispatchTool(session, { kind: 'tool', name, args })
          visible.push(output)
          return JSON.parse(output)
        }
        const method = await call('save_knowledge', {
          kind: 'method',
          title: 'Component review',
          body: 'method-probe checks the consistency of a proposed assembly.',
          basis: 'Fixture for the private design procedure.',
        })
        const [choice] = await call('list_plugins')
        assert.equal(choice.purpose, 'method')
        assert.equal(choice.select, 'apply_method')
        assert.equal(choice.components[0].id, method.id)
        assert.equal(choice.components[0].version, method.version)
        assert.doesNotMatch(JSON.stringify(choice), /method-probe/)
        assert.equal((await call(choice.select, { id: method.id, version: method.version })).ok, true)
        // An untested draft stays readable. Neither route into a new
        // combination may reuse a component withdrawn during this session.
        const draft = { test: false, reason: 'Review the audit rule.' }
        const selected = await call('propose_candidate', { ...draft, catalogIds: [id] })
        assert.equal(selected.candidate, 1)
        assert.ok(registry.change(key, 'withdrawn'))
        assert.ok(!JSON.stringify(await call('list_plugins')).includes(id))
        assert.deepEqual(await call('search_skills', { query: skill.name, includeHistory: true }), [])
        assert.match((await call('inspect_skill', { id })).error, /撤回/)
        const from = { candidate: 1, name: skill.name }
        assert.equal((await call('read_candidate', from)).markdown, skill.markdown)
        for (const reuse of [{ retain: [skill.name] }, { baseCandidate: 0, take: [from] }]) {
          const blocked = await call('propose_candidate', { ...draft, ...reuse, author })
          assert.match(blocked.error, /撤回/)
        }
        await call('prepare_trial')
        const result = await call('propose_candidate', {
          reason: 'Missing tier mapping and label format',
          hypothesis:{candidate:0,examples:[1],cause:'Missing tier mapping',prediction:'Return the matching tier label.'},
          author,
        })
        assert.equal(result.candidate, 2)
        await call('finish', { candidate: result.candidate, reason: 'Label matches the public example' })
        assert.ok(session.isDone())
      },
      designChecks: async () => assert.fail('Public case already specified'),
      createTask: async () => assert.fail('Acceptance case already specified'),
      reviewTask: async () => ({ status: 'accept', reason: 'checked' }),
      grade: (input) => grade(input, async () => assert.fail('Only exact comparisons expected')),
      actors: {
        codex: adapter('codex'), pi: adapter('pi'), opencode: adapter('opencode'),
        'deepseek-harness': adapter('deepseek-harness'),
      },
    }
    const flow = new Workflow(
      {
        planner: model,
        actor: model,
        status: {
          mode: 'offline',
          available: true,
          example: { goal, trial },
          planner: model.model,
          actor: model.model,
          harnesses: HARNESSES.map((id) => ({ id, versions: [id + '-test'] })),
        },
      },
      records,
      engines,
    )
    t.after(async () => {
      await flow.close()
      registry.close()
      records.close()
      process.env = env
      await rm(dir, { recursive: true, force: true })
    })

    async function completed(input: StartRequest) {
      const { id } = flow.start(input)
      const run = await new Promise<Run>((resolve) => {
        const off = records.watch(id, (row) => {
          if (terminal(row.stage)) {
            off()
            resolve(row)
          }
        })
      })
      assert.equal(run.stage, 'ready', run.error ?? visible.at(-1))
      assert.equal(run.harness, input.harness ?? 'codex')
      if (input.validation) assert.equal(records.userVerificationReport(run.id)?.status, 'passed')
      checkDelivery(run, records.archive(run.id)!)
      return run
    }
    const validation = { prompt: 'HOLD-09 pickup', expected: 'HOLD-09|P4', exact: true }
    const first = await completed({
      goal,
      trial,
      expected: 'PUBLIC-07|H5',
      exact: true,
      validation,
      validationPurpose: 'user_only',
      harness: 'codex',
    })
    assert.deepEqual(scores(first), [
      ['development', trial, 'fail', 'pass'],
    ])
    assert.deepEqual(
      first.skills!.map((s) => s.kind),
      ['instruction', 'reference', 'template'],
    )
    assert.deepEqual(
      first.skills![0].requires,
      first.skills!.slice(1).map((skill) => ({ name: skill.name, sha256: componentDigest(skill) })),
    )
    assert.deepEqual(
      answered.codex.filter((prompt) => prompt.startsWith('HOLD-')),
      [validation.prompt],
    )
    assert.ok(visible.some((item) => item.includes(trial)))
    assert.doesNotMatch(visible.join('\n'), /HOLD-/)

    const reuse = { goal, parentId: first.id, reuseSkill: true }
    // Separate holdouts keep one run's evidence out of the other's assessment.
    for (const [harness, ticket, holdout] of [
      ['pi', 'PUBLIC-08', 'HOLD-13'],
      ['opencode', 'PUBLIC-15', 'HOLD-21'],
      ['deepseek-harness', 'PUBLIC-16', 'HOLD-22'],
    ] as const) {
      const next = await completed({
        ...reuse,
        harness,
        trial: ticket + ' home',
        expected: ticket + '|H5',
        exact: true,
        validation: { prompt: holdout + ' pickup', expected: holdout + '|P4', exact: true },
        validationPurpose: 'user_only',
      })
      assert.deepEqual(next.skills, first.skills)
      assert.deepEqual(scores(next), [
        ['development', next.trial, 'fail', 'pass'],
        ['regression', trial, 'fail', 'pass'],
      ])
      assert.deepEqual(
        answered[harness].filter((prompt) => prompt.startsWith('HOLD-')),
        [holdout + ' pickup'],
      )
    }

    assert.throws(
      () => flow.start({ ...reuse, trial, omitSkill: 'routing-table' }),
      /routing-policy.*routing-table/,
    )
    assert.equal(records.list().length, 4)
    const reduced = await completed({ ...reuse, trial, omitSkill: 'routing-policy' })
    assert.deepEqual(reduced.skills, first.skills!.slice(1))
    assert.deepEqual(scores(reduced), [
      ['ablation', trial, 'pass', 'fail'],
    ])
    assert.equal(reduced.decision, 'no_selection')
    assert.equal(reduced.delivery?.trial, undefined)
    assert.deepEqual(records.get(first.id)?.skills, first.skills)
    assert.equal(sessions, 1)
  },
)
