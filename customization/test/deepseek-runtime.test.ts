import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { unzipSync } from 'fflate'
import { deliverBundle } from '../src/delivery.ts'
import { inspectZip } from '../src/deploy-project.ts'
import { answerRuntimes, launcherFor } from '../src/answer-runtimes.ts'
import { deepseekCommand, deepseekInstallation, deepseekSandbox, deepseekVersions } from '../src/deepseek-runtime.ts'
import { exportOptions, expandedArchive, readExpansion } from '../src/delivery-export.ts'
import { deliveryReport } from '../src/delivery-report.ts'
import { fixedNativeDigest, nativeVersion } from '../src/fixed-runtime.ts'
import { nativeFixture } from './native-fixture.ts'

const harness = 'deepseek-harness'
const version = '0.3.0-rc.5'
const cli = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
const linux = { skip: process.platform !== 'linux' || process.arch !== 'x64' }
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// This launcher reads synthetic CLI data from the exact read-only binds.
// Only the last test uses an operator-installed DSH and Bubblewrap.
const probe = `#!/bin/sh
set -eu
while [ "$1" != -- ]; do
  if [ "$1" = --ro-bind ]; then
    case "$3" in
      /opt/deepseek-harness/node) node=$2 ;;
      /opt/deepseek-harness/package) pkg=$2 ;;
    esac
  fi
  shift
done
[ "$2" = /opt/deepseek-harness/node ]
if [ "$3" = --version ]; then exec "$node" --version; fi
[ "$3" = /opt/deepseek-harness/package/${cli} ]
[ "$4" = --version ]
exec "$node" "$pkg/${cli}" --version
`

function fixture(t: TestContext, schema: 1 | 2 = 2, options: { version?: string; linkTarget?: string } = {}) {
  const { version = '0.3.0-rc.5', linkTarget = '../@deepseek-ai/dsh/lib/bin.js' } = options
  const home = mkdtempSync(join(tmpdir(), 'hg-dsh-fixture-'))
  const root = join(home, 'store')
  const release = join(root, harness, version)
  const instance = 'install-dsh'
  const pkg = join(release, instance, 'package')
  const nodeRoot = join(root, 'node-v26.15.0-linux-x64')
  const node = join(nodeRoot, 'bin/node')
  const bin = join(pkg, cli)
  const link = join(pkg, 'node_modules/.bin/dsh')
  const record = join(release, 'x86_64/runtime.json')
  const helper = join(pkg, 'node_modules/helper/index.js')
  const launcher = join(home, 'bwrap')
  for (const name of ['HG_HARNESS_INSTALL_ROOT', 'HG_BWRAP_BIN', 'HG_CUSTOMIZATION_REDISTRIBUTION', 'HG_CODEX_BIN']) {
    const prior = process.env[name]
    delete process.env[name]
    t.after(() => {
      if (prior === undefined) delete process.env[name]
      else process.env[name] = prior
    })
  }
  t.after(() => rmSync(home, { force: true, recursive: true }))
  process.env.HG_HARNESS_INSTALL_ROOT = root
  process.env.HG_BWRAP_BIN = launcher
  function put(path: string, data: string | object, mode = 0o600) {
    const bytes = typeof data === 'string' ? data : JSON.stringify(data)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { mode })
    return sha256(bytes)
  }
  put(launcher, probe, 0o700)
  const nodeHash = put(node, '#!/bin/sh\nif [ "$1" = --version ]; then echo v26.15.0; else /bin/cat "$1"; fi\n', 0o700)
  const npmHash = put(join(nodeRoot, 'lib/node_modules/npm/bin/npm-cli.js'), 'npm')
  put(join(nodeRoot, '.harnessgrad-node.json'), {
    node_sha256: nodeHash, npm_sha256: npmHash, archive_sha256: sha256('fixture'),
  })
  const entry = put(bin, version + '\n', 0o700)
  put(join(dirname(dirname(bin)), 'package.json'), { name: '@deepseek-ai/dsh', version, bin: { dsh: 'lib/bin.js' } })
  put(helper, 'original')
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(linkTarget, link)
  const integrity = 'sha512-' + createHash('sha512').update('fixture').digest('base64')
  const lock = put(join(pkg, 'package-lock.json'), { packages: {
    'node_modules/@deepseek-ai/dsh': { version, integrity },
  } })
  const common = {
    schema, instance, version, npm_version: '11.21.3', node_version: '26.15.0',
    package_integrity: integrity, lock_sha256: lock,
  }
  const info = {
    ...common, name: harness, mode: 'fixed', verified: true, base: 'release', entrypoint: relative(release, bin),
    sha256: entry, launcher_sha256: entry,
  }
  const payload = createHash('sha256')
  const rows: [string, number, string, ...string[]][] = []
  const counts = { files: 0, directories: 0, symlinks: 0 }
  function visit(path: string) {
    const stat = lstatSync(path)
    const mode = stat.mode & 0o7777
    const value = stat.isDirectory() ? null : stat.isSymbolicLink() ? readlinkSync(path) : sha256(readFileSync(path))
    payload.update(JSON.stringify([relative(pkg, path) || '.', stat.mode, value]) + '\n')
    if (stat.isDirectory()) {
      counts.directories++
      rows.push([path, mode, 'directory'])
      for (const file of readdirSync(path).sort()) visit(join(path, file))
    } else if (stat.isSymbolicLink()) {
      counts.symlinks++
      rows.push([path, mode, 'symlink', value!, realpathSync(path), sha256(readFileSync(path))])
    } else {
      counts.files++
      rows.push([path, mode, 'file', value!])
    }
  }
  visit(pkg)
  if (schema === 1) {
    visit(nodeRoot)
    const runtime_paths = [pkg, node, nodeRoot]
    rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const manifest = put(join(release, instance, 'harness/harness.json'), {
      name: harness, runtime_paths,
      _dsh_runtime: {
        schema: 1, cacheable: true, layout: 'npm', system: 'Linux', machine: 'x86_64', version,
        root: pkg, node, cli: bin, argv: [node, bin], runtime_paths,
        inventory: { ...counts, excluded_directories: ['.git'], sha256: sha256(JSON.stringify(rows)) },
      },
    })
    put(join(release, 'installation.json'), { ...common, manifest_sha256: manifest })
    put(record, info)
  } else {
    put(record, { ...info, platform: 'linux', arch: 'x86_64', payload_sha256: payload.digest('hex') })
  }
  return { root, home, bin, node, pkg, link, record, launcher, helper, nodeHash }
}

for (const schema of [1, 2] as const) {
  test('DSH schema ' + schema + ' relocates without trusting old absolute paths or importing the adapter', linux, t => {
    const { bin, launcher, root, home, pkg, node } = fixture(t, schema)
    const expected = { bin, version }
    assert.deepEqual(deepseekVersions(), [expected])
    assert.deepEqual(deepseekInstallation(bin, version, launcher), expected)
    assert.throws(() => deepseekInstallation(bin, 'another', launcher), /DeepSeek Harness/)
    const selected = answerRuntimes()
    assert.equal(selected.binaries[harness].get(version), bin)
    assert.equal(launcherFor(selected, harness, version), launcher)
    const sandbox = deepseekSandbox(bin)
    assert.ok(sandbox.includes(pkg) && sandbox.includes(node))
    assert.equal(sandbox.includes(root), false)
    const digest = fixedNativeDigest(harness, bin)
    const moved = join(home, 'relocated')
    renameSync(root, moved)
    process.env.HG_HARNESS_INSTALL_ROOT = moved
    const next = join(moved, relative(root, bin))
    assert.deepEqual(deepseekVersions(), [{ bin: next, version }])
    assert.equal(fixedNativeDigest(harness, next), digest)
    assert.throws(() => deepseekInstallation(bin, version, launcher))
  })

  test('DSH schema ' + schema + ' rejects changed nested code, modes and links even on a warm probe', linux, t => {
    const { bin, helper, link, home, node, record } = fixture(t, schema)
    const expected = [{ bin, version }]
    assert.deepEqual(deepseekVersions(), expected)
    writeFileSync(helper, 'modified')
    assert.deepEqual(deepseekVersions(), [])
    writeFileSync(helper, 'original')
    assert.deepEqual(deepseekVersions(), expected)
    chmodSync(helper, 0o700)
    assert.deepEqual(deepseekVersions(), [])
    chmodSync(helper, 0o600)
    rmSync(link)
    symlinkSync(join(home, 'bwrap'), link)
    assert.deepEqual(deepseekVersions(), [])
    rmSync(link)
    symlinkSync('../@deepseek-ai/dsh/lib/bin.js', link)
    assert.deepEqual(deepseekVersions(), expected)
    const binary = readFileSync(node)
    writeFileSync(node, 'changed')
    assert.deepEqual(deepseekVersions(), [])
    writeFileSync(node, binary)
    const original = JSON.parse(readFileSync(record, 'utf8'))
    for (const patch of [
      { verified: false }, { mode: 'editable' }, { arch: 'wrong', schema: 2 }, { entrypoint: '../bin' },
      { instance: 'install-other' }, { node_version: '../../elsewhere' }, { lock_sha256: sha256('other') },
      { launcher_sha256: sha256('other') }, { package_integrity: 'invalid' },
    ]) {
      writeFileSync(record, JSON.stringify({ ...original, ...patch }))
      assert.deepEqual(deepseekVersions(), [], JSON.stringify(patch))
    }
    rmSync(record)
    assert.deepEqual(deepseekVersions(), [])
  })
}

for (const version of ['0.3.0-rc.3', '0.3.0-rc.4']) {
  test(`DSH also accepts the verified ${version} release when explicitly installed`, linux, t => {
    const { bin, launcher } = fixture(t, 2, { version })
    assert.deepEqual(deepseekInstallation(bin, version, launcher), { bin, version })
  })
}

test('DSH does not offer fixed releases with an unverified tool isolation protocol', linux, t => {
  const older = '0.2.2-rc.5'
  const { bin, launcher } = fixture(t, 2, { version: older })
  assert.deepEqual(deepseekVersions(), [])
  assert.throws(() => deepseekInstallation(bin, older, launcher), /隔离协议/)
  assert.throws(() => fixedNativeDigest(harness, bin))
})

test('DSH rejects sealed links that traverse outside the mount and then reenter it', linux, t => {
  const { bin, link } = fixture(t, 2, { linkTarget: '../../../package/' + cli })
  assert.equal(realpathSync(link), bin)
  assert.deepEqual(deepseekVersions(), [])
})

test('DSH standalone distribution binds both grants, preserves internal links and launches the bundled entry', linux, async t => {
  const { bin, home, nodeHash } = fixture(t)
  const skills = [{ name: 'fixture', summary: 'Guide', markdown: '---\nname: fixture\ndescription: Guide\n---\nRead this.' }]
  const report = deliveryReport(harness, version, skills)
  const original = await deliverBundle(skills, version, t.signal, async () => {}, { harness, harnessBin: bin, report })
  const bundle = inspectZip(original)
  const permission = { [harness]: { sha256: fixedNativeDigest(harness, bin), notice: 'DSH fixture terms.' } }
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify(permission)
  exportOptions(skills, report, bin)
  assert.equal(report.formats.find(f => f.format === 'standalone')?.available, false)
  assert.equal(report.formats.find(f => f.format === 'environment')?.available, true)
  process.env.HG_CUSTOMIZATION_REDISTRIBUTION = JSON.stringify({
    ...permission, node: { sha256: nodeHash, notice: 'Node fixture terms.' },
  })
  exportOptions(skills, report, bin)
  const result = expandedArchive(bundle, report, 'standalone', bin)
  const files = unzipSync(result.bytes)
  assert.ok(files['runtime/deepseek-harness/package/' + cli])
  assert.ok(files['runtime/bin/node'])
  assert.ok(!Object.keys(files).some(path => path.includes('harness.json') || path.includes('npm-cli')))
  const path = join(home, 'delivery.zip')
  const target = join(home, 'unpacked')
  writeFileSync(path, result.bytes)
  execFileSync('/usr/bin/unzip', ['-qq', path, '-d', target])
  assert.ok(lstatSync(join(target, 'runtime/deepseek-harness/package/node_modules/.bin/dsh')).isSymbolicLink())
  const run = () => execFileSync('/bin/sh', ['start.sh'], {
    cwd: target, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.equal(run(), version + '\n')
  writeFileSync(join(target, 'runtime/deepseek-harness/package/node_modules/helper/index.js'), 'changed')
  assert.throws(run)
  delete process.env.HG_CUSTOMIZATION_REDISTRIBUTION
  readExpansion(result.bytes, 'standalone', () => {}).check(bundle, report.target, bin)
  assert.throws(() => expandedArchive(bundle, report, 'standalone', bin), /授权/)
})

test('the installed fixed DSH reports its release through the isolated command', nativeFixture(harness), () => {
  const runtime = answerRuntimes()
  const [entry] = deepseekVersions()
  assert.ok(entry, 'Installed DSH failed integrity or isolation checks')
  const launcher = launcherFor(runtime, harness, entry.version)
  assert.equal(runtime.binaries[harness].get(entry.version), entry.bin)
  assert.equal(nativeVersion(launcher!, deepseekSandbox(entry.bin), deepseekCommand), entry.version)
})
