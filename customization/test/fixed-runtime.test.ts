import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { installations } from '../src/codex.ts'
import { configuration } from '../src/config.ts'
import { launcherFor } from '../src/answer-runtimes.ts'
import { fixedFileDigest, fixedNativeDigest } from '../src/fixed-runtime.ts'
import { nativeBubblewrap } from '../src/sandbox-launcher.ts'
import { piInstallation, piSandbox, piVersions } from '../src/pi-runtime.ts'
import {
  opencodeInstallation,
  opencodeSandbox,
  opencodeVersions,
} from '../src/opencode-runtime.ts'

const linux = { skip: process.platform !== 'linux' || !['arm64', 'x64'].includes(process.arch) }
const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
const instance = 'install-abc_01'
const discover = { pi: piVersions, codex: installations, opencode: opencodeVersions }
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function executable(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents, { mode: 0o700 })
}

// Read the synthetic release's advertised version from its read-only bind.
// No real executable, user store, model connection or user namespace is needed.
const launcher = `#!/bin/sh
echo probe >> "$0.log"
for item do
  case "$item" in
    /opt/pi/pi|/opt/opencode|/bin/codex) exec /bin/cat "$previous" ;;
  esac
  previous="$item"
done
exit 1
`

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hg-fixed-runtime-'))
  const root = join(home, '.local/share/harnessgrad/base-harnesses')
  const bwrap = join(home, 'bwrap')
  executable(bwrap, launcher)
  writeFileSync(bwrap + '.log', '')
  for (const key of [
    'HOME', 'XDG_DATA_HOME', 'HG_CODEX_BIN', 'HG_BWRAP_BIN',
    'HG_HARNESS_INSTALL_ROOT', 'HG_CONSOLE_HARNESS_INSTALL_ROOT',
    'HG_CUSTOMIZATION_PI_BIN', 'HG_CUSTOMIZATION_TIMEOUT_SECONDS',
  ]) {
    const original = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (original !== undefined) process.env[key] = original
      else delete process.env[key]
    })
  }
  t.after(() => rmSync(home, { recursive: true, force: true }))
  process.env.HOME = home
  process.env.HG_BWRAP_BIN = bwrap

  function install(name: keyof typeof discover, version: string, store = root) {
    const dir = join(store, name, version)
    const native = join(dir, arch)
    mkdirSync(native, { recursive: true })
    const entrypoint = instance + '/' + {
      pi: 'pi/pi', opencode: 'opencode',
      codex: `package/node_modules/@openai/codex-linux-${process.arch}/vendor/${arch}-unknown-linux-musl/bin/codex`,
    }[name]
    const base = name === 'codex' ? dir : native
    const bin = join(base, entrypoint)
    const contents = { pi: '', codex: 'codex-cli ', opencode: 'opencode v' }[name] + version + '\n'
    executable(bin, contents)
    const metadata = join(dirname(bin), 'package.json')
    if (name === 'pi') writeFileSync(metadata, JSON.stringify({ name: '@earendil-works/pi-coding-agent', version }))
    if (name === 'codex') {
      const vendor = dirname(dirname(bin))
      executable(join(vendor, 'bin/codex-code-mode-host'), '')
      executable(join(vendor, 'codex-path/rg'), '')
      executable(join(vendor, 'codex-resources/bwrap'), launcher)
    }
    const record = join(native, 'runtime.json')
    const legacy = join(base, 'installation.json')
    const sha256 = hash(contents)
    const info = {
      schema: 1, name, version, mode: 'fixed', entrypoint, sha256, verified: true,
      ...(name === 'codex' ? { base: 'release' } : {}),
    }
    writeFileSync(record, JSON.stringify(info))
    const archive_sha256 = hash('release')
    const payload = name === 'pi' ? dirname(bin) : bin
    const runtime = {
      version, archive_sha256, argv: [bin], runtime_paths: [payload],
      ...(name === 'pi' ? {
        schema: 1, architecture: arch,
        inventory_sha256: hash(JSON.stringify([
          ['package.json', 'file', statSync(metadata).mode & 0o7777, hash(readFileSync(metadata))],
          ['pi', 'file', statSync(bin).mode & 0o7777, sha256],
        ])),
      } : { schema: 4, sha256: [sha256], verified: true, modes: [statSync(bin).mode & 0o7777] }),
    }
    const manifest = join(base, instance, 'harness/harness.json')
    function adapter() {
      if (name === 'codex') {
        writeFileSync(legacy, JSON.stringify({ schema: 1, instance, version }))
        return
      }
      mkdirSync(dirname(manifest), { recursive: true })
      const body = JSON.stringify({ name, runtime_paths: [payload], ['_' + name + '_runtime']: runtime })
      writeFileSync(manifest, body)
      writeFileSync(legacy, JSON.stringify({ schema: 1, instance, archive_sha256, manifest_sha256: hash(body) }))
    }
    function portable() {
      const files: Record<string, string> = { executable: bin }
      if (name === 'pi') files['package.json'] = metadata
      const extra: Record<string, string> = {}
      if (name === 'codex') {
        const vendor = dirname(dirname(bin))
        files.bwrap = join(vendor, 'codex-resources/bwrap')
        files['code-mode-host'] = join(vendor, 'bin/codex-code-mode-host')
        files.rg = join(vendor, 'codex-path/rg')
        const pkg = join(base, instance, 'package')
        for (const [key, path] of [
          ['lock_sha256', 'package-lock.json'], ['launcher_sha256', 'node_modules/@openai/codex/bin/codex.js'],
        ]) {
          executable(join(pkg, path), path)
          extra[key] = hash(path)
        }
      } else {
        extra.archive_sha256 = archive_sha256
        if ('inventory_sha256' in runtime) extra.inventory_sha256 = runtime.inventory_sha256
      }
      const native = {
        entrypoint,
        files: Object.entries(files).reverse().map(([role, path]) => ({
          role, path: relative(base, path), sha256: hash(readFileSync(path)), mode: statSync(path).mode & 0o7777,
        })),
      }
      const publication = {
        ...info, ...extra, schema: 2, instance, arch, platform: 'linux',
        payload_sha256: hash('payload'), profiles: { native },
      }
      writeFileSync(record, JSON.stringify(publication))
      return { publication, files, native }
    }
    return {
      bin, record, info, metadata, adapter, portable, manifest, legacy, contents, expected: { version, bin },
      publication: { ...info, instance, archive_sha256, runtime },
    }
  }
  return { install, root, home, bwrap, probes: () => readFileSync(bwrap + '.log', 'utf8').split('\n').length - 1 }
}

test('the service finds standalone CLIs in the user data store and respects root overrides', linux, (t) => {
  const { install, home } = fixture(t)
  const pi = install('pi', '1.10.0')
  const codex = install('codex', '0.177.3')
  const config = configuration({})
  assert.equal(config.binaries?.pi.get('1.10.0'), pi.bin)
  assert.equal(config.binaries?.codex.get('0.177.3'), codex.bin)
  assert.deepEqual(config.status.harnesses, [
    { id: 'codex', versions: ['0.177.3'] }, { id: 'pi', versions: ['1.10.0'] },
  ])
  const data = join(home, 'data')
  process.env.XDG_DATA_HOME = data
  const custom = join(home, 'custom')
  const newer = install('pi', '1.12.0', join(data, 'harnessgrad/base-harnesses'))
  assert.deepEqual(piVersions(), [newer.expected])
  assert.deepEqual(installations(), [])
  const older = install('pi', '1.2.0', custom)
  process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT = custom
  assert.deepEqual(piVersions(), [older.expected])
  assert.throws(() => piInstallation(newer.bin), /未安装/)
  const shared = join(home, 'shared')
  const selected = install('pi', '1.9.0', shared)
  process.env.HG_HARNESS_INSTALL_ROOT = shared
  assert.deepEqual(piVersions(), [selected.expected])
  process.env.HG_HARNESS_INSTALL_ROOT = 'relative'
  assert.deepEqual(piVersions(), [])
  process.env.HG_HARNESS_INSTALL_ROOT = ''
  assert.deepEqual(piVersions(), [older.expected])
  process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT = 'relative'
  assert.deepEqual(piVersions(), [])
})

test('preferred Codex wins once, other releases keep numeric order and use their bundled launcher', linux, (t) => {
  const { install, home } = fixture(t)
  delete process.env.HG_BWRAP_BIN
  const preferred = install('codex', '0.2.0', join(home, 'manual'))
  install('codex', '0.2.0')
  const third = install('codex', '0.9.0')
  const second = install('codex', '0.10.0')
  process.env.HG_CODEX_BIN = preferred.bin
  assert.deepEqual(installations(), [preferred.expected, second.expected, third.expected])
  process.env.HG_CONSOLE_HARNESS_INSTALL_ROOT = join(home, 'missing')
  assert.deepEqual(installations(), [preferred.expected])
})

test('Codex checks the recorded npm files and rejects a symlinked bundled launcher', linux, (t) => {
  const { install, root } = fixture(t)
  const { record, info, expected, bin } = install('codex', '0.177.3')
  const pkg = join(root, 'codex', info.version, instance, 'package')
  const lock = join(pkg, 'package-lock.json')
  const wrapper = join(pkg, 'node_modules/@openai/codex/bin/codex.js')
  executable(wrapper, 'wrapper')
  writeFileSync(lock, '{}')
  const lock_sha256 = createHash('sha256').update('{}').digest('hex')
  const launcher_sha256 = createHash('sha256').update('wrapper').digest('hex')
  writeFileSync(record, JSON.stringify({ ...info, instance, lock_sha256, launcher_sha256 }))
  assert.deepEqual(installations(), [expected])
  writeFileSync(lock, '[]')
  assert.deepEqual(installations(), [])
  writeFileSync(lock, '{}')
  writeFileSync(wrapper, 'changed')
  assert.deepEqual(installations(), [])
  writeFileSync(wrapper, 'wrapper')
  assert.deepEqual(installations(), [expected])
  const bundled = join(dirname(dirname(bin)), 'codex-resources/bwrap')
  renameSync(bundled, bundled + '.other')
  symlinkSync(bundled + '.other', bundled)
  assert.deepEqual(installations(), [])
})

test('preferring a managed Codex does not bypass native profile verification', linux, (t) => {
  const { install, probes, root, home } = fixture(t)
  const preferred = install('codex', '0.177.3')
  const newer = install('codex', '0.178.0')
  const { files } = preferred.portable()
  process.env.HG_CODEX_BIN = preferred.bin
  assert.deepEqual(installations(), [preferred.expected, newer.expected])
  writeFileSync(files.rg, 'modified')
  assert.deepEqual(installations(), [newer.expected])
  renameSync(join(root, 'codex'), join(home, 'other'))
  symlinkSync(join(home, 'other'), join(root, 'codex'))
  assert.deepEqual(installations(), [])
  assert.equal(probes(), 2)
})

for (const name of ['pi', 'codex', 'opencode'] as const) {
  const list = discover[name]
  const platform = { skip: linux.skip || (name === 'opencode' && arch !== 'x86_64') }
  test(name + ' resolves a portable installation after moving the store without editing its receipt', platform, (t) => {
    const { install, home, root, probes } = fixture(t)
    const item = install(name, '2.5.1')
    const before = fixedNativeDigest(name, item.bin)
    item.portable()
    const oldReceipt = readFileSync(item.record)
    assert.deepEqual(list(), [item.expected])
    const moved = join(home, 'moved')
    renameSync(root, moved)
    process.env.HG_HARNESS_INSTALL_ROOT = moved
    const bin = join(moved, relative(root, item.bin))
    assert.deepEqual(list(), [{ bin, version: item.info.version }])
    assert.deepEqual(readFileSync(join(moved, relative(root, item.record))), oldReceipt)
    assert.equal(fixedNativeDigest(name, bin), before)
    assert.equal(probes(), 2)
  })

  test(name + ' rejects malformed native profiles before probing, even with a legacy adapter', platform, (t) => {
    const { install, probes } = fixture(t)
    const item = install(name, '2.5.1')
    item.adapter()
    const { publication, native } = item.portable()
    const [first, ...others] = native.files
    const profiles = (...files: unknown[]) => ({ profiles: { native: { ...native, files } } })
    for (const patch of [
      { instance: undefined }, { verified: false }, { platform: 'darwin' }, { arch: 'another' },
      { payload_sha256: 'bad' }, { payload_sha256: undefined }, { sha256: hash('other') },
      { profiles: undefined }, { profiles: { native: { ...native, entrypoint: item.bin } } },
      profiles(...others), profiles(first, ...native.files), profiles({ ...first, role: 'extra' }, ...others),
      profiles({ ...first, role: others[0]?.role ?? 'another' }, ...others),
      profiles({ ...first, path: item.bin }, ...others), profiles({ ...first, path: './' + first.path }, ...others),
      profiles({ ...first, path: '../' + first.path }, ...others),
      profiles({ ...first, sha256: hash('other') }, ...others), profiles({ ...first, mode: 0 }, ...others),
      ...(name === 'codex' ? [{ launcher_sha256: hash('other') }] : [{ archive_sha256: 'bad' }, { runtime: {} }]),
      ...(name === 'pi' ? [{ inventory_sha256: undefined }] : []),
    ]) {
      writeFileSync(item.record, JSON.stringify({ ...publication, ...patch }))
      assert.deepEqual(list(), [], JSON.stringify(patch))
    }
    assert.equal(probes(), 0)
    writeFileSync(item.record, JSON.stringify(publication))
    assert.deepEqual(list(), [item.expected])
  })

  test(name + ' rechecks the bytes, modes and paths of every mounted file on a cached selection', platform, (t) => {
    const { install } = fixture(t)
    const item = install(name, '2.5.1')
    const { files } = item.portable()
    const before = fixedNativeDigest(name, item.bin)
    for (const [role, path] of Object.entries(files)) {
      assert.deepEqual(list(), [item.expected])
      const original = readFileSync(path)
      const mode = statSync(path).mode & 0o7777
      writeFileSync(path, Buffer.concat([original, Buffer.from(' ')]))
      assert.deepEqual(list(), [], role)
      assert.notEqual(fixedNativeDigest(name, item.bin), before)
      writeFileSync(path, original)
      chmodSync(path, mode ^ 0o020)
      assert.deepEqual(list(), [], role)
      assert.notEqual(fixedNativeDigest(name, item.bin), before)
      chmodSync(path, mode)
      renameSync(path, path + '.saved')
      symlinkSync(path + '.saved', path)
      assert.deepEqual(list(), [], role)
      rmSync(path)
      renameSync(path + '.saved', path)
      assert.equal(fixedNativeDigest(name, item.bin), before)
    }
    assert.deepEqual(list(), [item.expected])
  })

  test(name + ' uses a legacy instance only while the independent runtime record is absent', platform, (t) => {
    const { install } = fixture(t)
    const older = install(name, '2.2.0')
    const { record, info, adapter, expected, bin } = install(name, '2.3.0')
    adapter()
    rmSync(record)
    assert.deepEqual(list(), [expected, older.expected])
    for (const patch of [
      { name: 'another' }, { version: '2.2.0' }, { mode: 'editable' }, { verified: false },
      { verified: 1 }, { schema: 2 }, { base: name === 'codex' ? 'arch' : 'release' },
      { sha256: '0'.repeat(64) }, { sha256: undefined }, { entrypoint: bin },
      { entrypoint: '../' + info.entrypoint }, { entrypoint: './' + info.entrypoint },
      { entrypoint: 'editable/' + info.entrypoint }, { entrypoint: info.entrypoint + '/..' },
      { entrypoint: info.entrypoint.replace(instance, 'not-an-install') }, { instance: 'install-other' },
    ]) {
      writeFileSync(record, JSON.stringify({ ...info, ...patch }))
      assert.deepEqual(list(), [older.expected], JSON.stringify(patch))
    }
    writeFileSync(record, '{')
    assert.deepEqual(list(), [older.expected])
    renameSync(record, record + '.saved')
    symlinkSync(record + '.missing', record)
    assert.deepEqual(list(), [older.expected])
    writeFileSync(record + '.missing', JSON.stringify(info))
    assert.deepEqual(list(), [older.expected])
  })

  test(name + ' rejects redirected files, stale digests and a mismatched isolated CLI version', platform, (t) => {
    const { install, probes, bwrap } = fixture(t)
    const { record, info, bin, expected, contents } = install(name, '2.10.0')
    assert.deepEqual(list(), [expected])
    assert.deepEqual(list(), [expected])
    assert.equal(probes(), 1)
    writeFileSync(bin, contents.replace('2.10.0', '2.11.0'))
    assert.deepEqual(list(), [])
    assert.equal(probes(), 1)
    const sha256 = createHash('sha256').update(readFileSync(bin)).digest('hex')
    writeFileSync(record, JSON.stringify({ ...info, sha256 }))
    assert.deepEqual(list(), [])
    assert.equal(probes(), 2)
    writeFileSync(bin, contents)
    writeFileSync(record, JSON.stringify(info))
    assert.deepEqual(list(), [expected])
    writeFileSync(bwrap, launcher + '\n')
    assert.deepEqual(list(), [expected])
    assert.equal(probes(), 4)
    chmodSync(bin, 0o600)
    assert.deepEqual(list(), [])
    chmodSync(bin, 0o700)
    renameSync(bin, bin + '.other')
    symlinkSync(bin + '.other', bin)
    assert.deepEqual(list(), [])
    rmSync(bin)
    renameSync(bin + '.other', bin)
    const parent = dirname(bin)
    renameSync(parent, parent + '.other')
    symlinkSync(parent + '.other', parent)
    assert.deepEqual(list(), [])
  })
}

test('the runtime file digest follows an operator-selected interpreter link', linux, (t) => {
  const { home, bwrap } = fixture(t)
  const link = join(home, 'launcher')
  symlinkSync(bwrap, link)
  assert.equal(fixedFileDigest(link), hash(launcher))
  writeFileSync(bwrap, launcher + '\n')
  assert.equal(fixedFileDigest(link), hash(launcher + '\n'))
})

test('the fixed Pi selector never follows editable installations or SDK settings', linux, (t) => {
  const { install, root } = fixture(t)
  const { record } = install('pi', '1.10.0')
  const native = dirname(record)
  renameSync(native, join(root, 'moved'))
  mkdirSync(native)
  renameSync(join(root, 'moved'), join(native, 'editable'))
  process.env.HG_CUSTOMIZATION_PI_BIN = join(native, 'editable', instance, 'pi/pi')
  assert.deepEqual(piVersions(), [])
  assert.throws(() => piInstallation(), /未安装/)
})

for (const name of ['pi', 'opencode'] as const) {
  const list = discover[name]
  const platform = { skip: linux.skip || (name === 'opencode' && arch !== 'x86_64') }
  test(name + ' does not silently relocate absolute legacy bindings', platform, (t) => {
    const { install, home, root } = fixture(t)
    const item = install(name, '2.5.1')
    item.adapter()
    writeFileSync(item.record, JSON.stringify(item.publication))
    assert.deepEqual(list(), [item.expected])
    const moved = join(home, 'legacy')
    renameSync(root, moved)
    process.env.HG_HARNESS_INSTALL_ROOT = moved
    assert.deepEqual(list(), [])
    rmSync(join(moved, relative(root, item.record)))
    assert.deepEqual(list(), [])
  })

  test(name + ' checks the native binding with and without an experiment adapter', platform, (t) => {
    const { install, probes } = fixture(t)
    const item = install(name, '2.5.1')
    const { record, manifest, adapter, bin, publication, expected } = item
    writeFileSync(record, JSON.stringify(publication))
    assert.deepEqual(list(), [expected])
    adapter()
    for (const broken of [
      { argv: ['/bin/sh'] }, { version: '2.5.0' }, { verified: false },
      { runtime_paths: ['/tmp'] }, { archive_sha256: hash('elsewhere') },
      name === 'pi' ? { inventory_sha256: hash('fake') } : { sha256: [hash('fake')] },
    ]) {
      writeFileSync(record, JSON.stringify({ ...publication, runtime: { ...publication.runtime, ...broken } }))
      assert.deepEqual(list(), [])
    }
    rmSync(record)
    assert.deepEqual(list(), [expected])
    writeFileSync(manifest, '{}')
    assert.deepEqual(list(), [])
    adapter()
    writeFileSync(bin, item.contents + '\n')
    assert.deepEqual(list(), [])
    assert.equal(probes(), 1)
  })
}

test('portable Pi checks the package identity and ignores unmounted documentation', linux, (t) => {
  const { install } = fixture(t)
  const item = install('pi', '1.10.0')
  item.portable()
  writeFileSync(join(dirname(item.bin), 'README.md'), 'local notes')
  assert.deepEqual(piVersions(), [item.expected])
  writeFileSync(item.metadata, JSON.stringify({ name: 'other', version: item.info.version }))
  item.portable()
  assert.deepEqual(piVersions(), [])
})

test('Pi binds only the executable and its own matching package metadata', linux, (t) => {
  const { install } = fixture(t)
  const { expected, bin, metadata } = install('pi', '1.10.0')
  assert.deepEqual(piVersions(), [expected])
  const args = piSandbox(bin)
  assert.equal(args.includes(dirname(bin)), false)
  assert.equal(args[args.indexOf('/opt/pi/pi') - 1], bin)
  assert.equal(args[args.indexOf('/opt/pi/package.json') - 1], metadata)
  for (const pkg of [
    { name: 'unrelated-package', version: '1.10.0' },
    { name: '@earendil-works/pi-coding-agent', version: '1.11.0' },
  ]) {
    writeFileSync(metadata, JSON.stringify(pkg))
    assert.deepEqual(piVersions(), [])
  }
  rmSync(metadata)
  assert.deepEqual(piVersions(), [])
  writeFileSync(metadata + '.other', JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.10.0' }))
  symlinkSync(metadata + '.other', metadata)
  assert.deepEqual(piVersions(), [])
})

const x64 = { skip: linux.skip || arch !== 'x86_64' }
test('only fixed OpenCode v2 is selectable, and its sandbox mounts one executable', x64, (t) => {
  const { install, probes } = fixture(t)
  const { bin, expected, record, info } = install('opencode', '2.5.1')
  install('opencode', '1.0.0')
  install('opencode', '2.4.0-beta.1')
  install('opencode', '3.0.0')
  assert.deepEqual(opencodeVersions(), [expected])
  const config = configuration({})
  assert.deepEqual(config.status.harnesses, [{ id: 'opencode', versions: ['2.5.1'] }])
  assert.equal(config.binaries?.opencode.get('2.5.1'), bin)
  assert.deepEqual(opencodeInstallation(bin, '2.5.1'), expected)
  assert.throws(() => opencodeInstallation(bin, '2.4.0'), /未安装/)
  assert.throws(() => opencodeInstallation('/bin/sh'), /未安装/)
  assert.equal(probes(), 1)
  const args = opencodeSandbox(bin)
  assert.equal(args[args.indexOf('/opt/opencode') - 1], bin)
  assert.equal(args.includes(dirname(bin)), false)
  for (const flag of ['--clearenv', '--unshare-net', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_MODELS_FETCH'])
    assert.ok(args.includes(flag))
  writeFileSync(bin, '2.5.1\n')
  writeFileSync(record, JSON.stringify({ ...info, sha256: hash('2.5.1\n') }))
  assert.deepEqual(opencodeVersions(), [expected])
  const native = dirname(record)
  renameSync(native, native + '.old')
  mkdirSync(native)
  renameSync(native + '.old', join(native, 'editable'))
  assert.deepEqual(opencodeVersions(), [])
})

test('native launchers discover bundled Bubblewrap and respect explicit errors', x64, (t) => {
  const { install, bwrap, home } = fixture(t)
  const pi = install('pi', '1.10.0')
  const opencode = install('opencode', '2.5.1')
  assert.equal(nativeBubblewrap(), bwrap)
  delete process.env.HG_BWRAP_BIN
  assert.equal(nativeBubblewrap(), '/usr/bin/bwrap')
  const codex = install('codex', '0.178.0')
  const bundled = join(dirname(dirname(codex.bin)), 'codex-resources/bwrap')
  assert.equal(nativeBubblewrap(), bundled)
  assert.deepEqual(piVersions(), [pi.expected])
  assert.deepEqual(opencodeVersions(), [opencode.expected])
  process.env.HG_BWRAP_BIN = join(home, 'missing')
  assert.deepEqual(piVersions(), [])
  assert.deepEqual(opencodeVersions(), [])
  process.env.HG_BWRAP_BIN = 'relative'
  assert.throws(() => nativeBubblewrap(), /绝对路径/)
  assert.deepEqual(piVersions(), [])
  assert.deepEqual(opencodeVersions(), [])
})

test('a new Codex release cannot change the launcher already selected for any answer target', x64, (t) => {
  const { install } = fixture(t)
  delete process.env.HG_BWRAP_BIN
  const pi = install('pi', '1.10.0')
  const open = install('opencode', '2.5.1')
  const original = install('codex', '0.178.0')
  const selected = configuration({})
  const old = join(dirname(dirname(original.bin)), 'codex-resources/bwrap')
  const upgrade = install('codex', '0.179.0')
  const next = join(dirname(dirname(upgrade.bin)), 'codex-resources/bwrap')
  const refreshed = configuration({})
  assert.equal(launcherFor(selected, 'codex', '0.178.0'), old)
  assert.equal(launcherFor(refreshed, 'codex', '0.178.0'), old)
  assert.equal(launcherFor(refreshed, 'codex', '0.179.0'), next)
  assert.equal(launcherFor(refreshed, 'pi', '1.10.0'), next)
  assert.equal(launcherFor(refreshed, 'opencode', '2.5.1'), next)
  process.env.HG_BWRAP_BIN = '/missing/bwrap'
  const piLauncher = launcherFor(selected, 'pi', '1.10.0')
  const openLauncher = launcherFor(selected, 'opencode', '2.5.1')
  assert.equal(piLauncher, old)
  assert.equal(openLauncher, old)
  assert.deepEqual(piInstallation(pi.bin, '1.10.0', piLauncher), pi.expected)
  assert.deepEqual(opencodeInstallation(open.bin, '2.5.1', openLauncher), open.expected)
  assert.ok(!JSON.stringify(selected.status).includes(old))
})

test('a changed or missing bound launcher cannot fall back to another installation', linux, (t) => {
  const { install, bwrap } = fixture(t)
  install('pi', '1.10.0')
  install('codex', '0.178.0')
  const selected = configuration({})
  delete process.env.HG_BWRAP_BIN
  assert.equal(launcherFor(selected, 'pi', '1.10.0'), bwrap)
  assert.throws(() => launcherFor({ binaries: selected.binaries }, 'pi', '1.10.0'), /Bubblewrap/)
  assert.throws(() => launcherFor(selected, 'pi', '1.11.0'), /Bubblewrap/)
  chmodSync(bwrap, 0o600)
  assert.throws(() => launcherFor(selected, 'pi', '1.10.0'), /Bubblewrap/)
  chmodSync(bwrap, 0o700)
  writeFileSync(bwrap, launcher + '\n')
  assert.throws(() => launcherFor(selected, 'pi', '1.10.0'), /Bubblewrap/)
  rmSync(bwrap)
  assert.throws(() => launcherFor(selected, 'codex', '0.178.0'), /Bubblewrap/)
})

test('a launcher modified by its version probe cannot supply a runtime binding', linux, (t) => {
  const { install, bwrap } = fixture(t)
  install('pi', '1.10.0')
  writeFileSync(bwrap, launcher.replace('echo probe', 'echo "# changed" >> "$0"\necho probe'))
  const selected = configuration({})
  assert.deepEqual(selected.status.harnesses, [])
  assert.throws(() => launcherFor(selected, 'pi', '1.10.0'), /Bubblewrap/)
})

test('rechecking a pinned answer probes no other version or preferred executable', x64, (t) => {
  const { install, home, bwrap, probes } = fixture(t)
  const codex = install('codex', '0.178.0')
  const pi = install('pi', '1.10.0')
  const open = install('opencode', '2.5.1')
  process.env.HG_CODEX_BIN = install('codex', '0.176.0', join(home, 'manual')).bin
  install('codex', '0.179.0')
  install('pi', '1.11.0')
  install('opencode', '2.6.0')
  assert.deepEqual(installations(() => bwrap, codex.bin), [codex.expected])
  assert.deepEqual(piInstallation(pi.bin, pi.info.version, bwrap), pi.expected)
  assert.deepEqual(opencodeInstallation(open.bin, open.info.version, bwrap), open.expected)
  assert.equal(probes(), 3)
  assert.deepEqual(installations(() => bwrap, join(home, 'missing')), [])
  assert.equal(probes(), 3)
})
