import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import { runActor, type ActorInput } from '../src/actor.ts'
import { bubblewrap } from '../src/codex.ts'
import { codexMcpConfig, mcpServerId, portableMcpConfig } from '../src/mcp.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { projectInstructions } from '../src/project-instructions.ts'
import { verifyInstall } from '../src/verify-install.ts'

const native = { skip: process.env.HG_CODEX_BIN ? false : 'Set HG_CODEX_BIN to the native Codex executable' }
const markdown = (name: string, text: string) =>
  '---\nname: ' + name + '\ndescription: Test the ' + name + ' component.\n---\n\n' + text + '\n'

const rule: Skill = {
  kind: 'instruction', name: 'report-rule', summary: '报告规则',
  markdown: markdown('report-rule', 'Output results in the project language.'),
}
const handler = [
  'def handle(text):',
  '    import errno, os, socket',
  '    from letter_case import convert',
  '    from pathlib import Path',
  '    assert not any(Path(p).exists() for p in ["/proc", "/home", "/run", "/mnt", "/bin/bash"])',
  '    assert not (set(os.environ) - {"LANG", "LC_CTYPE", "PWD"})',
  '    assert Path.cwd() == Path("/work")',
  '    assert not Path("AGENTS.md").exists() and not Path("secret.txt").exists()',
  '    assert os.statvfs(".").f_flag & os.ST_RDONLY',
  '    assert os.statvfs(__file__).f_flag & os.ST_RDONLY',
  '    assert list(Path(".agents/skills").iterdir()) == [Path(".agents/skills/case-tool")]',
  '    assert Path(".agents/skills/case-tool/SKILL.md").is_file()',
  '    for family in (socket.AF_UNIX, socket.AF_INET):',
  '        try:',
  '            with socket.socket(family):',
  '                raise AssertionError("socket creation allowed")',
  '        except PermissionError as error:',
  '            assert error.errno == errno.EPERM',
  '    if text == "bad-input":',
  '        raise ValueError("private-detail")',
  '    return "isolated:" + convert(text)',
].join('\n')
const script = 'scripts/server.py'
const service: Skill = {
  kind: 'mcp', name: 'case-tool', summary: '大写',
  markdown: markdown('case-tool', 'Use the native service to convert text to uppercase.'),
  entry: script, files: {
    [script]: mcpScript('case-tool', 'Convert input to uppercase.', handler),
    'scripts/letter_case.py': 'def convert(text):\n    return text.upper()\n',
  },
}
const expected = 'group,total\nblue,42\n'
const reference: Skill = {
  kind: 'reference', name: 'records', summary: '参考',
  markdown: markdown('records', 'Read references/report.csv before computing.'),
  entry: 'references/report.csv', files: { 'references/report.csv': expected },
}
const template: Skill = {
  kind: 'template', name: 'form', summary: '模板',
  markdown: markdown('form', 'Copy assets/form.csv to create a report.'),
  entry: 'assets/form.csv', files: { 'assets/form.csv': expected },
}

async function stage(t: TestContext, skills: Skill[]) {
  const project = await mkdtemp(join(tmpdir(), 'hg-test-mcp-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  for (const skill of skills) {
    const files = { 'SKILL.md': skill.markdown, ...skill.files }
    for (const [key, body] of Object.entries(files)) {
      const path = join(project, '.agents/skills', skill.name, key)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, body)
    }
  }
  const instructions = projectInstructions(skills)
  if (instructions) await writeFile(join(project, 'AGENTS.md'), instructions)
  return { project, name: skills[0].name, names: skills.map(s => s.name), skills, signal: t.signal }
}

test('portable TOML is project-relative and never accepts launcher or approval overrides', () => {
  assert.equal(portableMcpConfig([rule]), '')
  const toml = portableMcpConfig([{ ...service, requires: [{ name: 'other' }] }])
  assert.match(toml, /^\[mcp_servers\.hg_case_tool\]\ncommand = "bwrap"/)
  assert.doesNotMatch(toml, /approval|model\.sock|\/home|\/tmp|\/codex-resources|handler|linux-gnu|python3\./)
  assert.match(codexMcpConfig([service], '/work'), /default_tools_approval_mode = "approve"/)
  assert.throws(() => mcpServerId('bad]\nargs = []'))
  assert.throws(() => portableMcpConfig([{ ...service, entry: '../../unsafe.py' }]))
})

test('the exported command works from a copied project, including nested network isolation', native, async t => {
  const { project } = await stage(t, [service, rule])
  await writeFile(join(project, 'secret.txt'), 'private')
  const toml = portableMcpConfig([service])
  const command = JSON.parse(toml.match(/^command = (.+)$/m)![1])
  const args = JSON.parse(toml.match(/^args = (.+)$/m)![1])
  const bin = join(project, 'bin')
  await mkdir(bin)
  await symlink(bubblewrap(process.env.HG_CODEX_BIN!), join(bin, 'bwrap'))
  const env = { PATH: bin, SENTINEL: 'must-not-leak' }
  const probe = spawnSync(command, ['--disable-userns', '--version'], { env, encoding: 'utf8' })
  assert.equal(probe.status, 0, probe.stderr)
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'run', arguments: { input: 'portable' } } },
  ]
  const run = spawnSync(command, args, {
    cwd: project, encoding: 'utf8', env,
    input: requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n',
  })
  assert.equal(run.status, 0, run.stderr)
  const rows = run.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows[1].result.tools[0].name, 'run')
  assert.equal(rows[2].result.content[0].text, 'isolated:PORTABLE')
})

test('Codex lists real tools and rejects broken registration, edited rules and incomplete removal', native, async t => {
  const install = await stage(t, [rule, service])
  const path = join(install.project, '.agents/skills', service.name, service.entry!)
  const instructions = join(install.project, 'AGENTS.md')
  const config = join(install.project, '.codex/config.toml')
  await assert.rejects(verifyInstall(install), /MCP/)
  await mkdir(dirname(config))
  await writeFile(config, portableMcpConfig(install.skills))
  await verifyInstall(install)
  await writeFile(path, service.files![script].replace('"tools": [_TOOL]', '"tools": []'))
  await assert.rejects(verifyInstall(install), /MCP/)
  await writeFile(instructions, 'edited')
  await assert.rejects(verifyInstall(install), /AGENTS\.md/)
  for (const name of install.names) await rm(join(install.project, '.agents/skills', name), { recursive: true })
  await assert.rejects(verifyInstall.verifyRemoved(install), /卸载/)
  await rm(instructions)
  await assert.rejects(verifyInstall.verifyRemoved(install), /残留.*MCP/)
  await rm(config)
  await verifyInstall.verifyRemoved(install)
})

type Call = { cmd: string } | { input: string }
function respond(res: ServerResponse, index: number, call?: Call) {
  const id = 'resp_' + index
  const item = call ? {
    type: 'function_call', status: 'completed', id: 'fc_' + index, call_id: 'call_' + index,
    ...('input' in call ? { namespace: 'mcp__hg_case_tool', name: 'run' } : { name: 'exec_command' }),
    arguments: JSON.stringify(call),
  } : {
    type: 'message', status: 'completed', id: 'msg_' + index, role: 'assistant',
    content: [{ type: 'output_text', text: 'done', annotations: [] }],
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const emit = (type: string, data: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  emit('response.created', { response: { id } })
  emit('response.output_item.added', { output_index: 0, item })
  if (!call) emit('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'done' })
  emit('response.output_item.done', { output_index: 0, item })
  emit('response.completed', { response: { id, model: 'glm-5.3-flash', status: 'completed', object: 'response',
    output: [item], usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } } })
  res.end()
}

type Request = { input: unknown[], tools: { name: string, tools?: { name: string }[] }[] }
async function act(t: TestContext, skills: Skill[], calls: Call[], files?: ActorInput['files']) {
  const requests: Request[] = []
  const activities: string[] = []
  const server = createServer(async (req, res) => {
    const index = requests.length
    requests.push(await json(req) as Request)
    respond(res, index, calls[index])
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const answer = await runActor({
    model: { model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1:' + address.port, apiKey: 'fixture-key' },
    prompt: 'Test the installed components.', signal: t.signal, skills, files,
    onActivity: message => activities.push(message),
  })
  assert.equal(requests.length, calls.length + 1)
  return { answer, requests, activities }
}

test('native instructions load at startup and MCP evidence requires successful calls', native, async t => {
  const files = { inputs: { 'secret.txt': 'private' }, outputs: ['result.txt'] }
  const { answer, requests, activities } = await act(t, [rule, service], [
    { input: 'private-argument' }, { cmd: 'echo ok > result.txt' },
  ], files)
  assert.ok(JSON.stringify(requests[0].input).includes('harnessgrad:report-rule'))
  assert.equal(requests[0].tools.find(tool => tool.name === 'mcp__hg_case_tool')?.tools?.[0].name, 'run')
  assert.match(JSON.stringify(requests[1].input.at(-1)), /isolated:PRIVATE-ARGUMENT/)
  assert.deepEqual(answer.skillReads, [rule.name])
  assert.deepEqual(answer.executions, [{ kind: 'mcp', component: service.name, entry: 'run', status: 'succeeded' }])
  assert.deepEqual(answer.artifacts, { 'result.txt': 'ok\n' })
  assert.equal(answer.extraArtifactCount, undefined)
  assert.doesNotMatch(JSON.stringify({ answer, activities }), /private-|PRIVATE-|fixture-key/)
})

test('MCP discovery, reading SKILL.md and a server-side failure never count as success', native, async t => {
  const { answer, requests, activities } = await act(t, [service], [
    { cmd: 'cat .agents/skills/case-tool/SKILL.md' }, { input: 'bad-input' },
  ])
  assert.match(JSON.stringify(requests[2].input.at(-1)), /could not process the input/)
  assert.deepEqual(answer.skillReads, [service.name])
  assert.deepEqual(answer.executions, [{ kind: 'mcp', component: service.name, entry: 'run', status: 'failed' }])
  assert.equal(answer.skillRead, true)
  assert.doesNotMatch(activities.join(''), /成功调用|bad-input|private-detail/)
})

test('a full resource body must match the file named by its own shell call', native, async t => {
  const { answer } = await act(t, [reference, template], [
    { cmd: 'cat .agents/skills/form/SKILL.md' },
    { cmd: 'head -n 1 .agents/skills/form/assets/form.csv' },
    { cmd: 'cat "/work/.agents/skills/records/references/report.csv"' },
  ])
  assert.deepEqual(answer.skillReads, [reference.name])
})

test('tool metadata does not stand in for an unread template with the same text', native, async t => {
  const header = { ...template, files: { 'assets/form.csv': 'Output:\n' } }
  const empty = await act(t, [header], [{ cmd: 'head -n 0 .agents/skills/form/assets/form.csv' }])
  assert.deepEqual(empty.answer.skillReads, [])
  const read = await act(t, [header], [{ cmd: "sed -n '1,10p' .agents/skills/form/assets/form.csv" }])
  assert.deepEqual(read.answer.skillReads, [template.name])
})
