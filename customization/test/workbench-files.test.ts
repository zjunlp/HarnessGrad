import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync, closeSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  listFiles, openProjectFile, outputs, pageSize, removeFile, stageFile as stage, verifyWorkbenchFiles, WorkbenchFileError,
} from '../src/workbench-files.ts'

import { uploadFile as upload } from '../src/workbench-transfer.ts'

function stageFile(dir: string, path: string, bytes: Buffer) {
  const fd = stage(dir, path, () => {})
  try { writeFileSync(fd, bytes) } finally { closeSync(fd) }
}

function downloadFile(dir: string, path: string) {
  const file = openProjectFile(dir, path)
  try { return Buffer.concat([...file.chunks()]) } finally { file.close() }
}

function uploadFile(dir: string, name: string, bytes: Buffer) {
  return upload(dir, name, (async function* () { yield bytes })(), '', {}, new AbortController().signal)
}

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hg-workbench-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'files')
  mkdirSync(dir, { mode: 0o700 })
  return { root, dir }
}

function fails(call: () => unknown, statusCode: number) {
  assert.throws(call, error => {
    assert.ok(error instanceof WorkbenchFileError)
    assert.equal(error.statusCode, statusCode)
    assert.doesNotMatch(error.message, /hg-workbench-files-|\/proc\/self|ENOENT|EACCES|EEXIST/)
    return true
  })
}

test('workbench preserves private uploads and nested outputs without overwriting files', async t => {
  const { dir } = workspace(t)
  const name = '数据 ① + #.bin'
  const data = Buffer.of(0, 1, 255, 128)
  await uploadFile(dir, name, data)
  assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
  await assert.rejects(uploadFile(dir, name, Buffer.from('replacement')), { statusCode: 409 })
  assert.deepEqual(downloadFile(dir, name), data)
  mkdirSync(join(dir, '输出 🪴', 'section 2'), { recursive: true })
  writeFileSync(join(dir, '输出 🪴/section 2/empty.txt'), '')
  verifyWorkbenchFiles(dir)
  const { files, usage } = listFiles(dir)
  assert.equal(usage.invalid, false)
  assert.deepEqual(files.sort((a, b) => a.size - b.size), [
    { path: '输出 🪴/section 2/empty.txt', size: 0 }, { path: name, size: 4 },
  ])
  assert.deepEqual(downloadFile(dir, files[0].path), Buffer.alloc(0))
  await assert.rejects(uploadFile(dir, '输出 🪴', data), { statusCode: 409 })
})

test('uploads accept a single ordinary filename and cannot shadow project configuration', async t => {
  const { root, dir } = workspace(t)
  const data = Buffer.from('test')
  for (const name of [
    '', '  ', '.', '..', '../escape', 'nested/file', '\\escape', join(root, 'escape'), 'nul\0', 'a\rb',
    'a\nb', 'a\u202eb', '\ud800', '数'.repeat(86), '.pi', '.dsh', '.opencode', '.env', 'AGENTS.md',
    'agents.override.MD', 'AGENTS.local.md', 'CLAUDE.local.md', 'CLAUDE.md', 'opencode.jsonc',
    'opencode.json', 'cordis.patch.yml', 'node_modules', 'package.json', 'bunfig.toml', 'pyproject.toml',
    'tsconfig.json', 'jsconfig.json', 'sitecustomize.py', 'usercustomize', '__pycache__', 'mcp.json',
    'models.json', 'settings.json', 'deepseek-policy.mjs', 'opencode-mcp.json', 'harnessgrad-mcp.yml',
    'auth.json', 'credentials.json', 'config.toml', 'history.sqlite', 'history.sqlite-wal',
  ]) {
    await assert.rejects(uploadFile(dir, name, data), { statusCode: 400 })
    fails(() => downloadFile(dir, name), 404)
  }
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(readdirSync(root), ['files'])
})

test('unsafe outputs prevent remounting without blocking retrieval of unrelated safe files', async t => {
  const { root, dir } = workspace(t)
  const outside = join(root, 'private')
  writeFileSync(outside, 'private')
  await uploadFile(dir, 'report', Buffer.from('ok'))
  symlinkSync(root, join(dir, 'redirect'))
  symlinkSync(outside, join(dir, 'link'))
  linkSync(outside, join(dir, 'hard'))
  execFileSync('mkfifo', [join(dir, 'pipe')])
  mkdirSync(join(dir, 'nested'))
  writeFileSync(join(dir, 'nested/AGENTS.md'), 'new instructions')
  writeFileSync(Buffer.concat([Buffer.from(dir + '/'), Buffer.of(255)]), 'malformed name')
  assert.deepEqual(listFiles(dir).files, [{ path: 'report', size: 2 }])
  assert.equal(listFiles(dir).usage.invalid, true)
  fails(() => verifyWorkbenchFiles(dir), 409)
  await assert.rejects(uploadFile(dir, 'link', Buffer.from('replace')), { statusCode: 409 })
  for (const path of [
    'redirect/private', 'link', 'hard', 'pipe', 'nested', 'nested/AGENTS.md', 'nested/../report',
    'nested//report', '../private', '/report', 'report/', './report', 'absent', '\uFFFD',
  ]) fails(() => downloadFile(dir, path), 404)
  assert.equal(downloadFile(dir, 'report').toString(), 'ok')
  assert.equal(readFileSync(outside, 'utf8'), 'private')
})

test('a redirected files directory, a symlinked ancestor or a public root cannot be used', async t => {
  const { root, dir } = workspace(t)
  await uploadFile(dir, 'data', Buffer.from('example'))
  symlinkSync(dir, join(root, 'linked'))
  symlinkSync(root, join(root, 'alias'))
  for (const target of [join(root, 'linked'), join(root, 'alias/files'), dir]) {
    if (target === dir) chmodSync(dir, 0o755)
    assert.deepEqual(listFiles(target).files, [])
    assert.equal(listFiles(target).usage.invalid, true)
    fails(() => verifyWorkbenchFiles(target), 409)
    await assert.rejects(uploadFile(target, 'new', Buffer.alloc(1)), { statusCode: 409 })
    fails(() => downloadFile(target, 'data'), 404)
  }
  assert.deepEqual(readdirSync(dir), ['data'])
})

test('sparse files and empty directories count toward configured budgets, independently of recovery', t => {
  const { dir } = workspace(t)
  const large = 129 * 1024 * 1024
  writeFileSync(join(dir, 'large'), '')
  truncateSync(join(dir, 'large'), large)
  const deep = 'd/'.repeat(17)
  mkdirSync(join(dir, deep), { recursive: true })
  writeFileSync(join(dir, deep, 'out'), 'ok')
  for (let i = 0; i < 513; i++) mkdirSync(join(dir, 'dir' + i))
  const expected = { entries: 532, files: 2, invalid: false, bytes: large + 2 }
  assert.deepEqual(verifyWorkbenchFiles(dir), expected)
  assert.deepEqual(verifyWorkbenchFiles(dir, { entries: 532, bytes: large + 2 }), expected)
  fails(() => verifyWorkbenchFiles(dir, { entries: 531 }), 413)
  fails(() => verifyWorkbenchFiles(dir, { bytes: large }), 413)
  assert.equal(downloadFile(dir, deep + 'out').toString(), 'ok')
  assert.deepEqual(listFiles(dir).usage, expected)
  const file = openProjectFile(dir, 'large')
  try {
    let count = 0
    for (const chunk of file.chunks()) count += chunk.length
    assert.equal(count, large)
  } finally { file.close() }
  removeFile(dir, deep + 'out')
  assert.equal(verifyWorkbenchFiles(dir).entries, 514)
  removeFile(dir, 'large')
  verifyWorkbenchFiles(dir, { bytes: 1 })
  fails(() => removeFile(dir, 'dir0'), 404)
})

test('paging does not silently hide entries after the first page', t => {
  const { dir } = workspace(t)
  for (let i = 0; i < pageSize + 1; i++) writeFileSync(join(dir, 'f' + i), '')
  const a = listFiles(dir)
  const b = listFiles(dir, 1)
  assert.deepEqual(a.usage, b.usage)
  assert.equal(a.files.length, pageSize)
  assert.equal(b.files.length, 1)
  assert.equal(new Set([...a.files, ...b.files].map(f => f.path)).size, pageSize + 1)
})

test('staging reconstructs nested files exclusively and never follows directory aliases', async t => {
  const { root, dir } = workspace(t)
  const bytes = Buffer.of(255, 0, 12)
  stageFile(dir, '报告 2/章节/一.txt', bytes)
  stageFile(dir, '报告 2/章节/二.txt', bytes)
  assert.equal(statSync(join(dir, '报告 2/章节')).mode & 0o777, 0o700)
  assert.equal(statSync(join(dir, '报告 2/章节/二.txt')).mode & 0o777, 0o600)
  fails(() => stageFile(dir, '报告 2/章节/一.txt', Buffer.alloc(0)), 409)
  assert.deepEqual(downloadFile(dir, '报告 2/章节/一.txt'), bytes)
  for (const path of ['dir/../escape', 'dir/.pi/config', 'dir/opencode.json', 'd/'.repeat(2048) + 'name'])
    fails(() => stageFile(dir, path, bytes), 400)
  assert.deepEqual(readdirSync(dir), ['报告 2'])
  verifyWorkbenchFiles(dir)
  symlinkSync(root, join(dir, 'alias'))
  fails(() => stageFile(dir, 'alias/outside', bytes), 409)
  assert.deepEqual(readdirSync(root), ['files'])
})

test('only sandbox output scans exclude the two exact installed mounts at the root', async t => {
  const { dir } = workspace(t)
  stageFile(dir, 'summary.csv', Buffer.from('1'))
  stageFile(dir, 'nested/table.csv', Buffer.from('2'))
  const expected = listFiles(dir).files
  const listOutputs = (dir: string, has: boolean) => [...outputs(dir, has, {})].sort((a, b) => a.path.localeCompare(b.path))
  mkdirSync(join(dir, '.agents/skills'), { recursive: true })
  writeFileSync(join(dir, '.agents/skills/guide.md'), 'installed')
  assert.deepEqual(listOutputs(dir, false), expected)
  writeFileSync(join(dir, 'AGENTS.md'), 'installed instructions')
  assert.deepEqual(listOutputs(dir, true), expected)
  fails(() => listOutputs(dir, false), 409)
  assert.equal(listFiles(dir).usage.invalid, true)
  fails(() => verifyWorkbenchFiles(dir), 409)
  fails(() => downloadFile(dir, 'AGENTS.md'), 404)
  fails(() => downloadFile(dir, '.agents/skills/guide.md'), 404)
  for (const path of [
    'AGENTS.MD', 'AGENTS.override.md', 'AGENTS.local.md', '.AGENTS', '.pi', '.env', 'package.json',
    'settings.json', 'node_modules', 'nested/AGENTS.md', 'nested/CLAUDE.local.md', 'nested/.agents',
    'nested/auth.json', 'nested/config.toml', 'nested/history.sqlite',
  ]) {
    writeFileSync(join(dir, path), 'untrusted')
    fails(() => listOutputs(dir, true), 409)
    fails(() => stageFile(dir, path, Buffer.alloc(0)), 400)
    rmSync(join(dir, path))
  }
  mkdirSync(join(dir, 'nested/.agents'))
  fails(() => listOutputs(dir, true), 409)
})

test('links and wrong file types never qualify for the root mount exceptions', async t => {
  const { dir, root } = workspace(t)
  const mount = join(dir, '.agents')
  const instructions = join(dir, 'AGENTS.md')
  const outside = join(root, 'other')
  writeFileSync(outside, 'private')
  symlinkSync(root, mount)
  fails(() => [...outputs(dir, false, {})], 409)
  rmSync(mount)
  mkdirSync(mount)
  for (const create of [
    () => symlinkSync(outside, instructions), () => linkSync(outside, instructions), () => mkdirSync(instructions),
  ]) {
    create()
    fails(() => [...outputs(dir, true, {})], 409)
    rmSync(instructions, { recursive: true })
  }
})
