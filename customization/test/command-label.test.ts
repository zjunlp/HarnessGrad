import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scriptExecution } from '../src/actor.ts'
import { commandEvidence, commandId, commandLabel, directReadPath } from '../src/command-label.ts'

const component = 'sum-report'
const entry = 'scripts/calc/合计.py'
const skills = [{ name: component, files: { [entry]: 'print("private-source")' } }]
const path = '.agents/skills/' + component + '/' + entry
const command = 'python3 ' + path

test('single-file reads retain workdir and reject shell expressions or ambiguous operands', () => {
  const dir = '/work/.agents/skills/report/references'
  for (const reader of ['cat --', '/bin/head -n 12', '/usr/bin/tail -n7', "sed -n '2,4p'", 'sed -n "1p"']) {
    assert.equal(directReadPath(reader + " './规则.md'", dir), dir + '/规则.md')
  }
  for (const command of ['cat a b', 'cat a | cat', 'cat a\ncat b', 'cat "$HOME"', 'sed -n 1p b > a', "sed -n '1p b"]) {
    assert.equal(directReadPath(command), undefined)
  }
})

test('Node execution requires a literal installed module and keeps relative workdir evidence', () => {
  for (const entry of ['scripts/report.mjs', 'scripts/summary.cjs', 'lib/group/合计.mjs']) {
    const installed = [{ name: component, files: { [entry]: 'console.log("private-source")' } }]
    const path = '.agents/skills/' + component + '/' + entry
    const command = 'node ' + path + ' private-argument'
    const label = 'node ' + component + '/' + entry
    assert.deepEqual(commandEvidence(command, installed), { command: label, relative: commandId(command) })
    assert.deepEqual(commandEvidence("/bin/bash -lc '/bin/node /work/" + path + "'", installed), { command: label })
    assert.deepEqual(commandEvidence('/usr/bin/node /work/' + path, installed), { command: label })
    assert.equal(commandLabel('/tmp/usr/bin/node /work/' + path, installed), 'shell')
    assert.equal(commandLabel('node "./' + path + '" <<\'DATA\'\nprivate-input\nDATA', installed), label)
    assert.equal(commandLabel(command, []), 'node')
    const expected = { kind: 'node', component, entry }
    assert.deepEqual(scriptExecution(label, 0, false), { ...expected, status: 'succeeded' })
    assert.deepEqual(scriptExecution(label, 1, false), { ...expected, status: 'failed' })
    assert.deepEqual(scriptExecution(label, 0, true), { ...expected, status: 'failed' })
    assert.deepEqual(scriptExecution(label, null, false), { ...expected, status: 'unknown' })
  }
})

test('Node flags, other interpreters, reads and compound shell commands cannot establish module execution', () => {
  const entry = 'scripts/report.mjs'
  const path = '.agents/skills/' + component + '/' + entry
  const installed = [{ name: component, files: { [entry]: '', 'scripts/check.js': '', 'scripts/check.py': '' } }]
  for (const raw of [
    'node --check ' + path, 'node -e "private-code" ' + path, 'node --require ' + path,
    'node other.mjs ' + path, 'node /tmp/' + path, 'node ' + path.replace('report.mjs', 'missing.mjs'),
    'node ' + path.replace('report.mjs', 'check.js'), 'node ' + path.replace('report.mjs', 'check.py'),
    'cat ' + path, 'python3 ' + path, 'echo node ' + path, 'node ' + path + ' | cat',
    'node ' + path + ' || true', 'node ' + path + '\ntrue', 'node ' + path + ' <<EOF\n$(true)\nEOF',
  ]) {
    const label = commandLabel(raw, installed)
    assert.doesNotMatch(label, /private-|scripts\//)
    assert.equal(scriptExecution(label, 0, false), undefined)
  }
  assert.equal(scriptExecution('python3 ' + component + '/' + entry, 0, false), undefined)
  assert.equal(scriptExecution('node ' + component + '/scripts/check.py', 0, false), undefined)
})

test('only directly executable installed files can provide a shebang invocation', () => {
  for (const [extension, tool] of [['py', 'python3'], ['mjs', 'node'], ['cjs', 'node']]) {
    const file = 'scripts/probe.' + extension
    const installed = '.agents/skills/' + component + '/' + file
    const skills = [{ name: component, files: { [file]: '#!/usr/bin/env ' + tool + '\n' } }]
    const label = tool + ' ' + component + '/' + file
    const relative = './' + installed + ' private-input'
    assert.deepEqual(commandEvidence(relative, skills), { command: label, relative: commandId(relative) })
    assert.deepEqual(commandEvidence('"/work/' + installed + '" private-input', skills), { command: label })
    assert.equal(commandLabel(relative, [{ name: component, files: { [file]: '' } }]), 'shell')
    for (const raw of [relative + ' && true', 'echo ' + relative, '/tmp/' + installed])
      assert.equal(commandLabel(raw, skills), 'shell')
  }
})

test('portable Python paths require a direct invocation of an installed source file', () => {
  const list = 'scripts/requirements.txt'
  const prefix = 'python3 .agents/skills/' + component + '/'
  for (const entry of ['lib/normalize.py', 'src/pkg/main.py', 'helpers/run.py']) {
    const installed = [{ name: component, files: { [entry]: 'pass', [list]: 'example' } }]
    const label = commandLabel(prefix + entry + ' private-arg', installed)
    assert.deepEqual(scriptExecution(label, 0, false), { kind: 'python', component, entry, status: 'succeeded' })
    assert.equal(commandLabel(prefix + entry, []), 'python3')
    assert.equal(commandLabel(prefix + entry + ' && true', installed), 'shell')
    assert.equal(commandLabel(prefix + list, installed), 'python3')
    assert.equal(scriptExecution('python3 ' + component + '/' + list, 0, false), undefined)
  }
})

test('Python interpreter switches keep only the direct script operand as evidence', () => {
  const label = 'python3 ' + component + '/' + entry
  const withFlags = 'python3 -uO -W error -X utf8 -- "' + path + '" private-input'
  assert.deepEqual(commandEvidence(withFlags, skills), { command: label, relative: commandId(withFlags) })
  assert.equal(commandLabel('/usr/bin/python3 -Wignore -B /work/' + path, skills), label)
  for (const value of ['-u -c pass', '-u -m pkg', '-- -m pkg', '-u -', '-X', '-W',
    '-u other.py', '-V', '-W "warning text"', '-u echo && python3']) {
    const raw = 'python3 ' + value + ' ' + path
    assert.equal(scriptExecution(commandLabel(raw, skills), 0, false), undefined, raw)
  }
})

test('literal script heredocs retain only the installed file and the observed exit status', () => {
  for (const raw of [
    command + ' <<EOF\nprivate-input\nEOF',
    command + "<<'STDIN'\nprivate-input\nSTDIN",
    `/bin/python3 "./${path}" private-arg << "DATA"\n$(private-input)\nDATA\n`,
    `/bin/bash -lc 'python3 /work/${path} <<END\n{"private-input": 1}\nEND'`,
    `/bin/bash -lc "${command} <<'JSON'\n{\\"private-input\\": 1}\nJSON\n"`,
  ]) {
    const label = commandLabel(raw, skills)
    assert.equal(label, 'python3 ' + component + '/' + entry)
    const run = { kind: 'python', component, entry }
    assert.deepEqual(scriptExecution(label, 0, false), { ...run, status: 'succeeded' })
    assert.deepEqual(scriptExecution(label, 2, false), { ...run, status: 'failed' })
    assert.deepEqual(scriptExecution(label, 0, true), { ...run, status: 'failed' })
    assert.deepEqual(scriptExecution(label, null, false), { ...run, status: 'unknown' })
  }
})

test('reading, quoting or chaining shell commands cannot establish Python execution', () => {
  for (const raw of [
    'cat ' + path,
    'cat .agents/skills/' + component + '/SKILL.md',
    "python3 - <<'PY'\nprint('" + command + "')\nPY",
    'python3 missing.py ' + path + ' <<EOF\nprivate-input\nEOF',
    command + '.other <<EOF\nEOF',
    command + ' && true <<EOF\nEOF',
    command + ' <<EOF | cat\nEOF',
    command + ' <<EOF\nprivate-input',
    command + ' <<EOF\nEOF\ntrue',
    command + ' <<EOF\nEOF\ntrue\nEOF',
    command + ' <<EOF\n$(true)\nEOF',
    command + ' <<EOF\nE\\\nOF\ntrue\nEOF',
    command + ' <<EOF <<MORE\nEOF\nMORE',
    command + ' 2<<EOF\nEOF',
    command + " 'private-arg <<EOF\nEOF",
    "/bin/bash -lc '" + command + " <<EOF\nEOF' && echo 'private-input\nEOF'",
    '/bin/bash -lc "' + command + ' <<EOF\nEOF" && echo "private-input\nEOF"',
  ]) {
    const label = commandLabel(raw, skills)
    assert.equal(scriptExecution(label, 0, false), undefined)
    assert.doesNotMatch(label, /private-|\.py/)
  }
})

test('an overall shell exit cannot be credited to the first program', () => {
  for (const raw of [
    'ls . | head', 'cat file || true', 'node index.mjs; pwd', 'rg term file\nwc file',
    command + ' && true', '/bin/sh -c "cat file && ls"', 'python3 -c "$(echo word)"',
  ]) assert.equal(commandLabel(raw, skills), 'shell', raw)
  assert.equal(commandLabel("python3 -c 'a = 0; print(a)'", skills), 'python3')
  assert.equal(commandLabel('cat .agents/skills/' + component + '/SKILL.md other', skills), 'cat')
})
