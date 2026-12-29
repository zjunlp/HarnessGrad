import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { strFromU8, unzipSync } from 'fflate'
import { registerRegistry } from '../src/registry.ts'
import { readPublished, registryCatalog } from '../src/registry-store.ts'
import { assembleProposal, componentDigest, validateComponent, validateStoredComponent } from '../src/components.ts'
import { prepareSkillDependencies } from '../src/dependency-runtime.ts'
import { dependencyStatus } from '../src/dependency-check.ts'
import { exportSkill } from '../src/delivery.ts'
import { verifyInventory } from '../src/registry-inventory.ts'
import { importSkills } from '../src/registry-source.ts'
import { authorComponent } from '../src/designer-components.ts'
import { designTool } from '../src/designer.ts'
import { RunCatalog } from '../src/run-catalog.ts'
import type { RegistryEntry } from '../src/registry-contract.ts'
import type { Workflow } from '../src/workflow.ts'
import type { Skill } from '../contract.ts'
import { wheel } from './wheel-fixture.ts'

const endpoint = '/api/customization/library'
const local = { kind: 'local' as const, source: 'sample' }
const project = { ...local, scope: 'project' }
const sample =
  '---\nname: sample\ndescription: Sample processing\n---\n\nRead layout.csv and run scripts/helper.py.\n'
const release = (key: string) => ({
  confirmedPublic: true,
  selected: [{ key, source: 'https://example.org/source', license: 'MIT', author: 'Example' }],
})

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-library-check-'))
  const home = join(root, 'owner')
  const imports = join(root, 'imports')
  const folder = join(imports, 'sample')
  const shared = join(root, 'team')
  const marker = join(root, 'invoked')
  const env = process.env
  process.env = {
    ...env,
    HG_CUSTOMIZATION_DIR: home,
    HG_CUSTOMIZATION_PROJECT_LIBRARY: shared,
    HG_CUSTOMIZATION_IMPORT_DIR: imports,
    HG_CUSTOMIZATION_IMPORT_BYTES: '1048576',
  }
  const binary = Buffer.from([0, 255, 3, 4, 19])
  mkdirSync(join(folder, 'tests'), { recursive: true })
  mkdirSync(join(folder, 'scripts'))
  writeFileSync(join(folder, 'SKILL.md'), sample)
  writeFileSync(join(folder, 'layout.csv'), 'result,value\n')
  writeFileSync(join(folder, 'scripts/helper.py'), 'open(' + JSON.stringify(marker) + ', "w").close()\n')
  writeFileSync(join(folder, 'tests/original.py'), 'private archive source')
  writeFileSync(join(folder, 'input.dat'), binary)
  writeFileSync(join(folder, '.env'), 'excluded contents')
  const start = () => {
    const app = Fastify()
    registerRegistry(
      app,
      {
        records: { get: (id: string) => ({ id }) },
        runtime: { status: {} },
      } as unknown as Workflow,
      async () => assert.fail(),
      async () => assert.fail(),
    )
    const get = (path: string, id = 'project') => app.inject(endpoint + path + '?projectId=' + id)
    const post = (path: string, payload: object = {}) =>
      app.inject({
        method: 'POST',
        url: endpoint + '/' + path + '?projectId=project',
        payload,
      })
    t.after(() => app.close())
    return { get, post, close: () => app.close() }
  }
  t.after(() => {
    process.env = env
    const invoked = existsSync(marker)
    rmSync(root, { recursive: true, force: true })
    assert.equal(invoked, false)
  })
  return { root, home, folder, imports, shared, binary, start, ...start() }
}

const published = { reviewed: true }

test('declared tool permissions stay intact in drafts and cannot be activated', async (t) => {
  const fx = fixture(t)
  const markdown = sample.replace('name: sample', 'name: sample\nallowed-tools: Read Write Edit')
  writeFileSync(join(fx.folder, 'SKILL.md'), markdown)
  const preview = (await fx.post('inspect', local)).json().components[0]
  assert.equal(preview.problem, undefined)
  assert.match(preview.inventory.dependencies.restrictions.join(' '), /allowed-tools/)
  const response = await fx.post('import', local)
  assert.equal(response.statusCode, 200, response.body)
  const [entry] = response.json().entries
  assert.equal(entry.availability.status, 'blocked')
  assert.match(entry.availability.reasons.join(' '), /allowed-tools/)
  const skill = (await fx.get('/' + entry.key)).json().skill
  assert.equal(skill.markdown, markdown)
  assert.throws(() => validateComponent(skill), /allowed-tools/)
  assert.throws(() => validateComponent({ ...skill, dependencies: undefined }), /头部/)
  assert.equal((await fx.post(entry.key + '/publish', published)).statusCode, 409)
  assert.equal((await fx.get('/' + entry.key + '/download')).statusCode, 409)
})

test('personal originals survive sharing and revision changes without entering the install tree', async (t) => {
  const fx = fixture(t)
  const initial = await fx.post('inspect', local)
  assert.equal(initial.json().components[0].availability.status, 'unverified')
  const response = await fx.post('import', project)
  assert.equal(response.statusCode, 200, response.body)
  const [entry]: RegistryEntry[] = response.json().entries
  assert.equal(entry.availability?.status, 'ready')
  assert.equal(entry.hasOriginals, true)
  const path = '/' + entry.key
  const original = path + '/originals'
  const detail = await fx.get(path)
  assert.doesNotMatch(detail.body, /private archive source|excluded contents|cHJpdmF0ZSBhcmNoaXZl/)
  assert.equal(detail.json().skill.files['layout.csv'], 'result,value\n')
  assert.equal(detail.json().skill.files['input.dat'], undefined)
  assert.equal((await fx.get(original, 'other')).statusCode, 404)
  assert.equal((await fx.post(entry.key + '/publish', published)).statusCode, 200)
  assert.deepEqual((await fx.post(entry.key + '/update')).json().created, [])
  const first = await fx.get(original)
  assert.equal(first.statusCode, 200, first.body)
  assert.match(first.headers['cache-control'] as string, /no-store/)
  const contents = unzipSync(first.rawPayload)
  const index = JSON.parse(strFromU8(contents['index.json']))
  assert.deepEqual(
    index.files.map((row: { path: string }) => row.path),
    ['input.dat', 'tests/original.py'],
  )
  for (const item of index.files) {
    assert.match(item.stored, /^originals\/\d+\.bin$/)
    assert.equal(item.sha256, createHash('sha256').update(contents[item.stored]).digest('hex'))
  }
  assert.ok(fx.binary.equals(contents[index.files[0].stored]))
  assert.deepEqual(Object.keys(contents).sort(), [
    'README.txt',
    'index.json',
    'originals/1.bin',
    'originals/2.bin',
  ])
  assert.doesNotMatch(
    readFileSync(join(fx.shared, 'library.sqlite')).toString('latin1'),
    /original\.py|input\.dat|\.env/,
  )
  const download = unzipSync((await fx.get(path + '/download')).rawPayload)
  assert.ok(download['skills/sample/layout.csv'])
  assert.doesNotMatch(
    JSON.stringify(Object.keys(download)) + strFromU8(download['manifest.json']),
    /tests\/|input.dat|\.env|archive/,
  )
  const distributed = unzipSync((await fx.post('release', release(entry.key))).rawPayload)
  assert.doesNotMatch(strFromU8(distributed['index.json']), /input.dat|\.env|archive/)
  assert.deepEqual(Object.keys(unzipSync(distributed['sample-1.0.0.zip'])), Object.keys(download))

  writeFileSync(join(fx.folder, 'input.dat'), Buffer.from([9, 9, 9]))
  const next = (await fx.post(entry.key + '/update')).json()
  assert.equal(next.created.length, 1)
  assert.equal(next.entries[0].version, '1.0.1')
  assert.equal(next.entries[0].componentSha256, entry.componentSha256)
  assert.notDeepEqual((await fx.get('/' + next.created[0] + '/originals')).rawPayload, first.rawPayload)
  await fx.close()
  process.env.HG_CUSTOMIZATION_DIR = join(fx.root, 'peer')
  const peer = fx.start()
  const peerDetail = await peer.get(path)
  assert.equal(peerDetail.statusCode, 200)
  assert.doesNotMatch(peerDetail.body, /input.dat|original\.py|\.env|hasOriginals/)
  assert.equal((await peer.get(original)).statusCode, 404)
  process.env.HG_CUSTOMIZATION_DIR = fx.home
  const resumed = fx.start()
  assert.equal((await resumed.post(entry.key + '/withdraw')).statusCode, 200)
  assert.deepEqual((await resumed.get(original)).rawPayload, first.rawPayload)
})

test('package requirements allow selection for preparation without implying readiness for use or distribution', async (t) => {
  const fx = fixture(t)
  const spec = 'example-tool>=1.2,<2'
  mkdirSync(join(fx.folder, 'lib'))
  const helper = 'import example_tool\nraise RuntimeError("never execute on import")\n'
  writeFileSync(join(fx.folder, 'lib/setup_report.py'), helper)
  writeFileSync(join(fx.folder, 'scripts/requirements.txt'), spec + '\n')
  const reply = await fx.post('import', local)
  assert.equal(reply.statusCode, 200, reply.body)
  const [draft]: RegistryEntry[] = reply.json().entries
  assert.equal(draft.availability?.status, 'unverified')
  assert.deepEqual(draft.component?.dependencies?.packages, [spec])
  assert.ok(draft.availability!.reasons.join(' ').includes(spec))
  const path = '/' + draft.key
  const skill: Skill = (await fx.get(path)).json().skill
  validateStoredComponent(skill)
  assembleProposal([skill], 'codex')
  assert.throws(() => validateComponent(skill), /example-tool/)
  assert.throws(() => exportSkill(skill), /example-tool/)
  assert.equal((await fx.post(draft.key + '/publish', published)).statusCode, 200)
  assert.equal(readPublished(draft.id)!.markdown, skill.markdown)
  assert.equal((await fx.get(path + '/download')).statusCode, 409)
  assert.equal((await fx.post('release', release(draft.key))).statusCode, 400)
  assert.equal((await fx.get(path)).json().entry.availability.status, 'unverified')
  assert.equal(registryCatalog()[0].id, draft.id)
  const active = readPublished(draft.id)!
  const changed = { ...active, dependencies: { ...active.dependencies!, packages: ['example-tool'] } }
  assert.notEqual(componentDigest(changed), componentDigest(active))
  const edited = authorComponent(
    { name: 'derived', summary: 'edit', deriveFrom: active.origin!.id },
    new Map(),
    () => active,
  )
  assert.deepEqual(edited.dependencies, active.dependencies)
  assembleProposal([edited], 'codex')

  const source = join(fx.root, 'wheels')
  mkdirSync(source)
  process.env.HG_CUSTOMIZATION_WHEELHOUSE = source
  writeFileSync(join(source, 'example_tool-1.4-py3-none-any.whl'), wheel('example_tool', '1.4', 'value = 1'))
  const [prepared] = await prepareSkillDependencies([active], { allowDownload: false })
  assert.equal(dependencyStatus(prepared).status, 'ready')
  const [restored] = await importSkills({ kind: 'zip', source: '' }, '', exportSkill(prepared))
  assert.deepEqual(restored.skill.dependencies, active.dependencies)
  assert.equal(restored.skill.files?.['lib/setup_report.py'], helper)
  assert.equal(restored.componentSha256, componentDigest(active))
})

test('the published component uses its shared manifest until a derivative removes or replaces it', async (t) => {
  const fx = fixture(t)
  rmSync(join(fx.folder, 'scripts/helper.py'))
  writeFileSync(join(fx.folder, 'requirements.txt'), 'common == 2\n')
  for (const name of ['reader', 'writer']) {
    mkdirSync(join(fx.folder, 'lib', name), { recursive: true })
    writeFileSync(join(fx.folder, 'lib', name, 'requirements.txt'), name + ' == 1\n')
  }
  const response = await fx.post('import', local)
  assert.equal(response.statusCode, 200, response.body)
  const [entry]: RegistryEntry[] = response.json().entries
  assert.deepEqual(entry.component?.dependencies?.packages, ['common==2'])
  assert.equal((await fx.post(entry.key + '/publish', published)).statusCode, 200)
  const runCatalog = new RunCatalog(registryCatalog(), 'project', 'codex')
  const model = { model: 'fixture', apiKey: 'offline-example', baseUrl: 'https://example.invalid' }
  const { parse } = designTool({ model, runCatalog, previous: [], examples: [] })
  const reason = 'Use only the reader.'
  const [original] = (await parse({ reason, catalogIds: [entry.id] })).skills
  assert.deepEqual(original.dependencies?.packages, ['common==2'])
  const draft = { name: 'local-reader', summary: reason, deriveFrom: entry.id }
  const [minimal] = (await parse({ reason, author: [{ ...draft, remove: ['requirements.txt'] }] })).skills
  assert.deepEqual(minimal.dependencies?.packages ?? [], [])
  assert.ok(minimal.dependencies?.notes.length)
  assert.equal(componentDigest(minimal), componentDigest({ ...minimal, dependencies: undefined }))
  validateComponent(minimal)
  const reader = runCatalog.originals(entry.id).files.find(file => file.target === 'lib/reader/requirements.txt')
  assert.ok(reader)
  const copy = [{ catalogId: entry.id, path: reader.path, target: 'requirements.txt' }]
  const [selected] = (await parse({ reason, author: [{ ...draft, copy }] })).skills
  assert.deepEqual(selected.dependencies?.packages, ['reader==1'])
  assert.deepEqual(readPublished(entry.id)?.dependencies?.packages, ['common==2'])
})

test('unparsed requirements stay visible during offline use, without relaxing integrity checks or permissions', async (t) => {
  const fx = fixture(t)
  writeFileSync(join(fx.folder, 'requirements.txt'), '-r indirect.txt\n')
  const next = await fx.post('import', local)
  assert.equal(next.json().entries[0].availability.status, 'unverified')
  assert.equal((await fx.post(next.json().created[0] + '/publish', published)).statusCode, 200)
  const selected = readPublished(next.json().entries[0].id)!
  assert.ok(selected.dependencies?.notes.length)
  validateComponent(selected)
  const [item] = await importSkills(local, fx.imports)
  verifyInventory(item.skill, item.inventory, item.archive)
  assert.throws(() => verifyInventory(item.skill, item.inventory, {}), /原件/)
  assert.throws(
    () => verifyInventory({ ...item.skill, markdown: 'edited' }, item.inventory, item.archive),
    /清单/,
  )
  writeFileSync(join(fx.folder, 'SKILL.md'), sample + '\nNo network access is needed. Never run uv run.\n')
  const dependencies = { python: [], packages: [], network: true, services: [], commands: ['uv'], notes: [] }
  writeFileSync(join(fx.folder, 'component.json'), JSON.stringify({ kind: 'skill', dependencies }))
  const blocked = await fx.post(next.json().created[0] + '/update')
  const entry = blocked.json().entries[0]
  assert.equal(entry.availability.status, 'blocked')
  assert.match(entry.availability.reasons.join(' '), /联网/)
  assert.match(entry.availability.reasons.join(' '), /uv/)
})

test('archived scripts stay out of the installed content and do not block available components', async (t) => {
  const fx = fixture(t)
  const value = 'echo inert'
  writeFileSync(join(fx.folder, 'scripts/batch.sh'), value)
  const res = await fx.post('import', local)
  assert.equal(res.statusCode, 200, res.body)
  const [entry]: RegistryEntry[] = res.json().entries
  assert.equal(entry.availability?.status, 'unverified')
  assert.match(entry.availability!.reasons.join(' '), /Shell/)
  assert.equal((await fx.post(entry.key + '/publish', published)).statusCode, 200)
  const detail = await fx.get('/' + entry.key)
  assert.equal(detail.json().skill.files['scripts/batch.sh'], undefined)
  const contents = unzipSync((await fx.get('/' + entry.key + '/originals')).rawPayload)
  const row = JSON.parse(strFromU8(contents['index.json'])).files.find(
    (r: { path: string }) => r.path === 'scripts/batch.sh',
  )
  assert.equal(strFromU8(contents[row.stored]), value)
  assert.equal(readPublished(entry.id)?.files?.['scripts/batch.sh'], undefined)
})

test('explicit runtime declarations remain reviewable and cannot widen the available environment', async (t) => {
  const fx = fixture(t)
  writeFileSync(
    join(fx.folder, 'component.json'),
    JSON.stringify({
      kind: 'tool',
      entry: 'scripts/helper.py',
      runtime: { packages: ['example-tool==1.4'] },
    }),
  )
  const preview = (await fx.post('inspect', local)).json().components[0]
  assert.equal(preview.availability.status, 'unverified')
  assert.match(preview.availability.reasons.join(' '), /example-tool==1.4/)
  const reply = await fx.post('import', local)
  assert.equal(reply.statusCode, 200, reply.body)
  const [entry]: RegistryEntry[] = reply.json().entries
  assert.equal(entry.availability?.status, 'unverified')
  assert.equal((await fx.post(entry.key + '/publish', published)).statusCode, 200)
  const usable = readPublished(entry.id)!
  assert.deepEqual(usable.runtime?.packages, ['example-tool==1.4'])
  assert.throws(() => validateComponent({ ...usable, kind: 'mcp' }), /MCP.*标准库/)
  const derived = authorComponent(
    { name: 'derived', summary: 'edit', deriveFrom: entry.id, runtime: { packages: ['unapproved'] } },
    new Map(),
    () => usable,
  )
  assert.deepEqual(derived.runtime?.packages, ['unapproved'])
  assert.throws(() => validateComponent(derived), /unapproved/)
  const added = { ...usable, runtime: { packages: ['example-tool @ https://example.org/'] } }
  assert.throws(() => validateStoredComponent(added), /依赖声明/)
  writeFileSync(
    join(fx.folder, 'component.json'),
    JSON.stringify({
      kind: 'tool',
      entry: 'scripts/helper.py',
      runtime: { python: '>=3.999' },
    }),
  )
  const next = await fx.post(entry.key + '/update')
  assert.equal(next.statusCode, 200, next.body)
  assert.equal(next.json().entries[0].availability.status, 'blocked')
  assert.equal(registryCatalog()[0].id, entry.id)
})

test('undeclared requirements prevent selection and export', () => {
  const incomplete: Skill = {
    name: 'sample',
    markdown: sample,
    summary: 'sample',
    files: {
      'requirements.txt': 'example-tool>=1.3\n',
      'layout.csv': 'a,b',
      'scripts/helper.py': 'pass',
    },
  }
  assert.throws(() => assembleProposal([incomplete], 'codex'), /未纳入清单/)
  assert.throws(() => exportSkill(incomplete), /未纳入清单/)
})
