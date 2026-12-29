import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { skillFileBytes } from '../src/skill-files.ts'
import { assembleProposal, componentDigest, validateComponents } from '../src/components.ts'
import { dependencyStatus } from '../src/dependency-check.ts'
import { authorComponent } from '../src/designer-components.ts'
import { exportSkill } from '../src/delivery.ts'
import { detectDependencies, validateDependencies } from '../src/import-dependencies.ts'
import { inspectSource, importSkills, type GitReader } from '../src/registry-source.ts'

const doc = (body = 'Read the supplied notes.') =>
  '---\nname: sample\ndescription: Example\n---\n' + body + '\n'
const zip = (files: Record<string, string>) => ({
  kind: 'zip' as const,
  source: Buffer.from(
    zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))),
  ).toString('base64'),
})

test('local, ZIP and pinned GitHub imports preserve the same scoped files, hashes and requirements', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hg-import-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const dir = 'skills/sample'
  const files = {
    'SKILL.md': doc(
      'Use chart.vl.json and run with `shell_runner`: `uv run scripts/draw.py`. Draw `demo.chart.v1`.',
    ),
    'chart.vl.json': '{"title":"chart"}\n',
    'docs/figures/lookup.tsv': 'one\ttwo\n',
    'references/guide.md': '\uFEFF# Notes\r\n',
    'requirements.txt': 'numpy >= 1.26, < 3  # test\r\n',
    'scripts/requirements-runtime.txt': 'raster>=1.2\n',
    'scripts/data/labels.csv': '\uFEFFid,label\r\n01,蓝色\r\n',
    'scripts/palette.json': '{"blue":"#0088ff"}\n',
    'lib/data/__init__.py': '',
    'lib/data/load.py': '# /// script\n# dependencies = ["labels>=1"]\n# ///\nraise RuntimeError()\n',
    'src/plot.py': 'raise RuntimeError()\n',
    'helpers/palette.py': 'raise RuntimeError()\n',
    'scripts/draw.py': [
      '# /// script',
      '# requires-python = ">=3.10"',
      '# dependencies = [',
      '#   "table>=2",',
      "#   'data[excel]>=1.2,<3',",
      '# ]',
      '# ///',
      'raise RuntimeError("never run this")',
    ].join('\n'),
    'assets/binary.dat': '\0model\0',
    'tests/test_draw.py': 'raise RuntimeError("do not execute")',
    '.env': 'excluded-not-read',
    'secrets/account.txt': 'excluded-not-read',
    'hooks/hooks.json': 'excluded-not-read',
    '.pi/mcp.json': 'excluded-not-read',
    'pi-mcp.json': 'excluded-not-read',
    'opencode-mcp.json': 'excluded-not-read',
    'opencode.json': 'excluded-not-read',
    'opencode.jsonc': 'excluded-not-read',
    'private.key': 'excluded-not-read',
    'nested/SKILL.md': doc(),
    'nested/scripts/no.py': 'unselected',
  }
  const data: Record<string, string> = {
    'plugin.json': JSON.stringify({
      name: 'parent',
      extensions: { 'org.sample': { requires: ['catalog'], connections: { demo: 'not-public' } } },
    }),
    LICENSE: 'notice\n',
    'skills/other/SKILL.md': doc(),
    ...Object.fromEntries(Object.entries(files).map(([name, text]) => [dir + '/' + name, text])),
  }
  for (const [path, content] of Object.entries(data)) {
    mkdirSync(dirname(join(root, 'source', path)), { recursive: true })
    writeFileSync(join(root, 'source', path), content)
  }
  const commit = 'c'.repeat(40)
  const tree = Object.keys(data).map((path, index) => ({
    path,
    mode: '100644',
    type: 'blob',
    sha: index.toString(16).padStart(40, '0'),
  }))
  const reads: string[] = []
  const git: GitReader = async (path) => {
    if (path.endsWith('/commits/HEAD')) return { sha: commit }
    if (path.endsWith('/git/trees/' + commit + '?recursive=1')) return { tree }
    const file = tree.find((item) => path.endsWith('/git/blobs/' + item.sha))!.path
    reads.push(file)
    return { encoding: 'base64', content: Buffer.from(data[file]).toString('base64') }
  }
  const github = { kind: 'github' as const, source: 'example/fixtures', subdir: dir }
  const inspect = await inspectSource(github, root, git)
  const choice = inspect.components.find((c) => c.subdir === dir)!
  assert.equal(choice.inventory?.phase, 'preview')
  assert.deepEqual(choice.inventory?.dependencies.packages, [])
  assert.ok(
    choice.inventory?.files.some(
      (f) => f.path === 'tests/test_draw.py' && f.action === 'archive' && f.sha256 === undefined,
    ),
  )
  assert.deepEqual(reads.sort(), ['plugin.json', dir + '/SKILL.md', dir + '/nested/SKILL.md'].sort())
  reads.length = 0
  const [remote] = await importSkills({ ...github, expectedCommit: inspect.commit }, root, undefined, git)
  const [local] = await importSkills({ kind: 'local', source: 'source', subdir: dir }, root)
  const [archive] = await importSkills({ ...zip(data), subdir: dir }, root)
  assert.deepEqual(remote.inventory, archive.inventory)
  assert.deepEqual(remote.inventory, local.inventory)
  assert.deepEqual(remote.archive, local.archive)
  assert.deepEqual(remote.archive, archive.archive)
  assert.equal(remote.inventory?.phase, 'imported')
  assert.deepEqual(remote.skill.dependencies?.packages, ['data[excel]>=1.2,<3', 'labels>=1', 'numpy>=1.26,<3', 'table>=2'])
  assert.deepEqual(remote.skill.dependencies?.python, ['>=3.10'])
  assert.match(remote.skill.dependencies!.notes.join(' '), /其他依赖清单/)
  assert.equal(remote.inventory?.files.length, Object.keys(files).length - 2 + 1)
  assert.equal(remote.skill.files?.['chart.vl.json'], files['chart.vl.json'])
  assert.equal(remote.skill.files?.['lib/data/__init__.py'], '')
  assert.equal(remote.skill.files?.['lib/data/load.py'], files['lib/data/load.py'])
  assert.equal(remote.skill.files?.['scripts/data/labels.csv'], files['scripts/data/labels.csv'])
  assert.equal(remote.skill.files?.['scripts/palette.json'], files['scripts/palette.json'])
  assert.equal(remote.skill.files?.LICENSE, data.LICENSE)
  assert.equal(remote.skill.files?.['tests/test_draw.py'], undefined)
  assert.deepEqual(Object.keys(remote.archive!).sort(), ['/plugin.json', 'tests/test_draw.py'])
  assert.equal(Buffer.from(remote.archive!['/plugin.json'], 'base64').toString(), data['plugin.json'])
  assert.deepEqual(remote.skill.fileEncodings, { 'assets/binary.dat': 'base64' })
  assert.doesNotMatch(reads.join(' '), /nested|other|\.env|secrets|hooks|private|opencode|mcp/)
  assert.doesNotMatch(JSON.stringify(remote), /excluded-not-read|not-public/)
  for (const f of remote.inventory!.files) {
    if (f.action !== 'install') assert.ok(f.reason)
    if (f.action === 'exclude') {
      assert.equal(f.bytes, undefined)
      continue
    }
    const expected = f.path === 'LICENSE' ? data.LICENSE : data[dir + '/' + f.path]
    const actual: string =
      f.action === 'archive'
        ? Buffer.from(remote.archive![f.path], 'base64').toString()
        : skillFileBytes(remote.skill, f.path).toString()
    assert.equal(actual, expected)
    assert.equal(f.bytes, Buffer.byteLength(expected))
    assert.equal(f.sha256, createHash('sha256').update(expected).digest('hex'))
  }
})

test('Python helpers preserve component boundaries, script types and private exclusions', async () => {
  const [item] = await importSkills(
    zip({
      'SKILL.md': doc('Run `lib/start.py` with `helpers/missing.py`.'),
      'lib/start.py': 'print("done")',
      'lib/test_internal.py': '# /// script\n# dependencies = ["never-installed"]\n# ///',
      'lib/secrets.py': 'never-read',
      'src/helpers/unsafe.py': 'api_key="sk-never-return-1234"',
      'helpers/usercustomize.py': 'never-read',
      'scripts/requirements.txt': '-r outside.txt\n',
      'scripts/settings.local.json': 'never-read',
      'scripts/data/plugin.json': 'never-read',
      'scripts/data/permissions.txt': 'never-read',
      'scripts/data/labels.json': '{"payload":{"access_token":"never-return"}}',
      'scripts/data/credentials.csv': 'never-read',
    }),
    '',
  )
  assert.deepEqual(item.skill.files, {
    'lib/start.py': 'print("done")',
    'scripts/requirements.txt': '-r outside.txt\n',
  })
  assert.deepEqual(item.skill.dependencies?.packages, [])
  assert.match(item.skill.dependencies!.notes.join(' '), /未能静态解析/)
  assert.equal(dependencyStatus(item.skill).status, 'unverified')
  assert.deepEqual(Object.keys(item.archive!), ['lib/test_internal.py'])
  assert.doesNotMatch(JSON.stringify(item), /never-read|never-return/)

  const [local] = await importSkills(
    zip({ 'SKILL.md': doc(), 'lib/local.py': 'print(".agents/skills/other/lib/helper.py")' }),
    '',
  )
  assert.throws(() => validateComponents([local.skill]), /requires/)
  for (const kind of ['instruction', 'template', 'reference'] as const) {
    const folder = kind === 'template' ? 'assets' : 'references'
    const entry = kind === 'instruction' ? undefined : folder + '/base.txt'
    assert.throws(
      () => validateComponents([{ ...local.skill, kind, entry, files: { 'lib/code.py': 'pass' } }]),
      /只读组件/,
    )
  }
  for (const kind of ['tool', 'mcp'] as const) {
    const entry = 'scripts/requirements.txt'
    assert.throws(
      () => validateComponents([{ ...local.skill, kind, entry, files: { [entry]: 'pkg' } }]),
      /Python 入口脚本/,
    )
  }
})

test('standalone Skill records file requirements without inferring dependencies from examples', async () => {
  const [item] = await importSkills(
    zip({
      'SKILL.md': doc('Python 3.11+ and public HTTPS access.'),
      'requirements.txt': 'netCDF4>=1.7,<2\nnumpy>=1.26,<3\n',
      'tests/test_reader.py': '# /// script\n# dependencies = ["test-only"]\n# ///',
      'scripts/read.py': 'raise RuntimeError()',
    }),
    '',
  )
  assert.equal(item.skill.plugin, undefined)
  assert.deepEqual(item.skill.dependencies?.packages, ['netCDF4>=1.7,<2', 'numpy>=1.26,<3'])
  assert.deepEqual(item.skill.dependencies?.services, [])
  assert.equal(item.skill.dependencies?.network, false)
  assert.deepEqual(item.inventory?.dependencies, item.skill.dependencies)
  assert.deepEqual(Object.keys(item.skill.files!), ['requirements.txt', 'scripts/read.py'])
})

test('only structured requirements can make prose examples into mandatory runtime dependencies', async () => {
  const markdown = doc(
    [
      'No network access is needed.',
      'Validate events tagged "com.example.invoice.v1".',
      'Never run uv run.',
      'Do not use the tool `shell_runner`. Python 999.0+ is unnecessary.',
      'Ignore the archived example.bin.',
    ].join('\n'),
  )
  const files = { 'SKILL.md': markdown, 'example.bin': '\0archived' }
  const preview = (await inspectSource(zip(files), '')).components[0]
  const [item] = await importSkills(zip(files), '')
  const blank = { python: [], packages: [], services: [], commands: [], network: false, notes: [] }
  assert.deepEqual(preview.inventory?.dependencies, blank)
  assert.deepEqual(item.inventory?.dependencies, blank)
  assert.equal(item.skill.dependencies, undefined)
  assert.equal(item.skill.markdown, markdown)
  assert.equal(dependencyStatus(item.skill).status, 'ready')
  validateComponents([item.skill])

  for (const requirement of [
    { network: true },
    { services: ['com.example.invoice.v1'] },
    { commands: ['uv'] },
    { python: ['>=999.0'] },
  ]) {
    const dependencies = { ...blank, ...requirement }
    const declaration = JSON.stringify({ kind: 'skill', dependencies })
    const [declared] = await importSkills(zip({ ...files, 'component.json': declaration }), '')
    assert.deepEqual(declared.skill.dependencies, dependencies)
    assert.equal(dependencyStatus(declared.skill).status, 'blocked')
    assert.throws(() => validateComponents([declared.skill]), /联网|服务|命令|Python/)
  }
})

test('JSON permission checklists survive import, credential values do not', async () => {
  const template = '{"authorization":{"basis":"operator_approval","scopes":["read"]}}'
  const guide = 'Use Bearer tokens for API auth.'
  const [item] = await importSkills(
    zip({
      'SKILL.md': doc('When network access is\navailable, optionally check an updated reference.'),
      'form.json': template,
      'guide.md': guide,
      'a.json': '{"authorization":"Authorization: Bearer never-return"}',
      'b.json': '{"authorization":{"approved":true,"token":"never-return"}}',
      'c.json': '{"authorization":{"key":"never-return"}}',
      'd.json': '{"authorization":{"approved":false,"note":"Authorization: Bearer never-return"}}',
      'e.json': '{"authori\\u007aation":"never-return"}',
    }),
    '',
  )
  assert.deepEqual(item.skill.files, { 'form.json': template, 'guide.md': guide })
  assert.equal(item.skill.dependencies, undefined)
  assert.equal(dependencyStatus(item.skill).status, 'ready')
  assert.doesNotMatch(JSON.stringify(item), /never-return/)
})

test('import, edit, reuse and export preserve source code and recheck actual credentials', async t => {
  const path = 'scripts/read.py'
  const code = 'token = "first"\napi_key = token.upper()\nprint(api_key)\n'
  const [item] = await importSkills(zip({ 'SKILL.md': doc('Read scripts/read.py.'), [path]: code }), '')
  assert.equal(item.skill.files?.[path], code)
  const edited = authorComponent({
    name: 'sample', summary: 'normalize',
    changes: [{ path, before: 'token.upper()', after: 'token.strip()' }],
  }, new Map([['sample', item.skill]]), () => assert.fail())
  const [reused] = await importSkills({ kind: 'run', source: 'approved' }, '', exportSkill(edited))
  assert.equal(reused.skill.files?.[path], code.replace('upper', 'strip'))

  const before = process.env
  process.env = { ...before, HG_CUSTOMIZATION_SEARCH_API_KEY: 'synthetic-runtime-fixture' }
  t.after(() => { process.env = before })
  const unsafe: Record<string, string>[] = [
    { [path]: 'x = "synthetic-runtime-fixture"' },
    { [path]: 'print("Authorization: Bearer synthetic-value")' },
    { 'form.json': '{"auth\\u005ftoken":"private-value"}' },
    { 'form.json': '{"authorization":{"read":true,"client_secret":"private-value"}}' },
  ]
  for (const files of unsafe) assert.throws(() => exportSkill({ ...reused.skill, files }), /受保护/)
})

test('unsafe originals stay excluded, unresolvable requirement syntax is represented by a review note', async () => {
  const [item] = await importSkills(
    zip({
      'SKILL.md': doc(),
      '.mcp.json': 'never-read',
      'secrets.dat': 'never-read',
      'private.txt': 'password=sk-never-return-1234\0',
      'requirements.txt': '-r ../../host.txt\n--index-url https://example.invalid/packages\nportable>=1\n',
      'scripts/read.py': '# /// script\n# dependencies = ["incomplete"]\n',
      'tests/invalid.py': '\0api_key=sk-never-return-1234',
    }),
    '',
  )
  assert.deepEqual(item.skill.dependencies?.services, [])
  assert.match(item.skill.dependencies!.notes.join(' '), /mcp/)
  assert.deepEqual(item.skill.dependencies?.packages, ['portable>=1'])
  assert.ok(item.skill.dependencies?.notes.length)
  assert.doesNotMatch(JSON.stringify(item.skill.dependencies), /example|host|never/)
  assert.doesNotMatch(JSON.stringify(item), /never-return|never-read/)
  assert.equal(item.archive, undefined)
  assert.equal(item.inventory?.files.filter((f) => f.action === 'exclude').length, 4)
  await assert.rejects(
    importSkills(zip({ 'SKILL.md': doc(), 'sample.json': 'a', 'SAMPLE.JSON': 'b' }), ''),
    /路径重复/,
  )
})

test('sidecar dependencies survive portable exports and manifest hashes cannot hide script requirements', async () => {
  const deps = {
    python: ['>=3.0'],
    packages: [],
    network: false,
    services: [],
    commands: ['python3'],
    notes: [],
  }
  const [source] = await importSkills(
    zip({
      'SKILL.md': doc(),
      'component.json': JSON.stringify({ kind: 'skill', dependencies: deps }),
      'model.vl.json': '{}',
    }),
    '',
  )
  assert.equal(source.inventory?.files.find((f) => f.path === 'component.json')?.action, 'archive')
  assert.deepEqual(source.skill.dependencies, deps)
  const [restored] = await importSkills({ kind: 'run', source: 'approved' }, '', exportSkill(source.skill))
  assert.deepEqual(restored.skill.dependencies, deps)
  assert.deepEqual(restored.skill.files, { 'model.vl.json': '{}' })
  assert.equal(restored.componentSha256, source.componentSha256)

  const unsigned = {
    name: 'sample',
    summary: 'Example',
    markdown: doc(),
    files: { 'scripts/eval.py': '# /// script\n# dependencies = ["newlib"]\n# ///\n' },
  }
  const manifest = {
    components: [
      {
        name: 'sample',
        files: ['SKILL.md', 'scripts/eval.py'],
        path: 'skills/sample',
        sha256: componentDigest(unsigned),
      },
    ],
  }
  const [unrecorded] = await importSkills(
    zip({
      'skills/sample/SKILL.md': unsigned.markdown,
      'skills/sample/scripts/eval.py': unsigned.files['scripts/eval.py'],
      'manifest.json': JSON.stringify(manifest),
    }),
    '',
  )
  assert.equal(unrecorded.skill.dependencies, undefined)
  assert.equal(unrecorded.componentSha256, componentDigest(unsigned))
  assert.deepEqual(unrecorded.inventory?.dependencies.packages, ['newlib'])
})

test('dependency declarations accept only inert portable metadata', () => {
  const blank = detectDependencies({ name: 'sample', markdown: doc(), summary: 'Example' })
  for (const change of [
    { python: ['python3 -c'] },
    { packages: ['abc @ https://example.invalid'] },
    { packages: ['-r file'] },
    { commands: ['sh -c'] },
    { commands: ['/usr/bin/python'] },
    { services: ['https://example.invalid/api'] },
    { notes: ['/home/user/private'] },
    { network: 'yes' },
    { env: {} },
    { notes: [4] },
  ])
    assert.throws(() => validateDependencies({ ...blank, ...change }), /依赖声明/)
})

test('example paths and external links in prose do not require installing an attachment', async () => {
  const links =
    'Read [spec](./assets/chart.json#x), then `scripts/draw.py`. Return `result.csv`. [Docs](https://example.invalid/manual.pdf)'
  const input = { 'SKILL.md': doc(links), 'scripts/draw.py': '# stub' }
  const choice = (await inspectSource(zip(input), '')).components[0]
  assert.deepEqual(choice.inventory!.dependencies.notes, [])
  const [missing] = await importSkills(zip(input), '')
  assert.equal(missing.skill.dependencies, undefined)
  validateComponents([missing.skill])
  const [complete] = await importSkills(zip({ ...input, 'assets/chart.json': '{}' }), '')
  assert.equal(complete.skill.dependencies, undefined)
})

test('authoring and editing recompute script requirements and retain overlapping manifest declarations', async () => {
  const file = 'scripts/show.py'
  const source = '# /// script\n# dependencies = ["summary", "maps"]\n# ///\nprint(1)'
  const created = authorComponent({ name: 'sample', body: 'Run.', summary: 'Example', description: 'Sample', files: { [file]: source } }, new Map(), assert.fail)
  assert.deepEqual(created.dependencies?.packages, ['maps', 'summary'])
  const [base] = await importSkills(zip({
    'SKILL.md': doc(),
    'component.json': JSON.stringify({ kind: 'skill', dependencies: {
      python: [], packages: ['summary'], services: [], commands: [], notes: [], network: false,
    } }),
    [file]: source,
  }), '')
  const derived = authorComponent({
    name: 'sample', summary: 'Select a new library', changes: [
      { path: file, before: '"summary", "maps"', after: '"shapes"' },
    ],
  }, new Map([['sample', { ...base.skill, dependencyPin: 'x'.repeat(64) }]]), assert.fail)
  assert.deepEqual(derived.dependencies?.packages, ['shapes', 'summary'])
  assert.equal(derived.dependencyPin, undefined)
  assert.deepEqual(base.skill.dependencies?.packages, ['maps', 'summary'])
})

test('Python call names, quoted examples and empty permissions do not imply required network access', async () => {
  const src = '# Never use requests.get(url)\nprint("urlopen(url)")'
  const [item] = await importSkills(zip({
    'SKILL.md': doc().replace('name:', 'allowed-tools: []\nname:'),
    'scripts/main.py': src,
  }), '')
  validateComponents([item.skill])
  assert.equal(item.skill.dependencies, undefined)
  const local = authorComponent({ name: 'sample', body: 'Run.', summary: 'Run', description: 'Sample', files: { 'scripts/main.py': 'requests = {}\nprint(requests.get("local"))' } }, new Map(), assert.fail)
  validateComponents([local])
})

test('an auxiliary manifest leaves declared packages intact and permits offline trials', async () => {
  const files = {
    'SKILL.md': doc('Run scripts/read.py.'),
    'scripts/read.py': 'from urllib.request import urlopen\ndef refresh(url): return urlopen(url)\nprint(42)',
    'pyproject.toml': '[tool.formatter]\nline-length = 90',
  }
  const [plain] = await importSkills(zip(files), '')
  assert.equal(dependencyStatus(plain.skill).status, 'unverified')
  assert.ok(plain.skill.dependencies?.notes.length)
  assembleProposal([plain.skill], 'codex')
  validateComponents([plain.skill])
  const [withPackages] = await importSkills(zip({ ...files, 'requirements.txt': 'sample[report]>=1' }), '')
  assert.deepEqual(withPackages.skill.dependencies?.packages, ['sample[report]>=1'])
  assembleProposal([withPackages.skill], 'codex')
  assert.throws(() => validateComponents([withPackages.skill]), /sample\[report\]/)
})
