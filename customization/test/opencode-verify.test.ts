import assert from 'node:assert/strict'
import { nativeFixture, pinnedLauncher } from './native-fixture.ts'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import { deliverBundle } from '../src/delivery.ts'
import { runOpenCodeActor } from '../src/opencode-actor.ts'
import { opencodeInstallation } from '../src/opencode-runtime.ts'
import { verifyOpenCodeInstall } from '../src/opencode-verify.ts'
import { verifyPiInstall } from '../src/pi-verify.ts'

const native = nativeFixture('opencode')
const review: Skill = {
  name: 'review',
  summary: 'Fixture',
  markdown: '---\nname: review\ndescription: Review a sample.\n---\n\nCheck the input.\n',
}

async function fixture(t: TestContext) {
  const project = await mkdtemp(join(tmpdir(), 'hg-check-project-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const folder = join(project, '.agents/skills/review')
  await mkdir(folder, { recursive: true })
  const file = join(folder, 'SKILL.md')
  await writeFile(file, review.markdown)
  const input = { project, name: review.name, signal: t.signal }
  return { folder, file, input }
}

test('clean install checks reject config files, substituted components and links before CLI startup', async (t) => {
  const { file, input } = await fixture(t)
  const config = join(input.project, 'opencode.json')
  await writeFile(config, '{"plugins":["unexpected"]}')
  for (const verify of [verifyPiInstall, verifyOpenCodeInstall]) {
    await assert.rejects(verify(input), /清单/)
    await assert.rejects(verify({ ...input, names: ['review', 'review'] }), /清单/)
    await assert.rejects(verify({ ...input, names: ['../review'] }), /清单/)
  }
  await rm(config)
  await writeFile(file, review.markdown + 'changed')
  for (const verify of [verifyPiInstall, verifyOpenCodeInstall])
    await assert.rejects(verify({ ...input, skills: [review] }), /清单/)
  await rm(file)
  await symlink('/etc/passwd', file)
  for (const verify of [verifyPiInstall, verifyOpenCodeInstall]) await assert.rejects(verify(input), /清单/)
})

test('OpenCode removal checks require a manifest, honor cancellation and refuse leftovers', async (t) => {
  const { input } = await fixture(t)
  const stop = new Error('stop')
  await assert.rejects(
    verifyOpenCodeInstall.verifyRemoved({ ...input, signal: AbortSignal.abort(stop) }),
    (error) => error === stop,
  )
  await assert.rejects(verifyOpenCodeInstall.verifyRemoved({ ...input, names: [] }), /清单/)
  await assert.rejects(verifyOpenCodeInstall.verifyRemoved(input), /卸载/)
})

test('native OpenCode loads the restored project, uses its skills in a trial and verifies removal', native, async (t) => {
  const { bin, version } = opencodeInstallation()
  const launcher = pinnedLauncher(t, 'opencode', version)
  const policy: Skill = {
    name: 'project-rule', kind: 'instruction', summary: 'Rule',
    markdown: '---\nname: project-rule\ndescription: Review reports.\n---\n\n请用中文回答。\n',
  }
  const script = {
    ...review,
    files: { 'scripts/example.py': 'raise RuntimeError("installation must never execute me")\n' },
    runtime: { harness: 'opencode' as const },
  }
  const checks: string[] = []
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    const call = requests.push(await text(req)) === 1
    const tool = { index: 0, id: 'read-1', type: 'function', function: { name: 'skill', arguments: '{"id":"review"}' } }
    const delta = call ? { role: 'assistant', tool_calls: [tool] } : { role: 'assistant', content: '已检查。' }
    const chunk = {
      id: 'review-' + requests.length, object: 'chat.completion.chunk', created: 1, model: 'probe',
      choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const archive = await deliverBundle([policy, script], version, t.signal, verifyOpenCodeInstall, {
    harness: 'opencode', harnessBin: bin, decision: 'check', checked: 0, passed: 0, limitations: [],
    checkedLauncher: () => launcher,
    onCheck: (step, status) => checks.push(step + ':' + status),
    async smoke(skills) {
      const answer = await runOpenCodeActor({
        harnessBin: bin, harnessVersion: version, launcher, skills, prompt: '检查示例。', signal: t.signal, onActivity() {},
        model: { apiKey: 'synthetic-credential', model: 'probe', baseUrl: 'http://127.0.0.1:' + address.port + '/v1/' },
      })
      const loaded = answer.skillReads?.join(',') === 'project-rule,review' && answer.output === '已检查。'
      return { status: loaded ? 'pass' : 'fail', reason: '检查原生项目指令和技能。' }
    },
  })
  assert.ok(archive.length > 0)
  assert.equal(requests.length, 2)
  assert.match(requests[0], /请用中文回答/)
  assert.match(requests[1], /Check the input/)
  assert.deepEqual(checks, ['install:pass', 'smoke:pass', 'remove:pass'])
})

test('native OpenCode rejects an undiscoverable skill despite the expected directory existing', native, async (t) => {
  const { folder, file, input } = await fixture(t)
  await writeFile(file, 'No skill frontmatter or description.\n')
  await assert.rejects(verifyOpenCodeInstall(input), /未能读取/)
  await assert.rejects(verifyOpenCodeInstall({ ...input, harnessBin: '/bin/sh' }), /未安装/)
  await rm(folder, { recursive: true })
  await verifyOpenCodeInstall.verifyRemoved(input)
  assert.deepEqual(await readdir(join(input.project, '.agents/skills')), [])
})
