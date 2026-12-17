import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { design, designTool, type DesignerInput } from '../src/designer.ts'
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

const input: DesignerInput = {
  goal: '按青岚书店 R8 规则给工单分流，按原顺序每行只输出工单号和分流码。',
  reference: '补寄为 E4，自取为 L2，需复核的优先改用 Z9，其他情况待确认。',
  check: {
    label: '客服分流', purpose: '检查复核优先及编号保留', match: 'exact',
    prompt: '青岚书店，按 R8 分流。\n0042 补寄\n0075 自取，需复核', expected: '0042 E4\n0075 Z9',
  },
  original: { output: '42 未知\n75 未知', skillRead: null, durationMs: 32 },
  verdict: { status: 'fail', reason: '代码未知且遗漏前导零。' },
  model: { model: 'test', apiKey: 'never-share-this-key', baseUrl: 'https://example.invalid' },
  signal: new AbortController().signal,
}
const routing = {
  name: 'bookshop-r8',
  description: '青岚书店按 R8 分流客服工单时使用。',
  body: '# R8 分流\n\n先查需复核，命中即用 Z9。其余补寄用 E4、自取用 L2，未匹配写待确认。保留编号和顺序。',
  summary: '加入店内代码并优先判断需复核。',
}
const candidate = { action: 'candidate', reason: '原版不知道青岚书店的代码，需补充分流规则。' }
const libraryId = 'harnessgrad/ordered-routing@1.0.0'

test('the design prompt, catalog and retention choices follow the current answering harness', async () => {
  const service = readSkill('harnessgrad/utc-normalizer@1.1.0')
  const locked = { ...service, name: 'locked', runtime: { harness: 'codex' as const } }
  for (const harness of ['opencode', 'pi'] as const) {
    const result = await design({ ...input, harness, previous: [service, locked] }, async (request) => {
      const context = JSON.parse(JSON.stringify(request.context))
      assert.equal(context.harness, harness)
      assert.ok(request.instructions.includes(harness === 'opencode' ? 'OpenCode' : 'Pi'))
      assert.equal(context.available.length, 1)
      assert.equal(context.available[0].name, service.name)
      assert.match(request.instructions, /mcp.*handler/)
      assert.ok(JSON.stringify(request.tool).includes(service.origin!.id))
      return { ...candidate, retain: [service.name] }
    })
    assert.deepEqual(result.skills, [service])
  }
})

test('the main agent submits and revises complete bundles through one fixed tool', async () => {
  const state: Parameters<typeof designTool>[0] = { model: input.model, previous: [], examples: [input.check] }
  const tool = designTool(state)
  assert.equal(tool.name, 'propose_candidate')
  assert.deepEqual(tool.parameters.required, ['reason'])
  const fields = tool.parameters.properties as Record<string, { items: object; enum: string[] }>
  assert.deepEqual(fields.action.enum, ['candidate'])
  assert.deepEqual(fields.retain.items, { type: 'string' })
  assert.ok(!('maxItems' in fields.retain))
  assert.ok(!JSON.stringify(tool).includes(input.model.apiKey))
  const first = await tool.parse({
    reason: candidate.reason,
    catalogIds: [libraryId],
    author: [routing, { ...routing, name: 'old-format' }],
  })
  assert.equal(first.action, 'candidate')
  assert.deepEqual(first.skills[0], readSkill(libraryId))
  state.previous = first.skills
  const revised = { ...routing, body: routing.body + ' 必须保留前导零。' }
  const second = await tool.parse({
    ...candidate, retain: ['ordered-routing'], author: [revised],
  })
  assert.deepEqual(second.skills[0], first.skills[0])
  assert.ok(second.skills[1].markdown.includes(revised.body))
  assert.ok(!first.skills[1].markdown.includes(revised.body))
  assert.match(second.changes.join('\n'), /保留 .*ordered-routing.*\n更新 bookshop-r8.*\n移除 old-format/)
  state.previous = second.skills
  const third = await tool.parse({ ...candidate, retain: [routing.name] })
  assert.deepEqual(third.skills, [second.skills[1]])
  await assert.rejects(tool.parse({ ...candidate, retain: ['old-format'] }), /保留/)
})

test('direct proposals restrict actions, catalog selection and copying from every example', async () => {
  const extra = 'local/demo-skill@1.0.0'
  const tool = designTool({
    model: input.model, previous: [], selected: [libraryId, extra],
    examples: [input.check, { ...input.check, expected: '0100 Z9\n0401 L2' }],
  })
  const fields = tool.parameters.properties as Record<string, { items: { enum: string[] } }>
  const ids = fields.catalogIds.items.enum
  assert.equal(ids.filter(id => id === libraryId).length, 1)
  assert.ok(ids.includes(extra))
  for (const invalid of [
    { action: 'keep' }, { action: 'clarify' }, { question: 'test' }, { reason: '' },
    { reason: input.model.apiKey }, { files: {} }, { catalogIds: ['unknown'] },
    { author: [{ ...routing, body: '照抄 0100 Z9\n0401 L2' }] },
    { author: [{ ...routing, origin: { id: extra } }] },
  ]) {
    await assert.rejects(tool.parse({ ...candidate, author: [routing], ...invalid }))
  }
  await assert.rejects(tool.parse(candidate), /至少/)
})

test('public examples allow common output conventions but reject whole rows even without word separators', async () => {
  const scenario = {
    ...input,
    publicExamples: [
      { ...input.check, prompt: '查找书架甲', expected: 'Not found' },
      { ...input.check, prompt: '查找书架乙', expected: '缺货OUTOFSTOCK' },
    ],
  }
  const submit = (body: string) => design(scenario, async () => ({
    ...candidate, author: [{ ...routing, body }],
  }))
  await submit('When lookup fails always output Not found.')
  await submit('对缺货OUTOFSTOCK的记录单独分组。')
  for (const value of ['查找书架甲', '缺货OUTOFSTOCK', 'Not found']) {
    await assert.rejects(submit('### 查询记录\r\n' + value + '\r\n### 后续处理'), /样例原文/)
  }
})

test('templates and rules may use a fallback constant without copying a file task payload', async () => {
  const prompt = 'Fill the status report.'
  const check = {
    ...input.check, prompt, fileTask: {
      inputs: { 'items.csv': 'item\nSKU13\nSKU89\n' },
      outputs: { 'status.txt': 'Out-of-stock' },
    },
  }
  const tool = designTool({
    model: input.model, previous: [], examples: [check], rules: ['缺项时按示例输出英文回退提示'], catalog: [],
  })
  const submit = (source: string) => tool.parse({
    ...candidate, author: [{
      ...routing, kind: 'template', body: prompt, files: { 'assets/report.md': source },
    }],
  })
  await submit('{{item}}: Out-of-stock ({{warehouse}})')
  await assert.rejects(submit('Out-of-stock'), /样例原文/)
  await assert.rejects(submit('# Items\nitem\r\nSKU13\r\nSKU89\n# Status'), /样例原文/)
  await assert.rejects(submit('{{item}}: Out-of-stock ' + input.model.apiKey), /无效字段或内容/)
})

test('only development evidence reaches Pi, and the selected catalog package is kept intact', async () => {
  const secret = 'held-out-case'
  const privateInput = {
    ...input,
    validation: secret,
    check: { ...input.check, hidden: secret },
    original: {
      ...input.original,
      extra: secret,
      commands: [{ command: 'pwd', exitCode: 0, env: secret }],
      executions: [{ component: 'normalize', kind: 'mcp' as const, entry: secret, status: 'failed' as const }],
    },
    verdict: { ...input.verdict, evaluator: secret },
  }
  const usage: unknown[] = []
  const result = await design({ ...privateInput, onUsage: u => usage.push(u) }, async request => {
    const payload = JSON.stringify([request.context, request.instructions, request.tool])
    assert.ok(!payload.includes(input.model.apiKey) && !payload.includes(secret))
    assert.equal(request.tool.name, 'submit_design')
    assert.equal(request.tool.parameters.additionalProperties, false)
    const properties = request.tool.parameters.properties as Record<string, { items: { enum?: string[] } }>
    assert.ok(properties.catalogIds.items.enum?.includes(libraryId))
    const context = JSON.parse(JSON.stringify(request.context))
    assert.deepEqual(context.check, input.check)
    assert.equal(context.original.output, input.original.output)
    assert.deepEqual(context.original.executions, [{ component: 'normalize', kind: 'mcp', status: 'failed' }])
    assert.equal(context.verdict.status, 'fail')
    assert.equal(context.reference, input.reference)
    assert.ok(payload.includes(libraryId))
    request.onUsage?.({ input: 44, output: 7 })
    return { ...candidate, catalogIds: [libraryId], author: [routing] }
  })
  assert.deepEqual(usage, [{ input: 44, output: 7 }])
  const [base, own] = result.skills
  assert.deepEqual(base, readSkill(libraryId))
  assert.ok(base.files?.LICENSE)
  assert.ok(base.files?.['references/decision-table.md'])
  assert.deepEqual(own, {
    name: routing.name, summary: routing.summary,
    markdown: '---\nname: "bookshop-r8"\ndescription: "' + routing.description + '"\n---\n\n' + routing.body + '\n',
  })
  assert.equal(result.changes.length, 2)
  assert.ok(result.changes[0].includes(libraryId))
  assert.ok(result.changes[1].includes(routing.summary))
})

test('improvement keeps selected components, replaces by name and drops omitted skills without editing history', async () => {
  const previous = (await design(input, async () => ({
    ...candidate, catalogIds: [libraryId],
    author: [routing, { ...routing, name: 'legacy-output', summary: '旧格式' }],
  }))).skills
  const old = structuredClone(previous)
  const attempt = {
    skills: previous,
    answer: { output: '42 E4\n75 Z9', skillRead: true, skillReads: ['bookshop-r8'], durationMs: 20 },
    verdict: { status: 'fail' as const, reason: '编号未保留前导零。' },
  }
  const revised = { ...routing, body: routing.body + ' 工单号作为文本处理，保留前导零。', summary: '保留前导零。' }
  const result = await design({ ...input, attempt }, async ({ context }) => {
    const payload = JSON.parse(JSON.stringify(context))
    assert.equal(payload.attempt.answer.output, attempt.answer.output)
    assert.equal(payload.attempt.verdict.reason, attempt.verdict.reason)
    assert.deepEqual(payload.attempt.answer.skillReads, ['bookshop-r8'])
    assert.equal(payload.available[1].markdown, previous[1].markdown)
    return { ...candidate, retain: [previous[0].name], author: [revised] }
  })
  assert.deepEqual(previous, old)
  assert.deepEqual(result.skills.map(s => s.name), [previous[0].name, routing.name])
  assert.deepEqual(result.skills[0], old[0])
  assert.ok(result.skills[1].markdown.includes(revised.body))
  assert.match(result.changes.join('\n'), /保留 .*ordered-routing.*\n更新 bookshop-r8.*\n移除 legacy-output/)

  const reused = await design({
    ...input, previous, attempt: { ...attempt, skills: result.skills },
  }, async ({ tool }) => {
    const properties = tool.parameters.properties as Record<string, { items: { enum: string[] } }>
    assert.deepEqual(properties.retain.items.enum, previous.map(s => s.name))
    return { ...candidate, retain: ['bookshop-r8', 'legacy-output'] }
  })
  assert.deepEqual(reused.skills, [result.skills[1], previous[2]])
})

test('a supported keep or focused clarification never produces a candidate', async () => {
  const keep = { action: 'keep', reason: '原版已按优先级输出店内代码。' }
  const passing = {
    ...input, original: { ...input.original, output: input.check.expected },
    verdict: { status: 'pass' as const, reason: '逐字一致。' },
  }
  assert.deepEqual(await design(passing, async () => keep), { ...keep, skills: [], changes: [] })
  await assert.rejects(design(input, async () => keep), /不一致/)
  const clarify = { action: 'clarify', reason: '缺少代码表。', question: '青岚书店 R8 对应的分流码有哪些？' }
  assert.deepEqual(await design({ ...input, reference: undefined }, async () => clarify),
    { ...clarify, skills: [], changes: [] })
  await assert.rejects(design(input, async () => ({ ...clarify, question: ' ' })), /缺少/)
  await assert.rejects(design(input, async () => ({ ...clarify, author: [routing] })), /矛盾/)
})

test('an untrusted decision cannot inject arbitrary files, overwrite a catalog skill or copy a case', async () => {
  for (const author of [
    { ...routing, files: { 'scripts/test.sh': 'exit 0' } },
    { ...routing, origin: { id: libraryId, license: 'fake' } },
    { ...routing, name: readSkill(libraryId).name },
    { ...routing, name: '../unsafe' },
    { ...routing, body: '---\nname: fake\n---\nBad' },
    { ...routing, body: '照抄下面的结果。\n' + input.check.expected.replaceAll('\n', '\r\n') },
    { ...routing, body: '适用于 ' + input.check.prompt },
    { ...routing, summary: input.model.apiKey },
  ]) await assert.rejects(design(input, async () => ({ ...candidate, author: [author] })))
  await assert.rejects(design(input, async () => ({ ...candidate, retain: ['missing'] })), /保留/)
  await assert.rejects(design(input, async () => ({ ...candidate, catalogIds: ['unknown'] })), /目录/)
  await assert.rejects(design(input, async () => ({ ...candidate, author: [routing, routing] })), /重复/)
  await assert.rejects(design(input, async () => candidate), /至少/)
})

test('catalog helpers and licenses survive retention and cannot be replaced by authored files', async () => {
  const id = 'harnessgrad/ocean-water-level-qc@0.1.0'
  const { skills } = await design(input, async () => ({ ...candidate, catalogIds: [id] }))
  assert.ok(skills[0].files?.['scripts/inspect_levels.py'])
  const second = await design({ ...input, previous: skills }, async () => ({
    ...candidate, retain: [skills[0].name],
  }))
  assert.deepEqual(second.skills, [readSkill(id)])
  await assert.rejects(design({ ...input, previous: skills }, async () => ({
    ...candidate, author: [{
      ...routing, name: skills[0].name, body: '使用 scripts/inspect_levels.py',
      files: { 'scripts/inspect_levels.py': 'pass' },
    }],
  })), /不能覆盖目录技能/)
})

test('revision exposes editable script source and only the attachment names of catalog packages', async () => {
  const installed = readSkill('harnessgrad/ocean-water-level-qc@0.1.0')
  const [base] = (await design(input, async () => ({ ...candidate, author: [routing] }))).skills
  const files = { 'scripts/route.py': 'print("retired interface")\n' }
  const editable = { ...base, markdown: base.markdown + '使用 scripts/route.py。\n', files }
  const revised = await design({ ...input, previous: [installed, editable] }, async ({ context }) => {
    const { available } = JSON.parse(JSON.stringify(context))
    assert.ok(available[0].attachments.includes('scripts/inspect_levels.py'))
    assert.equal(available[0].files, undefined)
    assert.deepEqual(available[1].files, files)
    return { ...candidate, retain: [installed.name], author: [routing] }
  })
  assert.deepEqual(revised.skills, [installed, base])
  assert.match(revised.changes[1], /移除脚本 scripts\/route\.py/)
})

test('early and late cancellations cannot publish a decision', async () => {
  const controller = new AbortController()
  const abortable = { ...input, signal: controller.signal }
  await assert.rejects(design(abortable, async () => {
    controller.abort()
    return { ...candidate, author: [routing] }
  }), { name: 'AbortError' })
  await assert.rejects(design(abortable, async () => assert.fail()), { name: 'AbortError' })
})
