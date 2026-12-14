import type { Skill } from '../contract.ts'

// A bare activity label comes from this fixed vocabulary. A script path or
// any other detail belongs to the run and may be private.
const labels = new Set(['python3', 'cat', 'sed', 'grep', 'rg', 'ls', 'head', 'tail', 'wc', 'pwd', 'node', 'shell'])

export function isGenericCommandLabel(value: string) {
  return labels.has(value)
}

// Codex renders a shell invocation as e.g. /bin/bash -lc 'python3 …'.
// Only attribute a script to Python when it is the literal first operand.
// Never copy arguments, inline code or output into the public activity log.
export function commandLabel(raw: string, skills: Pick<Skill, 'name' | 'files'>[]) {
  const wrapper = raw.match(/^\/(?:usr\/)?bin\/(?:bash|sh) -l?c (['"])([\s\S]*)\1$/)
  const inner = (wrapper?.[2] ?? raw).replace(/^[ \t]+/, '')
  const tool = inner.match(/^(?:\/bin\/)?([^ \t\n]+)(?=[ \t]|$)/)?.[1]
  if (!tool || !isGenericCommandLabel(tool)) return 'shell'
  if (tool !== 'python3' && tool !== 'cat') return tool
  // Shell operators, expansions and ambiguous quoting only get the tool name.
  if ((wrapper && inner.includes(wrapper[1])) || /[^\p{L}\p{M}\p{N}._/+=:@%,'"\t -]/u.test(inner)) return tool
  const operand = inner.split(/[ \t]+/, 2)[1]?.replace(/^(['"])(.+)\1$/, '$2')
  const match = operand?.match(/^(?:\/work\/|\.\/)?\.agents\/skills\/([a-z0-9-]+)\/(.+)$/)
  if (!match) return tool
  const [, name, file] = match
  const skill = skills.find(item => item.name === name)
  if (!skill) return tool
  if (tool === 'cat') return file === 'SKILL.md' ? 'cat ' + skill.name + '/SKILL.md' : tool
  if (!/^scripts\/.+\.py$/.test(file) || !Object.hasOwn(skill.files ?? {}, file)) return tool
  return 'python3 ' + skill.name + '/' + file
}
