import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { designTool, publicExample } from '../src/designer.ts'
import { readSkill } from '../src/catalog.ts'

// Scope published entries to a fresh registry for each test process.
const library = await mkdtemp(join(tmpdir(), 'hg-design-test-'))
const saved = {
  HG_CUSTOMIZATION_DIR: process.env.HG_CUSTOMIZATION_DIR,
  HG_CUSTOMIZATION_CATALOG_DIR: process.env.HG_CUSTOMIZATION_CATALOG_DIR,
}
process.env.HG_CUSTOMIZATION_DIR = library
process.env.HG_CUSTOMIZATION_CATALOG_DIR = join(import.meta.dirname, '../examples/catalog')
after(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(library, { recursive: true, force: true })
})

const model = { model: 'test', apiKey: 'never-share-this-key', baseUrl: 'https://example.invalid' }
const check = {
  label: '客服分流',
  purpose: '检查复核优先及编号保留',
  match: 'exact' as const,
  prompt: '青岚书店，按 R8 分流。\n0042 补寄\n0075 自取，需复核',
  expected: '0042 E4\n0075 Z9',
}
const routing = {
  name: 'bookshop-r8',
  description: '青岚书店按 R8 分流客服工单时使用。',
  body: '# R8 分流\n\n先查需复核，命中即用 Z9。其余补寄用 E4、自取用 L2，未匹配写待确认。保留编号和顺序。',
  summary: '加入店内代码并优先判断需复核。',
}
const candidate = { action: 'candidate', reason: '原版不知道青岚书店的代码，需补充分流规则。' }
const libraryId = 'harnessgrad/ordered-routing@1.0.0'

test('the main agent submits and revises complete bundles through one fixed tool', async () => {
  const state: Parameters<typeof designTool>[0] = { model, previous: [], examples: [check] }
  const tool = designTool(state)
  assert.equal(tool.name, 'propose_candidate')
  assert.deepEqual(tool.parameters.required, ['reason'])
  const fields = tool.parameters.properties as Record<string, { items: object; enum: string[] }>
  assert.deepEqual(fields.action.enum, ['candidate'])
  assert.deepEqual(fields.retain.items, { type: 'string' })
  assert.ok(!('maxItems' in fields.retain))
  assert.ok(!JSON.stringify(tool).includes(model.apiKey))
  const first = await tool.parse({
    reason: candidate.reason,
    catalogIds: [libraryId],
    author: [routing, { ...routing, name: 'old-format' }],
  })
  assert.equal(first.action, 'candidate')
  assert.deepEqual(first.skills[0], readSkill(libraryId))
  assert.deepEqual(first.skills[1], {
    name: routing.name,
    summary: routing.summary,
    markdown: '---\nname: "bookshop-r8"\ndescription: "' + routing.description + '"\n---\n\n' + routing.body + '\n',
  })
  const previousSnapshot = structuredClone(first.skills)
  state.previous = first.skills
  const revised = { ...routing, body: routing.body + ' 必须保留前导零。' }
  const second = await tool.parse({
    ...candidate,
    retain: ['ordered-routing'],
    author: [revised],
  })
  assert.deepEqual(first.skills, previousSnapshot)
  assert.deepEqual(second.skills[0], first.skills[0])
  assert.ok(second.skills[1].markdown.includes(revised.body))
  assert.ok(!first.skills[1].markdown.includes(revised.body))
  assert.match(second.changes.join('\n'), /保留 .*ordered-routing.*\n更新 bookshop-r8.*\n移除 old-format/)
  state.previous = second.skills
  const third = await tool.parse({ ...candidate, retain: [routing.name] })
  assert.deepEqual(third.skills, [second.skills[1]])
  await assert.rejects(tool.parse({ ...candidate, retain: ['old-format'] }), /保留/)
})

test('retention and harness compatibility follow the current answering harness', async () => {
  const service = readSkill('harnessgrad/utc-normalizer@1.1.0')
  const locked = { ...service, name: 'locked', runtime: { harness: 'codex' as const } }
  for (const harness of ['opencode', 'pi'] as const) {
    const tool = designTool({ model, harness, previous: [service, locked], examples: [check] })
    const result = await tool.parse({ ...candidate, retain: [service.name] })
    assert.deepEqual(result.skills, [service])
    await assert.rejects(tool.parse({ ...candidate, retain: [locked.name] }), /底座|保留/)
  }
})

test('direct proposals restrict actions, catalog selection, forged origins, unsafe files and secrets', async () => {
  const extra = 'local/demo-skill@1.0.0'
  const tool = designTool({
    model,
    previous: [],
    selected: [libraryId, extra],
    examples: [check],
  })
  const fields = tool.parameters.properties as Record<string, { items: { enum: string[] } }>
  const ids = fields.catalogIds.items.enum
  assert.equal(ids.filter((id) => id === libraryId).length, 1)
  assert.ok(ids.includes(extra))
  for (const invalid of [
    { action: 'keep' },
    { action: 'clarify' },
    { question: 'test' },
    { reason: '' },
    { reason: model.apiKey },
    { files: {} },
    { catalogIds: ['unknown'] },
    { author: [{ ...routing, origin: { id: extra } }] },
    { author: [{ ...routing, files: { 'scripts/test.sh': 'exit 0' } }] },
    { catalogIds: [libraryId], author: [{ ...routing, name: readSkill(libraryId).name }] },
    { author: [{ ...routing, name: '../unsafe' }] },
    { author: [{ ...routing, body: '---\nname: fake\n---\nBad' }] },
    { author: [{ ...routing, summary: model.apiKey }] },
    { author: [routing, routing] },
  ]) {
    await assert.rejects(tool.parse({ ...candidate, author: [routing], ...invalid }))
  }
  await assert.rejects(tool.parse(candidate), /至少/)
})

test('authorized examples can be used in a proposal while the model key stays private', async () => {
  const fileCheck = {
    ...check,
    prompt: 'Fill the status report.',
    fileTask: {
      inputs: { 'items.csv': 'item\nSKU13\nSKU89\n' },
      outputs: { 'status.txt': 'Out-of-stock' },
    },
  }
  const tool = designTool({
    model,
    previous: [],
    examples: [check, fileCheck],
    rules: ['缺项时按示例输出英文回退提示'],
    catalog: [],
  })
  const accepted = await tool.parse({
    ...candidate,
    author: [
      { ...routing, body: routing.body + '\n示例说明：0042 E4\n0075 Z9' },
      {
        ...routing,
        name: 'report-template',
        kind: 'template',
        body: fileCheck.prompt,
        files: { 'assets/report.md': 'Out-of-stock' },
      },
    ],
  })
  assert.equal(accepted.skills.length, 2)
  await assert.rejects(
    tool.parse({
      ...candidate,
      author: [{ ...routing, kind: 'template', body: fileCheck.prompt, files: { 'assets/report.md': model.apiKey } }],
    }),
    /无效字段或内容/,
  )
})

test('catalog helpers and licenses survive retention and cannot be replaced by authored files', async () => {
  const id = 'harnessgrad/ocean-water-level-qc@0.1.0'
  const first = await designTool({ model, previous: [], examples: [check] }).parse({
    ...candidate,
    catalogIds: [id],
  })
  assert.ok(first.skills[0].files?.LICENSE)
  assert.ok(first.skills[0].files?.['scripts/inspect_levels.py'])
  const second = await designTool({ model, previous: first.skills, examples: [check] }).parse({
    ...candidate,
    retain: [first.skills[0].name],
  })
  assert.deepEqual(second.skills, [readSkill(id)])
  await assert.rejects(
    designTool({ model, previous: first.skills, examples: [check] }).parse({
      ...candidate,
      author: [
        {
          ...routing,
          name: first.skills[0].name,
          body: '使用 scripts/inspect_levels.py',
          files: { 'scripts/inspect_levels.py': 'pass' },
        },
      ],
    }),
    /不能覆盖目录/,
  )
  assert.deepEqual(first.skills, [readSkill(id)])
})

test('publicExample preserves only public check fields without leaking private extras', () => {
  const shaped = publicExample({
    ...check,
    hidden: 'secret-value',
  } as typeof check & { hidden: string })
  assert.deepEqual(shaped, {
    label: check.label,
    purpose: check.purpose,
    prompt: check.prompt,
    match: check.match,
    expected: check.expected,
  })
  assert.ok(!JSON.stringify(shaped).includes('secret-value'))
})
