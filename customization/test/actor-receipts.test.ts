import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incompleteResponse, observedSkill, readCommand } from '../src/actor.ts'
import { observedPiSkill } from '../src/pi-actor.ts'
import { UnconfirmedArtifacts } from '../src/unconfirmed-artifacts.ts'

const skill = {
  name: 'receipt',
  summary: 'Fixture',
  markdown: '---\nname: receipt\ndescription: Print a receipt\n---\nUse the payment total.\n',
}
const path = '.agents/skills/receipt/SKILL.md'

test('Codex requires a matched direct read of the installed Skill and its full contents', () => {
  function read(file: string, options: { id?: string; text?: string; code?: number; dir?: string } = {}) {
    return observedSkill(
      [
        {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'a',
          arguments: JSON.stringify({ cmd: 'cat ' + file, workdir: options.dir }),
        },
        {
          type: 'function_call_output',
          call_id: options.id ?? 'a',
          output:
            'Process exited with code ' +
            (options.code ?? 0) +
            '\nOutput:\n' +
            (options.text ?? skill.markdown),
        },
      ],
      skill,
      'prepare',
    )
  }
  assert.equal(read(path), true)
  assert.equal(read('/work/' + path), true)
  assert.equal(read('inputs/example.md'), false)
  assert.equal(read(path, { dir: '/tmp' }), false)
  assert.equal(read(path, { code: 1 }), false)
  assert.equal(read(path, { id: 'other' }), false)
  assert.equal(read(path, { text: 'Use the payment total.' }), false)
  assert.equal(read(path + ' && echo hello'), false)
})

test('Pi pairs the Skill body with its own direct read or unambiguous shell invocation', () => {
  function read(file: string, tool = 'read', id = 'a', text = skill.markdown) {
    return observedPiSkill(
      [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'a',
              function: {
                name: tool,
                arguments: JSON.stringify(tool === 'bash' ? { command: 'cat ' + file } : { path: file }),
              },
            },
          ],
        },
        { role: 'tool', tool_call_id: id, content: text },
      ],
      skill,
      'prepare',
      false,
    )
  }
  for (const tool of ['read', 'bash']) {
    assert.equal(read(path, tool), true)
    assert.equal(read('inputs/example.md', tool), false)
    assert.equal(read(path, tool, 'other'), false)
    assert.equal(read(path, tool, 'a', 'Use the payment total.'), false)
  }
  assert.equal(read(path, 'other'), false)
})

test('a multi-file cat needs the complete contents of every installed operand, in order', () => {
  const other = { ...skill, name: 'second', markdown: 'Second skill.\n' }
  const installed = [skill, other]
  const command = 'cat ' + path + ' .agents/skills/second/SKILL.md'
  for (const item of installed) {
    const check = readCommand(command, item, installed)!
    assert.equal(check(skill.markdown + other.markdown), true)
    assert.equal(check(skill.markdown), false)
    assert.equal(check(other.markdown + skill.markdown), false)
  }
  assert.equal(readCommand('cat ' + path + ' user-input.md', skill, installed), undefined)
  assert.equal(readCommand(command + ' | head', skill, installed), undefined)
})

test('an interrupted answer can preserve only safe, nonempty declared file reports', () => {
  const key = 'offline-credential-fixture'
  const report = { artifacts: { 'receipt.txt': 'ok' }, extraArtifactCount: 1 }
  const failure = incompleteResponse('interrupted', report, key)
  assert.ok(failure instanceof UnconfirmedArtifacts)
  assert.deepEqual(failure.files, report)
  const rejected: Parameters<typeof incompleteResponse>[1][] = [
    undefined,
    { artifacts: {} },
    { artifacts: { 'receipt.txt': key } },
  ]
  for (const unsafe of rejected)
    assert.ok(!(incompleteResponse('interrupted', unsafe, key) instanceof UnconfirmedArtifacts))
})
