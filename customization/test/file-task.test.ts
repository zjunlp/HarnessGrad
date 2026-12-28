import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Answer, Check, FileTask } from '../contract.ts'
import { runActor } from '../src/actor.ts'
import { effectiveFileTask, hasFileReference, submissionWorkspace } from '../src/file-contract.ts'
import { boundMethods } from '../src/evaluation/bindings.ts'
import { answerCommands } from '../src/answer-commands.ts'
import { taskInput } from '../src/execution.ts'
import { artifactReport, filePrompt, gradeFiles, publicFiles, validateFileTask, visibleFiles } from '../src/file-task.ts'

const fileTask = {
  inputs: { '数据/rows.csv': 'id,n\n001,5\n001,7\n' },
  outputs: {
    '数据/total.csv': 'id,n\r\n"001","12"\r\n',
    'output/report.json': '{ "value": 1.20e1, "id": "001" }',
    '说明.txt': '完成\n',
  },
}
const check: Check = {
  label: '表格处理', prompt: '按编号求和，写入汇总表、JSON 和完成说明。', match: 'exact',
  expected: 'private-evaluation', purpose: 'private-grading', fileTask,
}
function answer(artifacts?: Answer['artifacts']): Answer {
  return { output: '已完成全部文件', durationMs: 0, skillRead: null, artifacts }
}

test('equivalent declarations produce the same instructions and file checks without changing the source', () => {
  const input = { inputs: { data: 'row' }, outputs: {} }
  const target = { ...input, outputs: { report: 'row' } }
  for (const task of [target, { ...target, actorView: 'daily' as const }, input]) {
    const raw = { ...check, fileTask: task }
    const declared = { ...check, fileTask: effectiveFileTask(task)! }
    assert.equal(filePrompt(check.prompt, publicFiles(raw)), filePrompt(check.prompt, publicFiles(declared)))
    assert.equal(taskInput(raw), taskInput(declared))
    assert.deepEqual(boundMethods(raw), boundMethods(declared))
    assert.equal(Object.hasOwn(task, 'reply'), false)
  }
  assert.equal(effectiveFileTask(input)?.outputMode, 'open')
  assert.equal(effectiveFileTask(input)?.reply, 'required')
  assert.equal(effectiveFileTask({ ...input, outputMode: 'open' })?.reply, 'optional')
  assert.notEqual(taskInput({ ...check, fileTask: input }), taskInput({ ...check, fileTask: { ...input, outputMode: 'open' } }))
})

test('only public inputs and output names go to the actor', () => {
  const files = publicFiles(check)!
  assert.deepEqual(files, { inputs: fileTask.inputs, outputs: Object.keys(fileTask.outputs) })
  assert.notEqual(files.inputs, fileTask.inputs)
  const prompt = filePrompt(check.prompt, files)
  for (const path of [...Object.keys(files.inputs), ...files.outputs]) assert.ok(prompt.includes(path))
  assert.doesNotMatch(JSON.stringify([files, prompt]), /private-|1\.20e1/)
  assert.equal(publicFiles({ ...check, fileTask: undefined }), undefined)
  assert.equal(filePrompt(check.prompt), check.prompt)
})

test('presence-only paths are private, declared and disjoint from even empty file references', () => {
  const files = { inputs: {}, outputs: {}, deliverables: ['log'] }
  const request = { ...check, fileTask: files }
  const scoped = { ...check, fileTask: { ...files, presenceOnly: ['log'] } }
  assert.equal(hasFileReference(files), false)
  assert.equal(hasFileReference(scoped.fileTask), true)
  assert.equal(taskInput(request), taskInput(scoped))
  assert.deepEqual(publicFiles(request), publicFiles(scoped))
  assert.equal(gradeFiles(scoped, answer({ log: '' })).status, 'pass')
  for (const presenceOnly of [['unknown'], ['log', 'log']])
    assert.throws(() => validateFileTask({ ...files, presenceOnly }), /presenceOnly/)
  assert.throws(() => validateFileTask({ ...scoped.fileTask, outputs: { log: '' } }), /presenceOnly/)
})

test('the author sees exact collection paths before execution without duplicating reference data', () => {
  const task: FileTask = {
    inputs: { 'in.csv': 'private-input' }, outputs: { 'sub/out.txt': 'private-output' },
    deliverables: ['sub/out.txt', 'notes.md'], actorView: 'daily',
  }
  const before = submissionWorkspace(task).submissionWorkspace!
  assert.equal(before.instructions, undefined)
  assert.deepEqual(before.collect, ['sub/out.txt', 'notes.md'])
  assert.deepEqual(before.commands, answerCommands)
  const daily = submissionWorkspace(task, true).submissionWorkspace!
  const prompt = filePrompt('run', publicFiles({ ...check, fileTask: task }))
  assert.equal(daily.work, '/work')
  assert.equal(daily.temporary, '/tmp')
  assert.ok(prompt.includes(daily.work) && prompt.includes(daily.temporary))
  assert.doesNotMatch(prompt, /sub\/out|notes\.md/)
  assert.doesNotMatch(JSON.stringify(daily), /private-/)
  assert.deepEqual(submissionWorkspace(), {})

  const dailyCase = { ...check, prompt: 'run', fileTask: task }
  const instructedCase = { ...dailyCase, fileTask: { ...task, actorView: 'instructed' as const } }
  const instructed = filePrompt('run', publicFiles(instructedCase))
  for (const path of before.collect) assert.ok(instructed.includes(path))
  assert.doesNotMatch(instructed, /private-/)
  assert.notEqual(taskInput(dailyCase), taskInput(instructedCase))
  const changedReference = { ...task, outputs: { 'sub/out.txt': 'different private reference' } }
  assert.equal(taskInput(dailyCase), taskInput({ ...dailyCase, fileTask: changedReference }))
})

test('a daily request reveals public inputs but no implicit file or reply contract', () => {
  const task: FileTask = {
    actorView: 'daily', inputs: { 'input.dat': 'QQ==' }, outputs: { 'private.dat': 'Yg==' },
    encodings: { 'input.dat': 'base64', 'private.dat': 'base64' }, reply: 'forbidden',
  }
  const files = publicFiles({ ...check, fileTask: task })!
  const prompt = '整理今天的数据。'
  const rendered = filePrompt(prompt, files)
  const visible = visibleFiles({ ...files, componentSocket: '/private/path' })
  assert.deepEqual(visible, {
    actorView: 'daily', inputs: task.inputs, outputs: [], encodings: { 'input.dat': 'base64' },
  })
  assert.match(rendered, /input\.dat/)
  assert.doesNotMatch(rendered, /private|交付文件|回答正文|请仅生成/)
  assert.equal(rendered, filePrompt(prompt, { ...files, reply: 'required', outputs: ['other.dat'],
    encodings: { 'input.dat': 'base64' } }))
  assert.deepEqual(files.outputs, ['private.dat'])
  assert.match(filePrompt('请写入 private.dat。', files), /请写入 private\.dat。/)
  assert.match(filePrompt(prompt, { ...files, actorView: 'instructed' }), /private\.dat/)
})

test('paths, names, file types and valid reference formats are checked before mounting', () => {
  const invalid = (task: FileTask) => assert.throws(() => validateFileTask(task), /[\u4e00-\u9fff]/)
  for (const path of [
    '', '.', '..', '/home/user', 'x//y', 'x/../a', 'x\\y', 'z:a', '.agents/skills/override/SKILL.md',
    '.git/config', 'AGENTS.md', 'x/AGENTS.override.md', '__proto__', 'x\0', 'x\na', '长'.repeat(100),
  ]) {
    invalid({ inputs: { [path]: 'x' }, outputs: { result: 'ok' } })
    invalid({ inputs: {}, outputs: { [path]: 'x' } })
  }
  invalid({ inputs: {}, outputs: {} })
  invalid({ inputs: { x: 'x' }, outputs: { X: 'x' } })
  invalid({ inputs: { a: '' }, outputs: { 'a/b': '' } })
  invalid({ inputs: { one: '\0' }, outputs: { two: 'ok' } })
  invalid({ inputs: {}, outputs: { 'broken.csv': '"abc' } })
  invalid({ inputs: {}, outputs: { 'broken.json': '{"x": 1, "x": 2}' } })
  assert.doesNotThrow(() => validateFileTask({ inputs: {}, outputs: { '空 文件.txt': '' } }))
})

test('the delivered set and file contents determine the verdict, without quoting hidden values', () => {
  assert.equal(gradeFiles(check, answer(fileTask.outputs)).status, 'pass')
  assert.equal(gradeFiles(check, answer()).status, 'uncertain')
  for (const artifacts of [
    {}, { ...fileTask.outputs, extra: 'unrequested' },
    { ...fileTask.outputs, '数据/total.csv': 'id,n\n1,12\n' },
    { ...fileTask.outputs, 'output/report.json': '{"value":"12","id":"001"}' },
    { ...fileTask.outputs, '说明.txt': '完成' },
  ]) {
    const verdict = gradeFiles(check, answer(artifacts))
    assert.equal(verdict.status, 'fail')
    assert.doesNotMatch(verdict.reason, /private-|1\.20e1|unrequested|001/)
  }
  assert.match(gradeFiles(check, answer({ ...fileTask.outputs, '数据/total.csv': 'id,n\n001,1' })).reason, /第 2 行第 2 列/)
})

const native = { skip: process.env.HG_CODEX_BIN ? false : 'Set HG_CODEX_BIN to the native Codex executable' }

// The server cannot see mounted files, so evidence of an actual read must come
// from a native tool response. The mock supplies no artifact contents.
async function fixture(t: TestContext, script?: string) {
  const payloads: string[] = []
  const server = createServer(async (req, res) => {
    const payload = await text(req)
    payloads.push(payload)
    const body = JSON.parse(payload)
    const call = script && !body.input.some((item: { type: string }) => item.type === 'function_call_output')
    const id = call ? 'resp_command' : 'resp_answer'
    const item = call ? {
      type: 'function_call', name: 'exec_command', status: 'completed', id: 'fc_1', call_id: 'call_1',
      arguments: JSON.stringify({ cmd: "python3 - <<'PY'\n" + script + "\nPY" }),
    } : {
      type: 'message', role: 'assistant', status: 'completed', id: 'msg_1',
      content: [{ type: 'output_text', text: '已完成全部文件', annotations: [] }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    function send(type: string, fields: object) {
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
    }
    send('response.created', { response: { id } })
    send('response.output_item.added', { output_index: 0, item })
    if (!call) send('response.output_text.delta', { output_index: 0, content_index: 0, delta: '已完成全部文件' })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: {
      id, model: body.model, status: 'completed', object: 'response', output: [item],
      usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
    } })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const model = { model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'fixture-secret' }
  const activities: string[] = []
  const run = (task: Check = check) => runActor({
    model, prompt: task.prompt, files: publicFiles(task), signal: AbortSignal.timeout(15_000),
    onActivity: text => activities.push(text),
  })
  return { payloads, activities, run }
}

test('real Codex reads immutable inputs, writes nested CSV, JSON and text, and receives no expected files', native, async t => {
  const { payloads, activities, run } = await fixture(t, `import csv, json, os
from pathlib import Path
source = Path("数据/rows.csv")
assert os.statvfs(source).f_flag & os.ST_RDONLY
assert not Path("说明.txt").exists()
with source.open() as f:
    rows = list(csv.DictReader(f))
total = sum(int(row["n"]) for row in rows)
ident = rows[0]["id"]
with Path("数据/total.csv").open("w") as f:
    csv.writer(f, lineterminator="\\n").writerows([["id","n"],[ident,total]])
Path("output").mkdir()
Path("output/report.json").write_text(json.dumps({"id":ident,"value":total}))
Path("说明.txt").write_text("完成\\n")
Path("/tmp/intermediate").write_text("scratch-ignored")
print("computed", total)`)
  const result = await run()
  assert.equal(result.artifacts?.['数据/total.csv'], 'id,n\n001,12\n')
  assert.deepEqual(Object.keys(result.artifacts!).sort(), Object.keys(fileTask.outputs).sort())
  assert.equal(gradeFiles(check, { ...result, durationMs: 0 }).status, 'pass')
  assert.match(payloads[1], /computed 12/)
  assert.doesNotMatch(payloads.join(''), /private-|fixture-secret|1\.20e1/)
  assert.doesNotMatch(activities.join(''), /computed|scratch-ignored|rows\.csv/)
})

test('native Codex can submit a file without receiving the private collection list', native, async t => {
  const task: Check = {
    ...check, prompt: '处理今天的数据。',
    fileTask: { actorView: 'daily', inputs: fileTask.inputs, outputs: { 'secret-delivery.txt': '42' } },
  }
  const { payloads, run } = await fixture(t, `from pathlib import Path
assert not Path('/run/input-manifest.json').exists()
Path('secret-delivery.txt').write_text('42')`)
  const result = await run(task)
  assert.match(payloads[0], /处理今天的数据/)
  assert.doesNotMatch(payloads[0], /secret-delivery|请仅生成|private-/)
  assert.deepEqual(result.artifacts, { 'secret-delivery.txt': '42' })
})

test('claiming completion does not deliver files', native, async t => {
  const result = await (await fixture(t)).run()
  assert.deepEqual(result.artifacts, {})
  assert.equal(gradeFiles(check, { ...result, durationMs: 0 }).status, 'fail')
})

test('sandbox reports cannot inject extra artifacts or a negative count', () => {
  const files = publicFiles(check)!
  assert.equal(artifactReport(files, { artifacts: { secret: 'unrequested' }, extraArtifactCount: 0 }), undefined)
  for (const extraArtifactCount of [-1, undefined, '2', Infinity, 2.5]) {
    assert.equal(artifactReport(files, { artifacts: {}, extraArtifactCount }), undefined)
  }
  const report = artifactReport(files, { artifacts: fileTask.outputs, extraArtifactCount: 2 })
  assert.ok(report)
  const score = gradeFiles(check, { ...answer(), ...report })
  assert.equal(score.status, 'fail')
  assert.match(score.reason, /多交了 2 个/)
})

test('Codex counts unrequested files without reading or exporting their names and contents', native, async t => {
  const { run, activities } = await fixture(t, [
    'from pathlib import Path',
    'Path("说明.txt").write_text("完成\\n")',
    'Path("scratch").mkdir()',
    'Path("scratch/hidden.dat").write_bytes(bytes([255]))',
    'Path("scratch/unrequested").write_text("<think>sensitive-work</think>")',
  ].join('\n'))
  const result = await run()
  assert.deepEqual(result.artifacts, { '说明.txt': '完成\n' })
  assert.equal(result.extraArtifactCount, 2)
  assert.doesNotMatch(JSON.stringify([result, activities]), /scratch|hidden|unrequested|sensitive-work/)
  assert.match(gradeFiles(check, { ...result, durationMs: 0 }).reason, /缺少 2 个.*多交了 2 个/)
})

test('native output collection rejects unsafe file types, invalid UTF-8 and sparse files', native, async t => {
  for (const script of [
    'os.symlink("/tmp", "output")',
    'os.symlink("数据/rows.csv", "说明.txt")',
    'open("x","w").close(); os.link("x","说明.txt")',
    'os.mkfifo("说明.txt")',
    'open("说明.txt", "wb").write(bytes([255]))',
    'open("说明.txt", "w").truncate(1 << 30)',
  ]) {
    const { run } = await fixture(t, 'import os\n' + script)
    await assert.rejects(run(), /无法回收交付文件/)
  }
})

test('only agreed names are mandatory and an absent receipt cannot establish a missing file', () => {
  const daily = { inputs: {}, outputs: { 'reference.txt': 'record' }, actorView: 'daily' as const }
  const other = answer({ 'batch/results.txt': 'record' })
  assert.equal(gradeFiles({ fileTask: daily }, other).status, 'uncertain')
  assert.equal(gradeFiles({ fileTask: daily }, answer()).status, 'uncertain')
  assert.equal(gradeFiles({ fileTask: daily }, answer({})).status, 'fail')
  assert.equal(gradeFiles({ fileTask: { ...daily, outputMode: 'fixed' } }, other).status, 'fail')
  assert.equal(gradeFiles({ fileTask: daily }, answer({ 'reference.txt': 'wrong' })).status, 'fail')
  assert.equal(gradeFiles({ fileTask: daily }, answer({ 'reference.txt': 'record' })).status, 'pass')
})

test('open file checks compare the received bytes even when the text resembles Base64', () => {
  const task: FileTask = {
    inputs: {}, outputMode: 'open', outputs: { data: 'YWJj' }, encodings: { data: 'base64' },
  }
  assert.equal(gradeFiles({ fileTask: task }, answer({ data: 'abc' })).status, 'pass')
  assert.equal(gradeFiles({ fileTask: task }, answer({ data: 'YWJj' })).status, 'fail')
  const config = { inputs: {}, outputs: { 'package.json': '{}' } }
  assert.throws(() => validateFileTask({ ...config, outputMode: 'open' }), /fixed/)
  validateFileTask({ ...config, outputMode: 'fixed' })
})
