import type { Skill } from '../contract.ts'
import { skillBody } from './bundle-files.ts'

type Component = Pick<Skill, 'kind' | 'markdown' | 'name'>

// Preserve proposal order. Only the instruction body goes into the native
// project file. In particular, frontmatter never becomes an instruction.
export function projectInstructions(skills: readonly Component[]): string | undefined {
  const blocks = skills.filter((s) => s.kind === 'instruction').map(({ name, markdown }) => {
    const body = skillBody(markdown)
    if (!body || /<!--\s*\/?harnessgrad:/i.test(body))
      throw new Error('请检查项目指令 ' + name + ' 的正文，避免嵌套组件分隔符。')
    return '<!-- harnessgrad:' + name + ' -->\n' + body + '\n<!-- /harnessgrad:' + name + ' -->'
  })
  return blocks.length ? blocks.join('\n\n') + '\n' : undefined
}

// Called only for a tool result. A directory listing, discovery description
// or an incomplete excerpt alone does not establish that the entry was read.
export function observedResource(skill: Pick<Skill, 'kind' | 'entry' | 'files' | 'fileEncodings'>, text: string) {
  if ((skill.kind !== 'reference' && skill.kind !== 'template') || !skill.entry) return false
  if (skill.fileEncodings?.[skill.entry]) return false
  const content = skill.files?.[skill.entry]
  if (!content?.trim()) return false
  const value = content.replaceAll('\r\n', '\n').trim()
  return ('\n' + text.replaceAll('\r\n', '\n').trim() + '\n').includes('\n' + value + '\n')
}
