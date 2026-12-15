import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scriptExecution } from '../src/actor.ts'
import { commandLabel } from '../src/command-label.ts'

const component = 'sum-report'
const entry = 'scripts/calc/合计.py'
const skills = [{ name: component, files: { [entry]: 'print("private-source")' } }]
const path = '.agents/skills/' + component + '/' + entry
const command = 'python3 ' + path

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
