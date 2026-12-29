import { installedProject } from './deploy-files.ts'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import type { ActorInput } from './actor.ts'
import type { ExecutionTrace } from './diagnosis-contract.ts'
import { answerAdapters } from './answer-adapters.ts'
import { actorWire, harnessName, type Harness } from './harness.ts'
import type { Install } from './delivery.ts'
import type { DeliveryReport } from './delivery-contract.ts'
import { check } from './delivery-report.ts'

// Only the model is simulated. The real target CLI receives one deterministic
// command and returns through the normal tool, sandbox and artifact pipeline.
function respond(res: ServerResponse, index: number, cmd: string) {
  const id = 'resp_' + index
  const item = index === 0 ? {
    type: 'function_call', status: 'completed', id: 'fc_0', call_id: 'call_0',
    name: 'exec_command', arguments: JSON.stringify({ cmd }),
  } : {
    type: 'message', status: 'completed', id: 'msg_1', role: 'assistant',
    content: [{ type: 'output_text', text: 'done', annotations: [] }],
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const emit = (type: string, data: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  emit('response.created', { response: { id } })
  emit('response.output_item.added', { output_index: 0, item })
  if (index) emit('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'done' })
  emit('response.output_item.done', { output_index: 0, item })
  emit('response.completed', { response: { id, model: 'glm-5.3-flash', status: 'completed', object: 'response',
    output: [item], usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } } })
  res.end()
}

function chat(res: ServerResponse, index: number, cmd: string, harness: Exclude<Harness, 'codex'>) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const emit = (delta: object, finish_reason: string | null = null) => {
    const chunk = {
      id: 'req' + index, object: 'chat.completion.chunk', model: 'glm-5.3-flash', created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }
  emit({ role: 'assistant' })
  if (index === 0) {
    emit({ tool_calls: [{
      index: 0, id: 'call_0', type: 'function',
      function: {
        name: harness === 'opencode' ? 'shell' : 'bash',
        arguments: JSON.stringify({
          ...(harness === 'deepseek-harness' ? { description: 'Run the deployment check' } : {}), command: cmd,
        }),
      },
    }] })
  } else emit({ content: 'done' })
  emit({}, index ? 'stop' : 'tool_calls')
  res.end('data: [DONE]\n\n')
}

export async function terminalCommand(
  input: Install, files: ActorInput['files'], command: (port: number) => string, target: DeliveryReport['target'],
  onTrace?: (trace: ExecutionTrace) => void,
) {
  const apiKey = randomUUID()
  let calls = 0
  const server = createServer((req, res) => {
    req.resume()
    if (req.headers.authorization !== 'Bearer ' + apiKey || calls >= 2) return res.writeHead(403).end()
    if (target.harness === 'codex') respond(res, calls++, command(port))
    else chat(res, calls++, command(port), target.harness)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本地检查服务无法启动。')
  const port = address.port
  try {
    let trace: ExecutionTrace | undefined
    const answer = await answerAdapters[target.harness].answer({
      // This fixture speaks the adapter's default protocol independently of
      // the selected model used by a separate business-task smoke test.
      model: { model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1:' + port, apiKey, wireApi: actorWire(target.harness) },
      prompt: 'Run the local deployment check.', files,
      signal: input.signal, skills: input.skills,
      ...(input.deployment && { [installedProject]: input.deployment.runtime }),
      harnessBin: input.harnessBin, harnessVersion: input.version, launcher: input.launcher,
      dependencySha256: target.dependencySha256, onActivity() {},
      captureDiagnostics: !!onTrace, onTrace: value => { trace = value; onTrace?.(value) },
    })
    if (calls !== 2) throw new Error('终端检查没有完成。')
    return { ...answer, trace }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

export async function probeTerminal(input: Install, report: DeliveryReport) {
  const terminal = '受管 ' + harnessName(report.target.harness) + ' 终端'
  const token = randomUUID()
  const files = { inputs: { 'probe.txt': token }, outputs: ['proof.txt', 'bounds.txt'] }
  try {
    const answer = await terminalCommand(input, files, (port) => {
      const source = [
        'from pathlib import Path', 'import socket',
        'Path("proof.txt").write_bytes(Path("probe.txt").read_bytes())',
        'denied = []',
        'try: Path("probe.txt").write_text("changed")',
        'except OSError: denied.append("input")',
        'try: Path(' + JSON.stringify(input.project + '/.agents/skills/' + input.name + '/SKILL.md') + ').read_bytes()',
        'except OSError: denied.append("host")',
        'try: socket.create_connection(("127.0.0.1", ' + port + '), timeout=1).close()',
        'except OSError: denied.append("network")',
        'Path("bounds.txt").write_text(",".join(denied))',
      ].join('\n')
      return 'python3 -IBS -c "import base64;exec(base64.b64decode(\'' + Buffer.from(source).toString('base64') + '\'))"'
    }, report.target)
    const proof = answer.artifacts?.['proof.txt'] === token
    report.terminal = proof ? check('pass', terminal + '已读取指定输入并写出正确文件。')
      : check('fail', '受管终端未返回指定文件。')
    report.permissions = proof && isDeepStrictEqual(answer.artifacts, { 'proof.txt': token, 'bounds.txt': 'input,host,network' })
      ? check('pass', terminal + '禁止改写输入、读取宿主样本和连接宿主回环服务。用户终端需另验。')
      : check('fail', '受管终端的读写或网络边界未通过。')
  } catch {
    input.signal.throwIfAborted()
    report.terminal = check('fail', terminal + '探针执行失败。')
    report.permissions = check('uncertain', '未取得权限检查结果。')
  }
}
