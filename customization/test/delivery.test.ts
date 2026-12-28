import { validateBundle } from '../src/bundle-files.ts'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import { installations } from '../src/codex.ts'
import { componentDigest } from '../src/components.ts'
import { pluginPlan } from '../src/plugins.ts'
import { dependencyLock, deliverBundle, exportSkill, nativeProject, portableOrigin, type Reinstall } from '../src/delivery.ts'
import { mcpPaths, portableMcpConfig } from '../src/mcp.ts'
import { inspectZip } from '../src/deploy.ts'
import { verifyInstall } from '../src/verify-install.ts'
import { pinnedLauncher } from './native-fixture.ts'

const info = {
  harnessBin: '/private/vendor/codex',
  checks: ['private-expected-answer'],
  output: 'private-output',
}
const origin = {
  id: 'example/inspect@1.0.0',
  version: '1.0.0',
  author: 'Example',
  license: 'MIT',
  source: 'examples/inspect',
  credentials: 'private-key',
}
function skill(name: string): Skill {
  return {
    name,
    markdown: '---\nname: "' + name + '"\ndescription: Inspect an example.\n---\n\nReview this example.\n',
    summary: 'private-summary',
  }
}
const base = skill('review')
const helpers = {
  'references/guide/示例.md': '参考数据。\n',
  'scripts/inspect.py': 'raise RuntimeError("never execute during installation")\n',
  LICENSE: 'Fixture license\n',
}
const extra = { ...skill('inspect'), files: helpers, origin, goal: 'private-goal', trial: 'private-trial' }

function combination(): Skill[] {
  const entry = 'scripts/inspect.py'
  return [
    {
      ...base,
      markdown: base.markdown + 'Read .agents/skills/inspect/' + entry + '\n',
      requires: [{ name: 'inspect' }, { name: 'examples', optional: true }],
      derivedFrom: {
        id: 'public/review@1.0.0',
        version: '1.0.0',
        source: 'https://example.org/review',
        upstreamId: 'demo/source@0.1.0',
        license: 'MIT',
      },
      history: [{ name: 'review', sha256: 'ab'.repeat(32), summary: 'private-history' }],
    },
    {
      ...extra,
      files: { ...helpers },
      kind: 'tool',
      entry,
      markdown: extra.markdown + 'Run ' + entry + '\n',
      runtime: { harness: 'codex', python: '3', packages: [] },
    },
  ]
}

type Install = Parameters<Reinstall>[0]
async function assertEmptyProject({ project }: Install) {
  assert.deepEqual(await readdir(project), [])
}

test('the selected bundle restores every file and publishes only portable metadata', async (t) => {
  let staged = ''
  const archive = await deliverBundle(
    [base, extra],
    '1.2.3',
    t.signal,
    async (input) => {
      staged = input.project
      assert.equal(input.harnessBin, info.harnessBin)
      assert.equal(input.version, '1.2.3')
      assert.equal(input.name, base.name)
      assert.deepEqual(input.names, ['review', 'inspect'])
      assert.deepEqual(await readdir(staged), ['.agents'])
      const directory = join(staged, '.agents', 'skills')
      assert.deepEqual((await readdir(directory)).sort(), ['inspect', 'review'])
      assert.equal(await readFile(join(directory, 'review', 'SKILL.md'), 'utf8'), base.markdown)
      assert.equal(await readFile(join(directory, 'inspect', 'SKILL.md'), 'utf8'), extra.markdown)
      for (const [path, body] of Object.entries(helpers))
        assert.equal(await readFile(join(directory, 'inspect', path), 'utf8'), body)
    },
    info,
  )
  await assert.rejects(stat(staged), { code: 'ENOENT' })
  const files = unzipSync(archive)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  assert.deepEqual(manifest, {
    harness: 'codex',
    harnessVersion: '1.2.3',
    plugins: pluginPlan([base, extra], 'codex'),
    dependencyLock: dependencyLock([base, extra]),
    components: [
      {
        name: 'review',
        kind: 'skill',
        sha256: componentDigest(base),
        path: 'skills/review',
        files: ['SKILL.md'],
      },
      {
        name: 'inspect',
        kind: 'skill',
        sha256: componentDigest(extra),
        path: 'skills/inspect',
        files: ['SKILL.md', ...Object.keys(helpers).sort()],
        origin: {
          id: origin.id,
          version: origin.version,
          author: 'Example',
          license: 'MIT',
          source: 'examples/inspect',
        },
      },
    ],
  })
  assert.equal('decision' in manifest, false)
  assert.equal('checked' in manifest, false)
  assert.equal('passed' in manifest, false)
  assert.equal('limitations' in manifest, false)
  const paths = ['README.md', 'manifest.json']
  for (const component of manifest.components) {
    for (const file of component.files) paths.push(component.path + '/' + file)
    assert.ok(strFromU8(files['README.md']).includes('.agents/skills/' + component.name + '/'))
  }
  assert.deepEqual(Object.keys(files).sort(), paths.sort())
  assert.match(strFromU8(files['README.md']), /卸载/)
  assert.doesNotMatch(strFromU8(files['README.md']), /只检查了示例/)
  for (const content of Object.values(files)) assert.doesNotMatch(strFromU8(content), /private/)
})

test('locks dependencies and repeats a task using only the restored component contract and bytes', async (t) => {
  const [consumer, provider] = combination()
  const original = consumer.markdown
  const digest = componentDigest(provider)
  const checks: string[] = []
  const verify = Object.assign(
    async ({ names }: Install) => {
      // Mutating the original planner objects must not change what the task sees.
      consumer.markdown = 'private-change'
      provider.files!['scripts/inspect.py'] = 'private-code'
      names!.pop()
    },
    { verifyRemoved: assertEmptyProject },
  )
  const archive = await deliverBundle([consumer, provider], '1.2.3', t.signal, verify, {
    ...info,
    onCheck: (step, status) => checks.push(step + ':' + status),
    async smoke(restored) {
      const [review, inspect] = restored
      assert.deepEqual(review.requires, [
        { name: 'inspect', sha256: digest },
        { name: 'examples', optional: true },
      ])
      assert.equal(review.markdown, original)
      assert.deepEqual(review.derivedFrom, consumer.derivedFrom)
      assert.deepEqual(review.history, [{ name: 'review', sha256: 'ab'.repeat(32) }])
      assert.deepEqual(inspect.runtime, provider.runtime)
      assert.deepEqual(inspect.files, helpers)
      assert.equal(componentDigest(inspect), digest)
      assert.doesNotMatch(JSON.stringify(restored), /private/)
      return { status: 'pass', reason: 'private-grade' }
    },
  })
  assert.deepEqual(checks, ['install:pass', 'smoke:pass', 'remove:pass'])
  const files = unzipSync(archive)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  // Package manifest records only stable installation/component facts; policy & scores live in the report.
  assert.equal(manifest.policy, undefined)
  const [review, inspect] = manifest.components
  assert.equal(review.derivedFrom.source, 'https://example.org/review')
  assert.equal(inspect.kind, 'tool')
  assert.equal(inspect.entry, 'scripts/inspect.py')
  assert.equal(review.requires[0].sha256, inspect.sha256)
  assert.equal(inspect.sha256, digest)
  assert.equal(inspect.origin.license, 'MIT')
  assert.equal(strFromU8(files[inspect.path + '/LICENSE']), helpers.LICENSE)
  assert.equal(review.sha256, componentDigest({ ...consumer, markdown: original, requires: review.requires }))
  assert.match(strFromU8(files['README.md']), /安装/)
  for (const content of Object.values(files)) assert.doesNotMatch(strFromU8(content), /private/)
})

test('a standalone export declares missing dependencies while a complete bundle must resolve them', async (t) => {
  const [consumer, provider] = combination()
  const files = unzipSync(exportSkill(consumer))
  const [entry] = JSON.parse(strFromU8(files['manifest.json'])).components
  assert.deepEqual(entry.requires, consumer.requires)
  assert.deepEqual(entry.derivedFrom, consumer.derivedFrom)
  assert.equal(entry.sha256, componentDigest(consumer))
  assert.doesNotMatch(strFromU8(files['manifest.json']), /private/)
  const verify = async () => assert.fail('invalid bundle must fail before installation')
  await assert.rejects(deliverBundle([consumer], '1.2.3', t.signal, verify, info), /缺少必需组件/)
  await assert.rejects(
    deliverBundle([consumer, provider], '1.2.3', t.signal, verify, {
      ...info,
      harness: 'pi',
    }),
    /需要 codex/,
  )
  consumer.requires![0].sha256 = '0'.repeat(64)
  await assert.rejects(deliverBundle([consumer, provider], '1.2.3', t.signal, verify, info), /版本.*冲突/)
})

for (const harness of ['pi', 'opencode', 'deepseek-harness'] as const) {
  test(harness + ' compares the ZIP MCP bytes before inspection and rejects residual configuration', async (t) => {
    const service: Skill = { ...extra, kind: 'mcp', entry: 'scripts/inspect.py' }
    const skills = [base, service]
    const { archive, project } = mcpPaths(harness)
    const config = Buffer.from(portableMcpConfig(skills, harness))
    let installed: Skill[] | undefined
    const verify: Reinstall = Object.assign(async (input: Install) => {
      assert.ok(input.mcpConfig && config.equals(input.mcpConfig))
      for (const replacement of [undefined, Buffer.from(''), Buffer.from(config.toString().replace('bwrap', 'other'))])
        await assert.rejects(nativeProject({ ...input, mcpConfig: replacement }, 'installed', harness), /MCP.*不一致/)
      await assert.rejects(nativeProject({ ...input, skills: [base, extra] }, 'installed', harness), /MCP.*不一致/)
      const current = await nativeProject(input, 'installed', harness)
      installed = structuredClone(current.skills)
      assert.doesNotMatch(JSON.stringify(installed), /private-/)
      assert.deepEqual(current.names, ['review', 'inspect'])
      // The native probe gets its own copy. Mutations cannot change the ZIP.
      input.mcpConfig.fill(0)
      current.skills[1].files!['scripts/inspect.py'] = 'mutated'
    }, {
      async verifyRemoved(input: Install) {
        assert.equal(input.mcpConfig, undefined)
        assert.deepEqual(input.skills, installed)
        const removed = await nativeProject(input, 'removed', harness)
        assert.deepEqual(removed, { names: input.names, instructions: undefined, skills: [] })
        await assert.rejects(nativeProject({ ...input, mcpConfig: config }, 'removed', harness), /MCP.*不一致/)
        const stale = join(input.project, project)
        await mkdir(dirname(stale), { recursive: true })
        await writeFile(stale, config)
        await assert.rejects(nativeProject(input, 'removed', harness), /卸载.*残留/)
        await unlink(stale)
        if (dirname(stale) !== input.project) await rmdir(dirname(stale))
      },
    })
    const zip = await deliverBundle(skills, '1.2.3', t.signal, verify, {
      ...info, harness,
      async smoke(restored) {
        assert.equal(restored[1].kind, 'mcp')
        assert.deepEqual(restored[1].files, helpers)
        return { status: 'pass', reason: 'synthetic' }
      },
    })
    assert.deepEqual(installed, inspectZip(zip).skills)
    assert.ok(config.equals(unzipSync(zip)[archive]))
  })
}

test('a verification process leaving new activation files behind blocks release', async (t) => {
  const checks: string[] = []
  const verify = Object.assign(async () => {}, {
    async verifyRemoved(input: Install) {
      await writeFile(join(input.project, 'opencode.jsonc'), '{}')
    },
  })
  await assert.rejects(deliverBundle([base], '1.2.3', t.signal, verify, {
    ...info, harness: 'opencode', onCheck: (step, status) => checks.push(step + ':' + status),
  }), /不一致/)
  assert.deepEqual(checks, ['install:pass', 'remove:fail'])
})

test('tampered bytes, symlinks or unexpected files fail before any task is repeated', async (t) => {
  for (const change of ['corrupt', 'link', 'add']) {
    const checks: string[] = []
    await assert.rejects(
      deliverBundle(
        [extra],
        '1.2.3',
        t.signal,
        async ({ project }) => {
          const dir = join(project, '.agents/skills/inspect')
          const file = join(dir, 'scripts/inspect.py')
          if (change === 'add') return writeFile(join(dir, 'other.py'), '')
          await unlink(file)
          if (change === 'link') await symlink('../LICENSE', file)
          else await writeFile(file, 'different')
        },
        {
          ...info,
          onCheck: (step, status) => checks.push(step + ':' + status),
          smoke: async () => assert.fail('no task should have run'),
        },
      ),
      /不一致/,
    )
    assert.deepEqual(checks, ['install:fail'])
  }
})

test('a business verdict preserves the installed archive for repair, an interrupted check does not', async (t) => {
  for (const status of ['fail', 'uncertain', 'error'] as const) {
    const checks: string[] = []
    const verify = Object.assign(async () => {}, { verifyRemoved: assertEmptyProject })
    const delivery = deliverBundle([base], '1.2.3', t.signal, verify, {
      ...info,
      onCheck: (step, result) => checks.push(step + ':' + result),
      smoke: async () => {
        if (status === 'error') throw new Error('私有输出 private-answer')
        return { status, reason: 'private-grade' }
      },
    })
    if (status === 'error') {
      await assert.rejects(delivery, (error: Error) => /代表性任务/.test(error.message) && !/private/.test(error.message))
    } else {
      const bytes = await delivery
      assert.ok(unzipSync(bytes)['manifest.json'])
    }
    assert.deepEqual(checks, [
      'install:pass',
      status === 'fail' ? 'smoke:fail' : 'smoke:uncertain',
      'remove:pass',
    ])
  }
})

test('a cancelled repeat discards the project and cannot turn incomplete checks into passes', async () => {
  let staged = ''
  const checks: string[] = []
  const controller = new AbortController()
  const verify = Object.assign(
    async ({ project }: Install) => {
      staged = project
    },
    {
      verifyRemoved: async () => assert.fail('no new native process should start'),
    },
  )
  await assert.rejects(
    deliverBundle([base], '1.2.3', controller.signal, verify, {
      ...info,
      onCheck: (step, status) => checks.push(step + ':' + status),
      async smoke() {
        controller.abort()
        return { status: 'pass', reason: 'cancelled before verdict' }
      },
    }),
    { name: 'AbortError' },
  )
  assert.deepEqual(checks, ['install:pass'])
  await assert.rejects(stat(staged), { code: 'ENOENT' })
})

test('no business commission skips answering and native removal failure blocks release', async (t) => {
  const checks: string[] = []
  const verify = Object.assign(async () => {}, {
    async verifyRemoved(input: Install) {
      await assertEmptyProject(input)
      throw new Error('unexpected project skill')
    },
  })
  await assert.rejects(
    deliverBundle([base], '1.2.3', t.signal, verify, {
      ...info,
      onCheck: (step, status) => checks.push(step + ':' + status),
    }),
    /unexpected project skill/,
  )
  assert.deepEqual(checks, ['install:pass', 'remove:fail'])
})

test('a launcher changed during smoke blocks the removal probe and delivery', async (t) => {
  let changed = false
  const checks: string[] = []
  const verify: Reinstall = async (input) => assert.equal(input.launcher, '/private/bwrap')
  verify.verifyRemoved = async () => assert.fail('unexpected launcher')
  await assert.rejects(deliverBundle([base], '1.2.3', t.signal, verify, {
    ...info,
    checkedLauncher() {
      if (changed) throw new Error('Bubblewrap changed')
      return '/private/bwrap'
    },
    async smoke() {
      changed = true
      return { status: 'pass', reason: 'ok' }
    },
    onCheck: (step, status) => checks.push(step + ':' + status),
  }), /Bubblewrap changed/)
  assert.deepEqual(checks, ['install:pass', 'smoke:pass', 'remove:fail'])
})

test('local and credential-bearing origin references never enter a download', async (t) => {
  const minimal = { id: origin.id, version: origin.version }
  assert.deepEqual(portableOrigin({ ...minimal, author: undefined }), minimal)
  for (const value of ['../private', '/home/user', 'secret?api=key', 'private\nname']) {
    assert.throws(() => portableOrigin({ ...origin, id: value }), /来源/)
    assert.throws(() => portableOrigin({ ...origin, upstreamId: value }), /来源/)
  }
  for (const source of [
    '/private/plugins',
    'docs/../../private',
    'http://example.invalid/',
    'https://user:secret@example.invalid/x',
    'https://example.invalid/x?token=y',
    'https://example.invalid/x#token',
    'docs/file?token',
  ]) {
    const selected = { ...extra, origin: { ...origin, source } }
    await assert.rejects(
      deliverBundle([selected], '1.2.3', t.signal, async () => assert.fail(), info),
      /来源/,
    )
    const [consumer] = combination()
    assert.throws(() => exportSkill({ ...consumer, derivedFrom: { ...minimal, source } }), /来源/)
  }
})

test(
  'the selected native version discovers every component restored from the real ZIP',
  {
    skip: !process.env.HG_CODEX_BIN && 'set HG_CODEX_BIN to the native Codex executable',
  },
  async (t) => {
    const choices = installations()
    assert.ok(choices.length)
    const { bin, version } = choices[1] ?? choices[0]
    const launcher = pinnedLauncher(t, 'codex', version)
    const checks: string[] = []
    const archive = await deliverBundle(combination(), version, t.signal, verifyInstall, {
      ...info,
      harnessBin: bin,
      checkedLauncher: () => launcher,
      onCheck: (step, status) => checks.push(step + ':' + status),
    })
    assert.equal(JSON.parse(strFromU8(unzipSync(archive)['manifest.json'])).harnessVersion, version)
    assert.deepEqual(checks, ['install:pass', 'remove:pass'])
  },
)

test('the bundle validator rejects ambiguous names, metadata and helper paths before staging', () => {
  assert.throws(() => validateBundle([]))
  assert.throws(() => validateBundle([base, base]))
  assert.throws(() => validateBundle([{ ...base, name: '../review' }]))
  assert.throws(() => validateBundle([{ ...base, name: 'different' }]))
  assert.throws(() =>
    validateBundle([{ ...base, markdown: base.markdown.replace('description:', 'other:') }]),
  )
  for (const path of [
    'SKILL.md',
    '../escape',
    '/references/file.md',
    'references/../../escape.md',
    'references//x.md',
    'references/./x.md',
    'references/SKILL.md',
    'references/.env.txt',
    'references/a\\b.txt',
    'references/CON.txt',
    'scripts/a.sh',
    'scripts/.git/hook.py',
    'C:/scripts/a.py',
    '.codex/config.toml',
    'cordis.patch.yml',
    'deepseek-mcp.yml',
    'harnessgrad-mcp.yml',
  ])
    assert.throws(() => validateBundle([{ ...base, files: { [path]: 'example' } }]), /路径/, path)
  assert.throws(() => validateBundle([{ ...base, files: { 'references/a.txt': 'x\0y' } }]))
  assert.throws(() =>
    validateBundle([{ ...base, files: { 'references/A.md': 'a', 'references/a.md': 'b' } }]),
  )
  assert.throws(() => validateBundle([{ ...base, files: { 'scripts/a.py': 'a', 'scripts/a.py/b.py': 'b' } }]))
})

test('verification failure and cancellation discard the staging project', async (t) => {
  let staged = ''
  await assert.rejects(
    deliverBundle(
      [base],
      '1.2.3',
      t.signal,
      async ({ project }) => {
        staged = project
        throw new Error('verification failed')
      },
      info,
    ),
    /verification failed/,
  )
  await assert.rejects(stat(staged), { code: 'ENOENT' })
  const controller = new AbortController()
  await assert.rejects(
    deliverBundle(
      [base],
      '1.2.3',
      controller.signal,
      async ({ project }) => {
        staged = project
        controller.abort()
      },
      info,
    ),
    { name: 'AbortError' },
  )
  await assert.rejects(stat(staged), { code: 'ENOENT' })
})
