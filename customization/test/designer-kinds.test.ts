import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Harness, Skill } from '../contract.ts'
import { analysisTool } from '../src/analysis-tool.ts'
import { componentDigest } from '../src/components.ts'
import { componentKinds } from '../src/component-contract.ts'
import { designTool } from '../src/designer.ts'
import { HARNESSES } from '../src/harness.ts'
import { projectInstructions } from '../src/project-instructions.ts'
import { Registry } from '../src/registry-store.ts'

const root = await mkdtemp(join(tmpdir(), 'hg-design-kinds-'))
const saved = new Map(
  ['HG_CUSTOMIZATION_DIR', 'HG_CUSTOMIZATION_CATALOG_DIR', 'HG_CUSTOMIZATION_PROJECT_LIBRARY'].map((k) => [
    k,
    process.env[k],
  ]),
)
process.env.HG_CUSTOMIZATION_DIR = root
delete process.env.HG_CUSTOMIZATION_CATALOG_DIR
delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
after(async () => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { force: true, recursive: true })
})

const reason = 'Use a reusable case policy and report template.'
const model = { model: 'fixture', baseUrl: 'https://example.invalid', apiKey: 'private-key-placeholder' }
const example = {
  label: 'case',
  prompt: 'Route client ticket 5002',
  expected: '5002 URGENT',
  match: 'exact' as const,
  purpose: 'Route a new case.',
}
const policy = {
  kind: 'instruction',
  name: 'case-policy',
  description: 'Keep customer identifiers intact.',
  body: 'Always preserve leading zeros.',
  summary: 'Preserve ticket identifiers.',
}
const data = {
  ...policy,
  kind: 'reference',
  name: 'case-table',
  body: 'Look up the applicable service class.',
  files: { 'references/rules.csv': 'priority,code\nhigh,U\nlow,Q\n' },
}
const layout = {
  ...policy,
  kind: 'template',
  name: 'case-layout',
  body: 'Fill the report after classification.',
  files: { 'assets/report.md': '## {{ticket}}\n\nClass {{code}}\n' },
}
const server = {
  ...policy,
  kind: 'mcp',
  name: 'text-cleaner',
  description: 'Normalize the input text.',
  handler:
    'def handle(text):\n    if not text:\n        raise ValueError("private diagnostic")\n    return {"clean": text.strip().upper()}\n',
}
const native = {
  skip:
    process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN
      ? false
      : 'Set HG_CODEX_BIN or HG_BWRAP_BIN to exercise the sandbox',
}
function state(harness: Harness = 'codex', previous: Skill[] = []) {
  return {
    model,
    projectId: 'design-project',
    previous,
    harness,
    examples: [example],
    signal: AbortSignal.timeout(20_000),
  }
}

test('one proposal can create and update native instructions, data and templates without Python', async (t) => {
  const saved = process.env.HG_BWRAP_BIN
  process.env.HG_BWRAP_BIN = '/missing/bwrap'
  t.after(() => {
    if (saved === undefined) delete process.env.HG_BWRAP_BIN
    else process.env.HG_BWRAP_BIN = saved
  })
  for (const harness of HARNESSES) {
    const input = state(harness)
    const writer = designTool(input)
    const first = await writer.parse({
      reason,
      author: [{ ...policy, requires: [{ name: data.name }, { name: layout.name }] }, data, layout],
    })
    const [instruction, reference, template] = first.skills
    assert.equal(instruction.entry, undefined)
    assert.equal(instruction.files, undefined)
    assert.equal(
      projectInstructions(first.skills),
      '<!-- harnessgrad:case-policy -->\n' + policy.body + '\n<!-- /harnessgrad:case-policy -->\n',
    )
    assert.deepEqual(
      instruction.requires,
      [reference, template].map((skill) => ({ name: skill.name, sha256: componentDigest(skill) })),
    )
    assert.equal(reference.entry, 'references/rules.csv')
    assert.equal(template.entry, 'assets/report.md')
    assert.ok(reference.markdown.includes('.agents/skills/case-table/references/rules.csv'))
    assert.ok(template.markdown.includes('.agents/skills/case-layout/assets/report.md'))
    assert.doesNotMatch(first.changes.join(''), /编译|脚本/)
    input.previous = first.skills
    const textEdit = await writer.parse({
      reason,
      author: [data, layout].map(({ name, description, summary }) => ({
        name,
        description,
        summary,
        body: 'Read only the matching fields.',
      })),
    })
    assert.deepEqual(
      textEdit.skills.map(({ kind, entry, files }) => ({ kind, entry, files })),
      [reference, template].map(({ kind, entry, files }) => ({ kind, entry, files })),
    )
    const revision = { ...data, remove: ['references/rules.csv'], files: { 'references/updated.csv': 'priority,code\nlow,L\n' } }
    await assert.rejects(
      writer.parse({ reason, retain: [policy.name, layout.name], author: [revision] }),
      /冲突/,
    )
    const updated = await writer.parse({
      reason,
      retain: [layout.name],
      author: [
        { ...policy, body: 'Keep all identifiers unchanged.', requires: [{ name: data.name }] },
        revision,
      ],
    })
    assert.deepEqual(updated.skills[0], template)
    assert.equal(updated.skills[2].entry, 'references/updated.csv')
    assert.deepEqual(updated.skills[2].files, revision.files)
    assert.deepEqual(reference.files, data.files)
    assert.match(projectInstructions(updated.skills)!, /Keep all identifiers/)
  }
})

test('data files allow example text in the declared directory and reject executable code and credentials', async () => {
  const writer = designTool(state())
  const submit = (value: unknown) => writer.parse({ reason, author: [value] })
  const files = { ...data.files, 'references/detail.md': 'Supplemental rules.' }
  await assert.rejects(submit({ ...data, files }), /entry/)
  assert.equal(
    (await submit({ ...data, files, body: 'See references/detail.md' })).skills[0].entry,
    'references/detail.md',
  )
  for (const invalid of [
    { ...policy, entry: 'references/policy.md' },
    { ...policy, files: data.files },
    { ...layout, files: data.files },
    { ...data, files: layout.files },
    { ...data, files: { 'references/../hidden.md': 'hidden' } },
    { ...data, files: { LICENSE: 'replace' } },
    { ...layout, entry: 'assets/missing.md' },
    { ...layout, files: { 'assets/report.md': ' ' } },
    { ...policy, body: '<!-- harnessgrad:other -->' },
    { ...data, handler: server.handler },
    ...[policy, data, layout].map((item) => ({ ...item, files: { 'scripts/x.py': 'pass' } })),
  ])
    await assert.rejects(submit(invalid))
  assert.equal((await submit({ ...layout, files: { 'assets/report.md': example.expected } })).skills.length, 1)
  assert.equal((await submit({ ...data, files: { 'references/guide.md': example.prompt } })).skills.length, 1)
  await assert.rejects(submit({ ...data, files: { 'references/guide.md': model.apiKey } }), /无效/)
})

test('schema, catalog selection and derivation preserve the component contract and project boundary', async () => {
  const registry = new Registry()
  try {
    const drafts = (await designTool(state()).parse({ reason, author: [policy, data, layout] })).skills
    const input = { kind: 'local', scope: 'project', source: 'synthetic-run' } as const
    const keys = registry.draft(
      input,
      drafts.map((skill) => ({ source: input.source, skill })),
      'design-project',
    )
    for (const key of keys) assert.equal(registry.change(key, 'published', 'design-project'), true)
    const installed = keys.map((key) => registry.get(key, 'design-project')!.skill)
    const ids = installed.map((s) => s.origin!.id)
    const writer = designTool(state())
    const describe = (writer: ReturnType<typeof designTool>) => {
      const schema = JSON.parse(JSON.stringify(writer.parameters)).properties
      return schema.author.items.properties
    }
    for (const harness of HARNESSES) {
      const fields = describe(designTool(state(harness)))
      assert.deepEqual(fields.kind.enum, componentKinds)
      assert.deepEqual(fields.runtime.properties.harness.enum, [harness])
    }
    assert.deepEqual((await writer.parse({ reason, catalogIds: ids })).skills, installed)
    const other = designTool({ ...state(), projectId: 'different' })
    await assert.rejects(other.parse({ reason, catalogIds: ids }), /目录/)
    const derived = await writer.parse({
      reason,
      author: [{ ...data, name: 'custom-table', deriveFrom: ids[1] }],
    })
    assert.deepEqual(derived.skills[0].derivedFrom, installed[1].origin)
    assert.equal(derived.skills[0].history![0].sha256, componentDigest(installed[1]))
    assert.equal(derived.skills[0].entry, installed[1].entry)
    const independent = await writer.parse({ reason, author: [data] })
    assert.equal(independent.skills[0].origin, undefined)
    assert.equal(independent.skills[0].name, installed[1].name)
    await assert.rejects(writer.parse({ reason, catalogIds: [ids[1]], author: [data] }), /覆盖/)
  } finally {
    registry.close()
  }
})

test('MCP authoring rejects conflicting code, forged server configuration and incompatible runtimes', async () => {
  const writer = designTool(state())
  const submit = (value: object) => writer.parse({ reason, author: [{ ...server, ...value }] })
  for (const harness of HARNESSES)
    for (const other of HARNESSES.filter((id) => id !== harness))
      await assert.rejects(designTool(state(harness)).parse({
        reason, author: [{ ...server, runtime: { harness: other } }],
      }), /当前底座/)
  await assert.rejects(submit({ runtime: { harness: 'invalid' } }), /答题底座/)
  await assert.rejects(submit({ runtime: { command: 'python3' } }), /运行环境/)
  await assert.rejects(submit({ handler: 'return 2' }), /handler/)
  await assert.rejects(submit({ files: { 'scripts/other.py': 'pass' } }), /handler/)
  for (const invalid of [
    { config: {} },
    { command: 'cmd' },
    { serverName: 'private' },
    { entry: '../scripts/wrong.py' },
    { entry: 'assets/config.json' },
    { handler: undefined, files: data.files },
    { handler: undefined, files: { 'scripts/x.py': 'pass', 'scripts/y.py': 'pass' } },
  ])
    await assert.rejects(submit(invalid), /无效|附件|路径|入口/)
})

test('OpenCode can author a skill with a shared Python command and pin the dependency', native, async () => {
  const writer = designTool({ ...state('opencode'), catalog: [] })
  const result = await writer.parse({
    reason,
    author: [
      { ...policy, kind: 'skill', requires: [{ name: 'normalize' }] },
      { ...policy, kind: 'tool', name: 'normalize', runtime: { harness: 'opencode' },
        files: { 'scripts/format.py': 'print(input().strip())' } },
    ],
  })
  const [skill, command] = result.skills
  assert.deepEqual(skill.requires, [{ name: command.name, sha256: componentDigest(command) }])
  assert.match(command.markdown, /python3 \.agents\/skills\/normalize\/scripts\/format\.py/)
  assert.equal(command.runtime?.harness, 'opencode')
})

test(
  'generated MCP service handles discovery, valid calls and errors in the isolated interpreter',
  native,
  async () => {
    const input = state()
    const writer = designTool(input)
    const first = await writer.parse({ reason, author: [server] })
    const skill = first.skills[0]
    assert.equal(skill.kind, 'mcp')
    assert.equal(skill.entry, 'scripts/server.py')
    assert.equal(skill.runtime, undefined)
    assert.match(skill.markdown, /hg_text_cleaner.*hg_text-cleaner.*run.*input/)
    assert.doesNotMatch(skill.markdown, /python3/)
    const source = skill.files![skill.entry!]
    const messages = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'run', arguments: { input: '  Hello, 潮水  ' } } },
      { id: 4, method: 'tools/call', params: { name: 'run', arguments: { input: 4 } } },
      { id: 5, method: 'ping' },
      { id: 6, method: 'tools/call', params: { name: 'run', arguments: { input: '' } } },
    ]
      .map((message) => JSON.stringify({ jsonrpc: '2.0', ...message }))
      .join('\n')
    const runner = analysisTool({
      systemPython: true,
      signal: input.signal,
      onActivity: () => {},
      reference: source,
      trial: messages,
    })
    const result = (await runner.execute({
      code: 'import sys, io\nsys.stdin = io.StringIO(trial)\nexec(compile(reference, "<mcp>", "exec"), {"__name__": "__main__"})',
    })) as { ok: boolean; stdout: string }
    assert.ok(result.ok)
    const replies = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      replies.map((item) => item.id),
      [1, 2, 3, 4, 5, 6],
    )
    assert.equal(replies[0].result.protocolVersion, '2025-06-18')
    assert.equal(replies[1].result.tools[0].name, 'run')
    assert.deepEqual(replies[1].result.tools[0].inputSchema.required, ['input'])
    assert.deepEqual(JSON.parse(replies[2].result.content[0].text), { clean: 'HELLO, 潮水' })
    assert.equal(replies[3].error.code, -32602)
    assert.deepEqual(replies[4].result, {})
    assert.equal(replies[5].result.isError, true)
    assert.doesNotMatch(result.stdout, /private diagnostic|Traceback/)
    input.previous = first.skills
    const updated = await writer.parse({
      reason,
      author: [{ ...server, handler: 'def handle(text):\n    return text.lower()' }],
    })
    assert.notEqual(componentDigest(updated.skills[0]), componentDigest(skill))
    const files = { ...skill.files, 'scripts/helper.py': 'def helper(text):\n    return text\n' }
    const raw = await writer.parse({
      reason,
      author: [{ ...policy, kind: 'mcp', name: 'raw-server', entry: skill.entry, files }],
    })
    assert.deepEqual(raw.skills[0].files, files)
    assert.equal(skill.files![skill.entry!], source)
    const registry = new Registry()
    try {
      const [key] = registry.draft({ kind: 'local', source: 'mcp-fixture' }, [{ source: 'mcp-fixture', skill }])
      assert.equal(registry.change(key, 'published'), true)
      const published = registry.get(key)!.skill
      const id = published.origin!.id
      for (const harness of HARNESSES) {
        const target = designTool(state(harness))
        assert.ok(JSON.stringify(target.parameters).includes(id))
        assert.deepEqual((await target.parse({ reason, catalogIds: [id] })).skills, [published])
      }
    } finally {
      registry.close()
    }
  },
)

test('all harnesses author identical portable MCP components and preserve explicit locks', native, async () => {
  const hashes = new Set<string>()
  for (const harness of HARNESSES) {
    const writer = designTool({ ...state(harness), catalog: [] })
    const author = { ...server, body: '整理输入文本。' }
    const result = await writer.parse({
      reason, author: [{ ...policy, requires: [{ name: server.name }] }, author],
    })
    const [consumer, service] = result.skills
    assert.equal(service.runtime, undefined)
    assert.match(service.markdown, /调用本地 MCP 服务.*hg_text_cleaner.*hg_text-cleaner.*run.*input/)
    assert.equal(consumer.requires?.[0].sha256, componentDigest(service))
    hashes.add(componentDigest(service))
    const locked = await writer.parse({ reason, author: [{ ...author, runtime: { harness } }] })
    assert.deepEqual(locked.skills[0].runtime, { harness })
    assert.notEqual(componentDigest(locked.skills[0]), componentDigest(service))
  }
  assert.equal(hashes.size, 1)
})
