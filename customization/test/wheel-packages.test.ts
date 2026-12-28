import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import https from 'node:https'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Run, Skill } from '../contract.ts'
import { researchSession } from '../src/research.ts'
import { prepareCandidatePackages } from '../src/candidate-packages.ts'
import { applyFiles } from '../src/deploy-files.ts'
import { projectPackages, pythonLauncher } from '../src/deploy-python.ts'
import { componentDigest } from '../src/components.ts'
import { Records } from '../src/records.ts'
import { readSkill } from '../src/catalog.ts'
import { Registry, readPublished } from '../src/registry-store.ts'
import { bindDependencyLock, localReplacement, prepareAnalysisPackages, prepareSkillDependencies,
  resolveDependencies, skillPackageMounts, stageProjectDependencies } from '../src/dependency-runtime.ts'
import { requireDependencies } from '../src/dependency-check.ts'
import { ActorUnavailable } from '../src/trial-failure.ts'
import { wheel } from './wheel-fixture.ts'
import { packageFixture } from './native-fixture.ts'

const skill: Skill = {
  name: 'totals', summary: 'compute', markdown: '---\nname: totals\ndescription: sum\n---\nRun scripts/main.py',
  files: { 'scripts/main.py': 'import accumulator\nprint(accumulator.total)' },
  runtime: { packages: ['accumulator>=1'] },
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-wheel-test-'))
  const saved = process.env
  const directory = join(root, 'wheelhouse')
  mkdirSync(directory)
  process.env = { ...saved, HG_CUSTOMIZATION_DIR: join(root, 'storage'), HG_CUSTOMIZATION_WHEELHOUSE: directory }
  delete process.env.HG_CUSTOMIZATION_WHEEL_INDEX
  delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
  t.after(() => {
    process.env = saved
    rmSync(root, { recursive: true, force: true })
  })
  writeFileSync(join(directory, 'accumulator-1-py3-none-any.whl'), wheel('accumulator', '1', 'import part\ntotal = part.n', 'part>=2'))
  writeFileSync(join(directory, 'part-2-py3-none-any.whl'), wheel('part', '2', 'n=2'))
  return { root, directory }
}

test('a new direct dependency brings its transitive wheel to the actor, research and a fresh locked project', async t => {
  const { root, directory } = setup(t)
  const access = { authorize() { assert.fail('offline resolution must never query a package source') } }
  const prepared = await prepareSkillDependencies([skill], access)
  requireDependencies(prepared[0])
  const lock = resolveDependencies(prepared)
  assert.deepEqual(lock.components[0].packages.map(p => p.name), ['accumulator', 'part'])
  assert.ok(!JSON.stringify(lock).includes(root))
  await skillPackageMounts(root, prepared, lock.sha256)
  const run = (path: string) => execFileSync('/usr/bin/python3',
    ['-IBS', '-c', 'import sys; sys.path.append(sys.argv[1]); ' + skill.files!['scripts/main.py'], path],
    { encoding: 'utf8' }).trim()
  assert.equal(run(join(root, 'skill-packages')), '2')
  const research = await prepareAnalysisPackages(['accumulator>=1'], '/usr/bin/python3', join(root, 'analysis'), access)
  assert.equal(run(research.directory), '2')
  writeFileSync(join(directory, 'part-3-py3-none-any.whl'), wheel('part', '3', 'n=3'))
  const refreshed = await prepareSkillDependencies(prepared, access, true)
  assert.notEqual(resolveDependencies(refreshed).sha256, lock.sha256)
  assert.equal(resolveDependencies(prepared).sha256, lock.sha256)
  process.env.HG_CUSTOMIZATION_DIR = join(root, 'separate-project-cache')
  const restored: Skill[] = [{ ...skill }]
  bindDependencyLock(restored, JSON.parse(JSON.stringify(lock)))
  await prepareSkillDependencies(restored, access)
  const installed = stageProjectDependencies(restored, join(root, 'installed'))
  assert.deepEqual(installed.lock, lock)
  assert.equal(run(installed.paths.get('.agents/skills/totals/scripts/main.py')!), '2')
  writeFileSync(join(directory, 'part-2-py3-none-any.whl'), wheel('part', '2', 'n=9'))
  process.env.HG_CUSTOMIZATION_DIR = join(root, 'replacement-cache')
  await assert.rejects(prepareSkillDependencies(restored, access), /原锁/)
})

test('preparation does not use a different index or switch from a missing lock to a newer wheel', async t => {
  const { root, directory } = setup(t)
  const prepared = await prepareSkillDependencies([skill])
  const verified = resolveDependencies(prepared)
  const mounted = prepared[0].wheels!
  const store = join(process.env.HG_CUSTOMIZATION_DIR!, 'wheel-cache', mounted.sha256)
  writeFileSync(join(store, 'part.py'), 'n=4')
  // Losing verified bytes between preflight and launch is a host failure.
  await assert.rejects(skillPackageMounts(root, prepared, verified.sha256), ActorUnavailable)
  rmSync(directory, { recursive: true })
  delete process.env.HG_CUSTOMIZATION_WHEELHOUSE
  process.env.HG_CUSTOMIZATION_WHEEL_INDEX = 'https://example.com/simple'
  await assert.rejects(prepareSkillDependencies([skill], { authorize() { assert.fail('unexpected source') } }, true), /仅支持/)
  process.env.HG_CUSTOMIZATION_WHEEL_INDEX = 'https://pypi.org/simple'
  await assert.rejects(prepareSkillDependencies([skill], {}, true), /未授权/)
  const calls: URL[] = []
  await assert.rejects(prepareSkillDependencies([skill], { authorize(url) {
    calls.push(url)
    throw new Error('permission withdrawn')
  } }, true), /permission withdrawn/)
  assert.deepEqual(calls.map(url => url.href), ['https://pypi.org/simple/accumulator/'])
})

function mockSource(t: TestContext, onRequest?: (url: URL) => void) {
  delete process.env.HG_CUSTOMIZATION_RESEARCH
  delete process.env.HG_CUSTOMIZATION_WHEELHOUSE
  process.env.HG_CUSTOMIZATION_WHEEL_INDEX = 'https://pypi.org/simple'
  const files = new Map([
    ['accumulator', wheel('accumulator', '1', 'import part', 'part==1')],
    ['part', wheel('part', '1', 'n=1')],
  ])
  const received: string[] = []
  t.mock.method(https, 'get', (url: URL, _: unknown, done: (stream: Readable) => void) => {
    received.push(url.href)
    onRequest?.(url)
    const key = url.pathname.split('/')[2]
    const data = files.get(key)!
    const filename = key + '-1-py3-none-any.whl'
    const record = {
      filename, url: 'https://files.pythonhosted.org/packages/' + key + '/' + filename,
      hashes: { sha256: createHash('sha256').update(data).digest('hex') },
    }
    const body = url.hostname === 'pypi.org'
      ? JSON.stringify({ name: key, files: [record], meta: { 'api-version': '1.0' } })
      : data
    const response = Object.assign(Readable.from([body]), { statusCode: 200, headers: {} })
    done(response)
    return response
  })
  return { received, files }
}

test('controlled resolver authorizes every index and wheel request including indirect downloads', async t => {
  const { root, directory } = setup(t)
  const { received, files } = mockSource(t)
  const allowed: string[] = []
  const ready = await prepareSkillDependencies([skill], { authorize(url) { allowed.push(url.href) } })
  assert.deepEqual(allowed, received)
  assert.ok(received.includes('https://pypi.org/simple/part/'))
  assert.ok(received.includes('https://files.pythonhosted.org/packages/part/part-1-py3-none-any.whl'))
  assert.equal(ready[0].wheels?.source, 'pypi')
  const lock = resolveDependencies(ready)
  assert.equal(lock.components[0].packages.length, 2)
  const calls = received.length
  delete process.env.HG_CUSTOMIZATION_WHEEL_INDEX
  const cached = await prepareSkillDependencies([skill])
  assert.deepEqual(resolveDependencies(cached), lock)
  // A different installation has only an offline copy of the pinned wheels.
  process.env.HG_CUSTOMIZATION_DIR = join(root, 'mirror-cache')
  process.env.HG_CUSTOMIZATION_WHEELHOUSE = directory
  for (const [name, data] of files) writeFileSync(join(directory, name + '-1-py3-none-any.whl'), data)
  const mirror = await prepareSkillDependencies(ready)
  assert.deepEqual(resolveDependencies(mirror), lock)
  assert.equal(received.length, calls)

  // A grant revoked after the top-level lookup stops the next actual send.
  delete process.env.HG_CUSTOMIZATION_WHEELHOUSE
  process.env.HG_CUSTOMIZATION_WHEEL_INDEX = 'https://pypi.org/simple'
  await assert.rejects(prepareSkillDependencies([skill], { authorize(url) {
    if (url.pathname === '/simple/part/') throw new Error('revoked')
  } }, true), /revoked/)
  assert.ok(received.length > calls)
  assert.ok(!received.slice(calls).some(url => url.endsWith('/part/')))
})

function candidate(t: TestContext) {
  const { root, directory } = setup(t)
  delete process.env.HG_CUSTOMIZATION_PROJECT_LIBRARY
  const records = new Records(join(root, 'test.sqlite'))
  t.after(() => records.close())
  const run: Run = {
    id: 'consumer', projectId: 'project', goal: 'calculate', goalAllowOutboundSearch: true,
    title: 'Calculate', stage: 'planning', planner: 'planner', actor: 'actor', harnessVersion: '1',
    mode: 'offline', createdAt: 1, updatedAt: 1, activities: [],
  }
  const log: string[] = []
  const prepare = async (entry: Skill, refresh = false) =>
    (await prepareCandidatePackages([entry], run, records, t.signal, { refresh, onActivity: text => log.push(text) })).skills
  return { records, run, prepare, directory, log }
}

test('a baseline or private catalog grant does not authorize sending its requirements to a package index', async t => {
  const { records, run, prepare, directory, log } = candidate(t)
  const { received } = mockSource(t)
  const bytes = Buffer.from('published fixture')
  const base: Run = {
    ...run, id: 'source', stage: 'ready', skills: [skill],
    outboundPolicy: { remoteModel: true, hostedSearch: false, toolNetwork: false },
    delivery: packageFixture(bytes),
  }
  records.put(base, bytes)
  run.baselineId = base.id
  records.put(run)
  await assert.rejects(prepare(skill, true), /联网/)
  delete run.baselineId
  records.put(run)
  const registry = new Registry(records)
  t.after(() => registry.close())
  const [key] = registry.draft({ kind: 'run', scope: 'private', source: base.id },
    [{ skill, source: base.id, sha256: base.delivery!.archiveSha256 }], run.projectId, base.projectId)
  assert.ok(registry.change(key, 'published', run.projectId))
  const selected = readPublished(registry.get(key, run.projectId)!.entry.id, run.projectId, records)!
  await assert.rejects(prepare(selected), /联网/)
  await assert.rejects(prepare({ ...skill, derivedFrom: selected.origin }), /联网/)
  process.env.HG_CUSTOMIZATION_WHEELHOUSE = directory
  assert.ok((await prepare(selected))[0].dependencyPin)
  delete process.env.HG_CUSTOMIZATION_WHEELHOUSE
  assert.ok((await prepare(selected))[0].dependencyPin)
  assert.deepEqual(received, [])
  assert.deepEqual(log, [])
})

test('a proposal can replace just one working preinstallation, then run the installed scripts without either source', async t => {
  const { records, run, directory } = candidate(t)
  run.outboundPolicy = { remoteModel: false, hostedSearch: false, toolNetwork: false }
  records.put(run)
  const store = join(directory, 'installed')
  mkdirSync(join(store, 'accumulator-9.dist-info'), { recursive: true })
  writeFileSync(join(store, 'accumulator-9.dist-info/METADATA'), 'Name: accumulator\nVersion: 9\n')
  writeFileSync(join(store, 'accumulator.py'), 'total = 9')
  writeFileSync(join(store, 'undeclared.py'), 'missing = False')
  process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = store
  const main = 'import importlib.util\nassert importlib.util.find_spec("undeclared") is None\n' + skill.files!['scripts/main.py']
  const first = { ...skill, files: { 'scripts/main.py': main } }
  const sibling = { ...first, name: 'other', markdown: skill.markdown.replace('totals', 'other') }
  const local = await prepareCandidatePackages([first, sibling], run, records, t.signal, { preflight: true })
  assert.match(local.prerequisites.join(' '), /目标机前提.*accumulator==9/)
  assert.ok(!local.prerequisites.join(' ').includes(store))
  const { skills, prerequisites } = await prepareCandidatePackages(local.skills, run, records, t.signal,
    { preflight: true, wheelComponents: ['totals'] })
  assert.match(prerequisites.join(' '), /空项目.*totals.*accumulator==1.*part==2.*other.*accumulator==9/)
  assert.notEqual(skills[0].dependencyPin, local.skills[0].dependencyPin)
  assert.equal(skills[1].dependencyPin, local.skills[1].dependencyPin)
  const refreshed = await prepareCandidatePackages(skills, run, records, t.signal, { refresh: true })
  assert.deepEqual(refreshed.skills, skills)
  delete process.env.HG_CUSTOMIZATION_WHEELHOUSE
  const cached = await prepareCandidatePackages(local.skills, run, records, t.signal,
    { wheelComponents: ['totals'] })
  assert.deepEqual(cached.skills, skills)

  const project = mkdtempSync(join(tmpdir(), 'hg-standalone-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const lock = resolveDependencies(skills)
  const packages = projectPackages(skills, lock.sha256, lock)!
  const bundle = { skills, sha256: lock.sha256, native: {} }
  applyFiles(project, bundle, 'install', packages)
  rmSync(directory, { recursive: true })
  rmSync(process.env.HG_CUSTOMIZATION_DIR!, { recursive: true })
  assert.deepEqual(applyFiles(project, bundle, 'verify', packages), [])
  for (const [name, value] of [['totals', '2'], ['other', '9']]) {
    assert.equal(execFileSync(join(project, pythonLauncher(packages)), ['python3', '.agents/skills/' + name + '/scripts/main.py'],
      { cwd: project, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).trim(), value)
  }
  applyFiles(project, bundle, 'remove', packages)
})

test('switching a working preinstallation to wheels grants no permission to query the index', async t => {
  const { records, run, directory, prepare } = candidate(t)
  run.outboundPolicy = { remoteModel: true, hostedSearch: false, toolNetwork: false }
  records.put(run)
  const installed = join(directory, 'installed')
  stageProjectDependencies(await prepareSkillDependencies([skill]), installed)
  process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = installed
  process.env.HG_CUSTOMIZATION_DIR = join(directory, 'empty-cache')
  const { received } = mockSource(t)
  const local = await prepare(skill)
  assert.ok(local[0].dependencyPin && !local[0].wheels)
  await assert.rejects(prepareCandidatePackages(local, run, records, t.signal,
    { wheelComponents: ['totals'], preflight: true }), /停用联网/)
  assert.deepEqual(received, [])
  assert.deepEqual(await prepare(local[0]), local)
})

test('a missing pinned preinstallation never triggers a replacement download until explicitly refreshed', async t => {
  const { records, run, prepare, directory, log } = candidate(t)
  records.put(run)
  const installed = join(directory, 'installed')
  stageProjectDependencies(await prepareSkillDependencies([skill]), installed)
  process.env.HG_CUSTOMIZATION_SKILL_PACKAGES = installed
  const [pinned] = await prepare(skill)
  assert.ok(pinned.dependencyPin && !pinned.wheels)
  delete process.env.HG_CUSTOMIZATION_SKILL_PACKAGES
  process.env.HG_CUSTOMIZATION_DIR = join(directory, 'other-cache')
  const { received } = mockSource(t)
  await assert.rejects(prepare(pinned), /准备运行依赖/)
  assert.equal(received.length, 0)
  assert.equal(log.length, 0)
  const [updated] = await prepare(pinned, true)
  assert.notEqual(updated.dependencyPin, pinned.dependencyPin)
  assert.ok(received.length > 0)
  assert.ok(log.every(text => !text.includes('accumulator') && !text.includes('part')))
})

test('only a public import’s original requirements may leave a restricted session and revocation stops later sends', async t => {
  const { records, run, prepare, log } = candidate(t)
  let revoke = false
  const { received } = mockSource(t, () => {
    if (revoke) records.saveServiceOutboundPolicy({ toolNetwork: false })
  })
  const origin = { id: 'remote-example/totals@1', version: '1' }
  const imported = { ...skill, origin }
  const listing = { provider: 'github' as const, url: 'https://github.com/example/totals', id: 'totals' }
  run.discoveries = [{ catalogId: origin.id, version: '1', subdir: '',
    candidate: { id: listing.id, name: 'totals', description: 'compute', listing, listings: [listing],
      source: { kind: 'github', repo: 'example/totals' } } }]
  run.sessionOutboundTainted = true
  records.put(run)
  records.storeComponents(run.id, [imported])
  await assert.rejects(prepare(skill), /外发/)
  await assert.rejects(prepare({ ...imported, runtime: { packages: ['accumulator>=2'] } }), /外发/)
  assert.equal(received.length, 0)
  assert.ok((await prepare(imported))[0].dependencyPin)
  const derived = { ...skill, name: 'revised', derivedFrom: origin,
    history: [{ name: imported.name, sha256: componentDigest(imported), summary: 'Revised directions' }] }
  await assert.rejects(prepare({ ...derived, runtime: { packages: ['accumulator>=2'] } }, true), /外发/)
  await assert.rejects(prepare({ ...derived, history: [] }, true), /外发/)
  assert.ok((await prepare(derived, true))[0].dependencyPin)
  assert.ok(received.includes('https://pypi.org/simple/part/'))
  assert.equal(log.length, received.length)
  const previous = received.length
  revoke = true
  await assert.rejects(prepare(imported, true), /联网/)
  assert.equal(received.length, previous + 1)
  assert.equal(log.length, received.length)
})

test('analysis resolves only authorized packages and reports each recipient without disclosing package paths', {
  skip: !process.env.HG_BWRAP_BIN && !process.env.HG_CODEX_BIN && 'Requires Bubblewrap',
}, async t => {
  setup(t)
  let allowed = false
  let revoke = true
  const { received } = mockSource(t, () => { if (revoke) allowed = false })
  const log: string[] = []
  const research = researchSession({
    runId: 'analysis', signal: t.signal, onActivity: text => log.push(text), onSource() {},
    checkOutbound: () => allowed ? { allowed: true } : { allowed: false, reason: 'offline' },
  })
  t.after(() => research.close())
  const analyze = () => research.tools.find(t => t.name === 'analyze_python')!.execute({
    code: 'import accumulator; print(accumulator.part.n)', packages: ['accumulator>=1'],
  })
  assert.partialDeepStrictEqual(await analyze(), { ok: false })
  assert.deepEqual(received, [])
  allowed = true
  assert.partialDeepStrictEqual(await analyze(), { ok: false })
  assert.equal(received.length, 1)
  revoke = false
  allowed = true
  assert.partialDeepStrictEqual(await analyze(), { ok: true, stdout: '1\n' })
  const recipients = received.map(url => new URL(url).host)
  assert.ok(recipients.includes('files.pythonhosted.org'))
  assert.deepEqual(log.flatMap(text => recipients.filter(host => text.includes(host)).slice(0, 1)), recipients)
  assert.doesNotMatch(log.join('\n'), /accumulator|part-|\/simple\//)
})

test('fixed download receipts authorize original package requests independent of library visibility', async t => {
  const { records, run, directory, prepare } = candidate(t)
  const { received } = mockSource(t)
  const registry = new Registry(records)
  t.after(() => registry.close())
  records.put(run)
  const publish = (kind: 'local' | 'zip' | 'github' | 'index') => {
    const source = 'https://github.com/team/packages'
    const [key] = registry.draft({ kind, source, scope: 'private' }, [{
      source, skill, commit: 'a'.repeat(40), sha256: 'b'.repeat(64),
    }], run.projectId)
    assert.ok(registry.change(key, 'published', run.projectId))
    return readPublished(registry.get(key, run.projectId)!.entry.id, run.projectId, records)!
  }
  // Even identical labels, declarations and advertised hashes on an uploaded
  // archive give no permission to disclose its dependencies.
  for (const kind of ['local', 'zip'] as const) {
    const entry = publish(kind)
    await assert.rejects(prepare(entry), /外发/)
    await assert.rejects(prepare({ ...skill, derivedFrom: entry.origin }), /外发/)
    assert.equal(received.length, 0)
  }
  run.goalAllowOutboundSearch = false
  run.sessionOutboundTainted = true
  records.put(run)
  for (const kind of ['github', 'index'] as const) {
    const fixed = publish(kind)
    const calls = received.length
    await assert.rejects(prepare({ ...fixed, runtime: { packages: ['accumulator>=2'] } }, true), /外发/)
    assert.equal(received.length, calls)
    const [selected] = await prepare(fixed, true)
    assert.ok(selected.dependencyPin)
    assert.ok(received.length > calls)
    assert.deepEqual(localReplacement(fixed).wheels, selected.wheels)
    assert.deepEqual(localReplacement(selected), selected)
  }
  const calls = received.length
  records.saveServiceOutboundPolicy({ toolNetwork: false })
  process.env.HG_CUSTOMIZATION_WHEELHOUSE = directory
  const [restored] = await prepare(skill, true)
  assert.ok(restored.dependencyPin)
  assert.equal(calls, received.length)
})

test('a host catalog may explicitly authorize lookup while user content and usage restrictions cannot', async t => {
  const { records, run, directory, prepare } = candidate(t)
  const { received } = mockSource(t)
  const path = join(directory, 'catalog')
  process.env.HG_CUSTOMIZATION_CATALOG_DIR = path
  mkdirSync(join(path, 'totals'), { recursive: true })
  writeFileSync(join(path, 'totals', 'LICENSE'), readFileSync(join(import.meta.dirname, '../../LICENSE')))
  writeFileSync(join(path, 'totals', 'SKILL.md'), skill.markdown)
  const id = 'sample/totals@1.0.0'
  const list = (allowPackageLookup: boolean) => writeFileSync(join(path, 'index.json'), JSON.stringify([{
    id, description: 'Compute', author: 'test', files: [], tags: [], allowPackageLookup,
    component: { kind: 'skill', runtime: skill.runtime },
  }]))
  run.sessionOutboundTainted = true
  records.put(run)
  list(false)
  const entry = readSkill(id)
  await assert.rejects(prepare(entry), /外发/)
  list(true)
  await assert.rejects(prepare({ ...entry, origin: { ...entry.origin!, license: 'no-trial' } }), /禁止试用/)
  assert.equal(received.length, 0)
  assert.ok((await prepare(entry))[0].dependencyPin)
  assert.ok(received.length > 0)
})
