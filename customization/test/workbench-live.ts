import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Run, Skill } from '../contract.ts'
import { answerAdapters } from '../src/answer-adapters.ts'
import { answerRuntimes, launcherFor } from '../src/answer-runtimes.ts'
import { example, type Runtime } from '../src/config.ts'
import { deliverBundle, type DeliveryEnvironment } from '../src/delivery.ts'
import { deliveryReport, deliveryVerified } from '../src/delivery-report.ts'
import type { ActorWire, Harness } from '../src/harness.ts'
import { mcpScript } from '../src/designer-mcp.ts'
import { Tryouts } from '../src/tryout.ts'
import { Workbenches } from '../src/workbench.ts'

const skills: Skill[] = [{
  name: 'report-policy', kind: 'instruction', summary: '报告规则',
  markdown: '---\nname: report-policy\ndescription: 报告输出规则。\n---\n\n使用报告编号 X712。\n',
}, {
  name: 'binary-receipt', summary: '报告',
  markdown: '---\nname: binary-receipt\ndescription: 制作本地报告。\n---\n\n使用 scripts/report.py 生成报告，scripts/picks.py 读取订单。\n',
  files: {
    'scripts/picks.py': `#!/usr/bin/python3
import json
from pathlib import Path
assert Path.cwd() == Path('/work')
assert Path(__file__).stat().st_mode & 0o111 == 0o100
assert not (Path(__file__).parents[1] / 'SKILL.md').stat().st_mode & 0o111
orders = json.loads(Path('orders.json').read_text())
picks = [row['order'] for row in orders if row['ready']]
Path('picks.json').write_text(json.dumps(picks))
`,
    'scripts/report.py': `import os, socket
from pathlib import Path
assert not os.access(__file__, os.W_OK) and not os.access('AGENTS.md', os.W_OK)
assert not any(Path(p).exists() for p in ['/run/model.sock', '/run/inputs', '/opt/pi', '/opt/opencode', '/opt/deepseek-harness'])
assert not any(Path(p).exists() for p in ['/tools', '/repo', '/run/component.sock', '/run/task.sock'])
assert not os.getenv('HG_TASK_TOOLS_ROOT')
assert not os.getenv('HG_HARNESS_INSTALL_ROOT') and not os.getenv('DSH_ACTOR_KEY')
assert socket.socket().connect_ex(('127.0.0.1', 7240)) != 0
output = Path('reports')
output.mkdir(exist_ok=True)
(output / '报告.bin').write_bytes(Path('data.bin').read_bytes()[::-1])
print('private terminal output')
`,
  },
}]

export function chatReply(res: ServerResponse, index: number, tool?: { name: string; args: object }, output = '已处理。') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const id = 'call_' + index
  const delta = tool ? { tool_calls: [{ type: 'function', index: 0, id,
    function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: output }
  function frame(delta: object, finish_reason: string | null = null) {
    const chunk = { id, object: 'chat.completion.chunk', created: 1, model: 'glm-5.3-flash',
      choices: [{ index: 0, delta, finish_reason }] }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }
  frame({ role: 'assistant', reasoning_content: 'private-thinking' })
  frame(delta)
  frame({}, tool ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
}

export const workbenchMcp: Skill = {
  name: 'case-tool', kind: 'mcp', summary: '大写', entry: 'scripts/server.py',
  markdown: '---\nname: case-tool\ndescription: Convert text to uppercase.\n---\nUse the native tool.\n',
  files: { 'scripts/server.py': mcpScript('case-tool', 'Uppercase.', 'def handle(text):\n    return text.upper()') },
}

export async function tryInstalledMcp(t: TestContext, bench: Awaited<ReturnType<typeof nativeWorkbench>>) {
  const { home, run, runtime, digest, archive, requests } = bench
  const tryouts = new Tryouts(home)
  try {
    const delivery = { run, runtime, digest, projectId: digest, archive: () => archive }
    const { id } = tryouts.start(delivery, { action: 'start', archiveSha256: digest, prompt: '使用本地工具。', inputs: {} })
    while (tryouts.busy) await delay(60, undefined, { signal: t.signal })
    const attempt = tryouts.state(delivery, id).selected
    assert.equal(attempt?.state, 'completed', attempt?.message)
    assert.equal(requests.length, 2)
    assert(requests[1].payload.includes('CHECKED-ENTRY'))
  } finally {
    await tryouts.close()
  }
}

export function workbenchPackage(t: TestContext) {
  const packages = mkdtempSync(join(tmpdir(), 'hg-workbench-package-'))
  const metadata = join(packages, 'toy_dist-1.10.dist-info')
  mkdirSync(metadata)
  writeFileSync(join(metadata, 'METADATA'), 'Metadata-Version: 2.2\nName: Toy_Dist\nVersion: 1.10\n\n')
  const module = join(packages, 'toy_dist.py')
  writeFileSync(module, 'def answer(n): return n * 3\n')
  const previous = process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
  process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = packages
  t.after(() => {
    if (previous === undefined) delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
    else process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = previous
    rmSync(packages, { recursive: true, force: true })
  })
  const component = {
    name: 'calculate', summary: '汇总',
    markdown: '---\nname: calculate\ndescription: 计算总额。\n---\n\n使用 scripts/total.py 写出汇总。\n',
    runtime: { packages: ['toy-dist>=1.9,<2'] },
    files: {
      'scripts/units.txt': '7',
      'scripts/total.py': '#!/usr/bin/python3\nfrom pathlib import Path\nimport os, toy_dist\n' +
        'output = Path.cwd() / "total.txt"\nos.chdir("/")\n' +
        'units = int(Path(__file__).with_name("units.txt").read_text())\n' +
        'output.write_text(str(toy_dist.answer(units)))\n',
    },
  }
  return { component, packages, module, command: '.agents/skills/calculate/scripts/total.py' }
}

// Real delivery archive and CLI. The only model endpoint is this loopback fixture.
export async function nativeWorkbench(t: TestContext, harness: Harness,
    respond: (res: ServerResponse, index: number) => void, wire: ActorWire = 'openai-completions',
    taskEnvironments?: DeliveryEnvironment[], components: Skill[] = skills) {
  const home = mkdtempSync(join(tmpdir(), 'hg-workbench-'))
  const benches = new Workbenches(home)
  const requests: { path?: string; auth?: string; payload: string }[] = []
  const server = createServer(async (req, res) => {
    const payload = await text(req)
    respond(res, requests.push({ payload, path: req.url, auth: req.headers.authorization }))
  })
  t.after(async () => {
    await benches.close()
    server.close()
    server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const model = {
    model: wire === 'openai-responses' ? 'gpt-5.4' : 'glm-5.3-flash', thinkingLevel: 'default' as const,
    apiKey: 'private-loopback-test-key', baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
  }
  const runtime: Runtime = {
    ...answerRuntimes(), actor: model, planner: model,
    status: { mode: 'offline', actor: model.model, planner: model.model, available: true, example, harnesses: [] },
  }
  const [entry] = runtime.binaries![harness]
  assert.ok(entry, 'Native runtime was installed but failed the sandbox probe')
  const [version, bin] = entry
  const report = deliveryReport(harness, version, components)
  const delivery: NonNullable<Run['delivery']> = { report }
  const archive = Buffer.from(await deliverBundle(components, version, t.signal, answerAdapters[harness].verify, {
    harness, harnessBin: bin, checkedLauncher: () => launcherFor(runtime, harness, version),
    report, taskEnvironments, nativeProbes: true,
    onCheck(step, status) { delivery[step] = status },
  }))
  const digest = report.archiveSha256!
  const run: Run = {
    id: 'delivery', title: 'Report', goal: 'Review', stage: 'ready', mode: 'offline', createdAt: 1, updatedAt: 2,
    harness, harnessVersion: version, actorWireApi: wire, planner: model.model, actor: model.model, activities: [],
    delivery: { ...delivery, archiveSha256: digest, status: deliveryVerified(report) ? 'ready' : 'unverified' },
  }
  const open = async () => new URL((await benches.open(run, runtime, digest, () => archive)).url)
  return { requests, home, benches, run, runtime, archive, digest, report, open, stop: () => benches.stop(run.id, digest) }
}
