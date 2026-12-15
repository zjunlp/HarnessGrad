import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { runActor } from '../src/actor.ts'
import { installations } from '../src/codex.ts'
import { componentDigest } from '../src/components.ts'
import { deliverBundle } from '../src/delivery.ts'
import { designTool } from '../src/designer.ts'
import { requestDecision } from '../src/planner.ts'
import { verifyInstall } from '../src/verify-install.ts'

const sandbox = {
  skip:
    process.env.HG_CODEX_BIN || process.env.HG_BWRAP_BIN
      ? false
      : 'Set HG_CODEX_BIN or HG_BWRAP_BIN for Bubblewrap',
}
const model = { model: 'glm-5.3-flash', apiKey: 'fixture-private-key', baseUrl: 'https://example.invalid' }
const reason = '按批次处理整数相加。'
const path = 'scripts/add.py'
const source = 'import sys\nprint("sum =", sum(map(int, sys.argv[1:])))\n'
const draft = {
  name: 'batch-add',
  description: '计算一批整数的和。',
  body: '把每个整数作为一个参数交给 python3 .agents/skills/batch-add/scripts/add.py，返回总和。',
  summary: '支持按批次累加整数。',
}
const proposal = { reason, author: [{ ...draft, files: { [path]: source } }] }
const sharedProposal = {
  reason,
  author: [
    {
      ...draft,
      name: 'batch-report',
      description: '生成批次汇总报告。',
      requires: [{ name: draft.name }],
    },
    {
      ...draft,
      name: 'batch-review',
      description: '复核批次汇总结果。',
      body: draft.body + '工具不可用时，逐项手工相加。',
      requires: [{ name: draft.name, optional: true }],
    },
    { ...proposal.author[0], kind: 'tool', entry: path, runtime: { python: '3' } },
  ],
}
function context(previous: Skill[] = []) {
  return {
    model,
    signal: AbortSignal.timeout(20_000),
    previous,
    examples: [
      {
        label: '批次',
        prompt: '计算 12 34 的和',
        expected: '结果 46',
        match: 'exact' as const,
        purpose: '求和',
      },
    ],
  }
}

test('authored files are optional, confined to script paths and checked for private or copied content', async () => {
  const tool = designTool(context())
  const fields = tool.parameters.properties as Record<
    string,
    { items: { required: string[]; properties: Record<string, unknown> } }
  >
  assert.deepEqual(fields.author.items.required, Object.keys(draft))
  assert.ok(fields.author.items.properties.files)
  const submit = (files: unknown, body = draft.body) =>
    tool.parse({ reason, author: [{ ...draft, files, body }] })
  for (const invalid of [
    null,
    [],
    'code',
    { [path]: null },
    { [path]: '   ' },
    { [path]: 42 },
    { [path]: '\ud800' },
    { [path]: source, 'scripts/ADD.py': source },
    { [path]: source, 'scripts/add.py/main.py': source },
    ...[
      'scripts/../add.py',
      '/scripts/add.py',
      'scripts\\add.py',
      'scripts/.env.py',
      'scripts/add.py.sh',
      'references/add.md',
      'SKILL.md',
      'LICENSE',
      'scripts/nul.py',
    ].map((key) => ({ [path]: source, [key]: source })),
  ])
    await assert.rejects(submit(invalid), /附件|源码|路径|同名|重复/)
  await assert.rejects(
    submit({ [path]: source, 'scripts/alt.py': source }, '没有入口脚本信息。'),
    /入口脚本.*scripts\/add.py.*scripts\/alt.py/,
  )
  for (const content of ['计算 12 34 的和', '结果\\n46']) {
    await assert.rejects(submit({ [path]: 'print("' + content + '")' }), /样例/)
  }
  for (const secret of [model.apiKey, '<think>hidden</think>']) {
    await assert.rejects(submit({ [path]: '# ' + secret }), /无效字段或内容/)
  }
})

test('scripts reject verbatim output even for unsegmented text and escaped line breaks', async () => {
  const state = context()
  state.examples[0].expected = '缺货OUTOFSTOCK'
  state.examples[0].prompt = '甲乙\n丙丁'
  const tool = designTool({ ...state, catalog: [] })
  for (const code of ['print("缺货OUTOFSTOCK")', "print('甲乙\\n丙丁')", 'print("""甲乙\n丙丁""")']) {
    await assert.rejects(tool.parse({ reason, author: [{ ...draft, files: { [path]: code } }] }), /样例原文/)
  }
})

test('scripts can reuse fallback literals in mappings, expressions and branches', sandbox, async () => {
  const state = context()
  state.examples[0].expected = 'No match'
  const tool = designTool({ ...state, catalog: [] })
  const code = [
    'import sys',
    'fallback = """',
    'No match',
    '""".strip()',
    'labels = {"missing": fallback}',
    'if len(sys.argv) < 2:',
    '    print("No match")',
    'else:',
    '    print(labels.get(sys.argv[1], "No match"))',
  ].join('\n')
  await tool.parse({ reason, author: [{ ...draft, files: { [path]: code } }] })
  for (const handler of [
    'def handle(text):\n    return text.strip() or "No match"',
    'def handle(text):\n    if not text:\n        return "No match"\n    return text.strip()',
  ]) {
    await tool.parse({
      reason,
      author: [{ ...draft, kind: 'mcp', body: 'Check whether a label is available.', handler }],
    })
  }
})

test('script proposals cannot bypass a missing sandbox or a cancellation', async (t) => {
  const before = process.env.HG_BWRAP_BIN
  process.env.HG_BWRAP_BIN = '/missing/private-bwrap'
  t.after(() => {
    if (before === undefined) delete process.env.HG_BWRAP_BIN
    else process.env.HG_BWRAP_BIN = before
  })
  const tool = designTool(context())
  await assert.rejects(tool.parse(proposal), /隔离编译/)
  assert.equal(
    (await tool.parse({ reason, author: [{ ...draft, body: '逐项相加。' }] })).skills[0].files,
    undefined,
  )
  await assert.rejects(designTool({ ...context(), signal: AbortSignal.abort() }).parse(proposal), {
    name: 'AbortError',
  })
})

test(
  'unique or explicit entries get their exact installed command prefix without guessing arguments',
  sandbox,
  async () => {
    const writer = designTool(context())
    for (const body of ['逐项相加。', '运行 add.py。', 'Run scripts\\add.py.', 'Run scripts/add.py.']) {
      const result = await writer.parse({ reason, author: [{ ...proposal.author[0], body }] })
      assert.ok(result.skills[0].markdown.includes(body))
      assert.match(result.skills[0].markdown, /\x60python3 \.agents\/skills\/batch-add\/scripts\/add\.py\x60/)
    }
    const inferred = await writer.parse({
      reason,
      author: [{ ...proposal.author[0], kind: 'tool', body: '按参数累加。' }],
    })
    assert.equal(inferred.skills[0].entry, path)
    const author = {
      ...draft,
      kind: 'tool',
      body: 'Sum all integer arguments.',
      entry: path,
      files: { [path]: source, 'scripts/private.py': 'pass' },
    }
    const result = await writer.parse({ reason, author: [author] })
    assert.match(result.skills[0].markdown, /batch-add\/scripts\/add\.py/)
    assert.doesNotMatch(result.skills[0].markdown, /private\.py/)
  },
)

test(
  'isolated compilation checks each file without running it and reports only the bad file and line',
  sandbox,
  async () => {
    const tool = designTool(context())
    const secondary = 'scripts/helpers/detail.py'
    const submit = (content: string) =>
      tool.parse({
        reason,
        author: [
          {
            ...draft,
            files: { [path]: 'raise RuntimeError("must never run")', [secondary]: content },
          },
        ],
      })
    await assert.rejects(submit('# helper\nif private_context\n    pass'), {
      message: 'batch-add/scripts/helpers/detail.py 第 2 行未通过 Python 语法检查。',
    })
    const valid = await submit('print("✓")')
    assert.ok(valid.skills[0].files?.[secondary])
    assert.match(
      valid.changes[0],
      /新增脚本 scripts\/add\.py.*新增脚本 scripts\/helpers\/detail\.py.*隔离编译/,
    )
  },
)

test(
  'a session can keep, replace, remove or drop a script without changing an earlier version',
  sandbox,
  async () => {
    const state = context()
    const tool = designTool(state)
    const first = await tool.parse(proposal)
    state.previous = first.skills
    const kept = await tool.parse({ reason, retain: [draft.name] })
    assert.deepEqual(kept.skills, first.skills)
    assert.match(kept.changes[0], /保留脚本 scripts\/add\.py/)
    const revised = source.replace('sum =', '总和 =')
    const updated = await tool.parse({ reason, author: [{ ...draft, files: { [path]: revised } }] })
    assert.match(updated.changes[0], /更新脚本 scripts\/add\.py/)
    assert.equal(updated.skills[0].files?.[path], revised)
    state.previous = updated.skills
    await assert.rejects(tool.parse({ reason, author: [draft] }), /已移除/)
    for (const files of [undefined, {}]) {
      const text = await tool.parse({ reason, author: [{ ...draft, body: '逐项相加。', files }] })
      assert.match(text.changes[0], /移除脚本 scripts\/add\.py/)
      assert.equal(text.skills[0].files, undefined)
    }
    const dropped = await tool.parse({
      reason,
      author: [{ ...draft, name: 'add-values', body: '逐项相加。' }],
    })
    assert.match(dropped.changes[1], /移除 batch-add.*移除脚本 scripts\/add\.py/)
    assert.equal(first.skills[0].files?.[path], source)
    assert.equal(updated.skills[0].files?.[path], revised)
  },
)

async function loopback(t: TestContext, handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port + '/v1'
}

test(
  'Pi preserves the six authored kinds, dependencies, dynamic files and MCP handler',
  {
    skip: process.env.HG_CUSTOMIZATION_PI_BIN ? false : 'Set HG_CUSTOMIZATION_PI_BIN for Pi 1.10.0',
  },
  async (t) => {
    const state = context()
    const tool = designTool(state)
    const plain = { description: '规范编号和输出。', body: '保留编号前导零。', summary: '规范编号。' }
    const combination = {
      ...sharedProposal,
      author: [
        ...sharedProposal.author,
        { ...plain, name: 'number-policy', kind: 'instruction' },
        { ...plain, name: 'number-table', kind: 'reference', files: { 'references/table.txt': '签收 S' } },
        { ...plain, name: 'number-layout', kind: 'template', files: { 'assets/sheet.txt': '{{id}}' } },
        { ...plain, name: 'normalize', kind: 'mcp', handler: 'def handle(text):\n    return text.strip()' },
      ],
    }
    const baseUrl = await loopback(t, async (req, res) => {
      await json(req)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = (delta: object, finish_reason: string | null = null) =>
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'call',
              object: 'chat.completion.chunk',
              model: model.model,
              created: 1,
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            '\n\n',
        )
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: tool.name, arguments: JSON.stringify(combination) },
          },
        ],
      })
      send({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
    })
    const result = await requestDecision({
      tool,
      model: { ...model, baseUrl },
      signal: state.signal,
      instructions: '提交候选。',
      context: { goal: '批量求和' },
    })
    assert.deepEqual(result, combination)
  },
)

test(
  'native Codex reads the consumer, executes its shared tool and reinstalls the pinned combination',
  {
    skip: process.env.HG_CODEX_BIN ? false : 'Set HG_CODEX_BIN to native Codex',
  },
  async (t) => {
    const state = context()
    const { skills } = await designTool(state).parse(sharedProposal)
    const commands = [
      'cat .agents/skills/batch-report/SKILL.md .agents/skills/batch-add/SKILL.md',
      'python3 .agents/skills/batch-add/scripts/add.py 17 25',
    ]
    const baseUrl = await loopback(t, async (req, res) => {
      const { input } = (await json(req)) as { input: { type: string; output?: string }[] }
      const outputs = input.filter((item) => item.type === 'function_call_output')
      const index = outputs.length
      const cmd = commands[index]
      const answer = outputs[1]?.output?.includes('sum = 42') ? '42' : 'failed'
      const item = cmd
        ? {
            type: 'function_call',
            name: 'exec_command',
            status: 'completed',
            id: 'fc_' + index,
            call_id: 'call_' + index,
            arguments: JSON.stringify({ cmd }),
          }
        : {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            id: 'msg_1',
            content: [{ type: 'output_text', text: answer, annotations: [] }],
          }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const event = (type: string, fields: object) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
      const id = 'resp_' + index
      event('response.created', { response: { id } })
      event('response.output_item.added', { output_index: 0, item })
      if (!cmd) event('response.output_text.delta', { output_index: 0, content_index: 0, delta: answer })
      event('response.output_item.done', { output_index: 0, item })
      event('response.completed', {
        response: {
          id,
          model: model.model,
          status: 'completed',
          object: 'response',
          output: [item],
          usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
        },
      })
      res.end()
    })
    const { bin, version } = installations()[0]
    const answerWith = (installed: Skill[]) =>
      runActor({
        model: { ...model, baseUrl },
        harnessBin: bin,
        signal: state.signal,
        skills: installed,
        prompt: '计算 17 与 25 的总和',
        onActivity: () => {},
      })
    const result = await answerWith(skills)
    assert.equal(result.output, '42')
    assert.deepEqual(result.skillReads, ['batch-report', draft.name])
    assert.deepEqual(result.commands?.[1], { command: 'python3 batch-add/scripts/add.py', exitCode: 0 })
    const checks: string[] = []
    const files = unzipSync(
      await deliverBundle(skills, version, state.signal, verifyInstall, {
        harnessBin: bin,
        decision: 'review',
        checked: 1,
        passed: 1,
        limitations: ['合成输入。'],
        onCheck: (step, status) => checks.push(step + ' ' + status),
        smoke: async (restored) => {
          const replay = await answerWith(restored)
          assert.deepEqual(replay.commands, result.commands)
          return { status: replay.output === '42' ? 'pass' : 'fail', reason: '合成任务复测。' }
        },
      }),
    )
    assert.deepEqual(checks, ['install pass', 'smoke pass', 'remove pass'])
    assert.equal(strFromU8(files['skills/batch-add/' + path]), source)
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    const [report, review, tool] = manifest.components
    assert.deepEqual(tool.files, ['SKILL.md', path])
    assert.equal(tool.origin, undefined)
    assert.equal(tool.kind, 'tool')
    assert.equal(tool.entry, path)
    assert.equal(tool.sha256, componentDigest(skills[2]))
    assert.deepEqual(report.requires, [{ name: draft.name, sha256: tool.sha256 }])
    assert.deepEqual(review.requires, [{ name: draft.name, optional: true, sha256: tool.sha256 }])
    assert.equal(Object.keys(files).filter((key) => key.endsWith('.py')).length, 1)
  },
)
