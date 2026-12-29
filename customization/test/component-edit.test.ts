import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Skill } from '../contract.ts'
import { authorComponent } from '../src/designer-components.ts'
import { assembleComponents, componentDigest } from '../src/components.ts'
import { designTool } from '../src/designer.ts'
import { RunCatalog } from '../src/run-catalog.ts'

const model = { model: 'fixture', apiKey: 'fake-fixture-key', baseUrl: 'http://localhost' }
const reason = 'Restore the inclusive threshold.'
const origin = {
  id: 'remote-demo/filter@1.0.0',
  version: '1.0.0',
  license: 'MIT',
  author: 'team',
  source: 'https://example.org/filter',
}
const name = 'project-filter'
const before = 'raw > limit'
const after = 'raw >= limit'
const summary = 'Include equality.'
const path = 'scripts/screen.py'
const edit = { deriveFrom: origin.id, name, summary, changes: [{ path, before, after }] }
function fixture() {
  const skill: Skill = {
    name: 'filter',
    summary: 'Apply rule.',
    origin,
    markdown:
      '---\r\nname: "filter"\r\ndescription: Run threshold checks.\r\n---\r\n\r\nRun python3 .agents/skills/filter/scripts/screen.py.\r\n',
    files: {
      LICENSE: 'Unmodified license',
      [path]: 'def ok(raw, limit):\n    return raw > limit\n',
      'scripts/other.py': 'x = 1\n',
      'references/table.csv': 'code,rank\nA,1\n',
    },
    kind: 'tool',
    entry: path,
    runtime: { harness: 'pi' },
  }
  const runCatalog = new RunCatalog([], 'example', 'pi')
  runCatalog.add([skill])
  const previous: Skill[] = []
  const writer = designTool({ model, runCatalog, previous, examples: [] })
  // Exercise edits on script text independently of the designer's sandbox compilation.
  const revise = (value: Parameters<typeof authorComponent>[0]) =>
    authorComponent(value, new Map(previous.map((s) => [s.name, s])), runCatalog.read)
  return { skill, runCatalog, writer, previous, revise }
}

test('a derived edit preserves immutable upstream, notices, neighboring files and subsequent lineage', () => {
  const { skill, runCatalog, revise, previous } = fixture()
  const first = revise(edit)
  assert.equal(first.name, name)
  assert.deepEqual(first.derivedFrom, origin)
  assert.equal(first.origin, undefined)
  assert.equal(first.history![0].sha256, componentDigest(skill))
  assert.deepEqual(first.runtime, skill.runtime)
  assert.equal(first.entry, path)
  assert.deepEqual(first.files as Record<string, string>, {
    ...skill.files,
    [path]: skill.files![path].replace(before, after),
  })
  assert.match(first.markdown, /\.agents\/skills\/project-filter\/scripts\/screen\.py/)
  assert.deepEqual(runCatalog.read(origin.id), skill)
  previous.push(first)
  const second = revise({
    name,
    summary,
    changes: [
      { path: 'SKILL.md', before: 'Run python3', after: 'From the project root run python3' },
      { path: 'references/table.csv', before: 'A,1', after: 'A,2' },
    ],
  })
  assert.equal(second.history?.length, 2)
  assert.equal(second.history![1].sha256, componentDigest(first))
  assert.deepEqual(second.derivedFrom, origin)
  assert.equal(second.files![path], first.files![path])
  assert.equal(first.files!['references/table.csv'], 'code,rank\nA,1\n')
  assert.match(second.markdown, /From the project root/)
  assert.throws(() => revise({ ...edit, deriveFrom: undefined }), /原文/)
})

test('an edit cannot overwrite the original, metadata, another component or readonly code', async () => {
  const { skill, writer, runCatalog } = fixture()
  await assert.rejects(writer.parse({ reason, author: [{ ...edit, name: 'filter' }] }), /新名称/)
  for (const [change, error] of [
    [{ path: 'SKILL.md', before: 'name: "filter"', after: 'name: "other"' }, /原文/],
    [{ path: 'LICENSE', before: 'Unmodified', after: 'New' }, /许可/],
    [{ path: 'scripts/not-here.py', before, after }, /只可编辑/],
    [{ path: '../scripts/screen.py', before, after }, /路径/],
    [{ path, before: 'raw', after: 'score' }, /多处/],
    [{ path, before, after: 'fake-fixture-key' }, /无效字段或内容/],
  ] as const)
    await assert.rejects(writer.parse({ reason, author: [{ ...edit, changes: [change] }] }), error)
  assert.deepEqual(runCatalog.read(origin.id), skill)
})

test(
  'the designer compiles edited Python tools in isolation and identifies syntax errors',
  {
    skip: !(process.env.HG_BWRAP_BIN || process.env.HG_CODEX_BIN) && 'Set HG_BWRAP_BIN or HG_CODEX_BIN for Bubblewrap',
  },
  async () => {
    const { writer, skill } = fixture()
    const result = await writer.parse({ reason, author: [edit] })
    assert.equal(result.skills[0].files![path], skill.files![path].replace(before, after))
    const invalid = { ...edit, changes: [{ path, before, after: 'raw ))' }] }
    await assert.rejects(writer.parse({ reason, author: [invalid] }), /project-filter\/scripts\/screen\.py 第 2 行/)
  },
)

test('multi-part edits address the same initial file and reject ambiguous, stale or copied answers', async () => {
  const skill: Skill = {
    name,
    summary,
    markdown: '---\nname: project-filter\ndescription: Checks.\n---\nLow to mid, mid to high.\n',
  }
  const writer = designTool({
    model,
    previous: [skill],
    examples: [
      {
        prompt: 'Classify record 512',
        label: 'sample',
        purpose: 'trial',
        expected: 'private row 59',
        match: 'exact',
      },
    ],
    catalog: [],
  })
  const apply = (changes: string[][]) =>
    writer.parse({
      reason,
      author: [
        {
          name,
          summary,
          changes: changes.map(([before, after]) => ({ path: 'SKILL.md', before, after })),
        },
      ],
    })
  const r = await apply([
    ['Low', 'high'],
    ['high', '$& high'],
  ])
  assert.match(r.skills[0].markdown, /high to mid, mid to \$& high/)
  await assert.rejects(apply([['mid', 'low']]), /多处/)
  await assert.rejects(
    apply([
      ['Low', 'high'],
      ['Low to mid', 'high'],
    ]),
    /重叠/,
  )
  // lexical overlap and ordinary prose/tags are not blocked;
  // real credentials are still rejected.
  await assert.rejects(apply([['Low', 'sk-live-secret1234567890']]), /无效字段或内容/)
  assert.match(skill.markdown, /Low to mid, mid to high/)
})

test('adding a helper call can declare a new dependency in the same localized revision', () => {
  const { revise, runCatalog, previous } = fixture()
  const markdown = '---\nname: manual\ndescription: Check the report.\n---\nRead rules.\n'
  previous.push({ name: 'manual', kind: 'instruction', summary, markdown })
  const update = {
    name: 'manual',
    summary,
    changes: [
      {
        path: 'SKILL.md',
        before: 'Read rules.',
        after: 'Run python3 .agents/skills/filter/scripts/screen.py.',
      },
    ],
  }
  const helper = runCatalog.read(origin.id)
  const assemble = (manual: Skill) => assembleComponents([manual, helper], runCatalog.harness)
  assert.throws(() => assemble(revise(update)), /requires/)
  const [manual] = assemble(revise({ ...update, requires: [{ name: 'filter' }] }))
  assert.deepEqual(manual.requires, [{ name: 'filter', sha256: componentDigest(helper) }])
  assert.equal(previous[0].requires, undefined)
  assert.equal(previous[0].markdown, markdown)
})
