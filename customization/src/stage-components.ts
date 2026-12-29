import { skillFileBytes } from './skill-files.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Skill } from '../contract.ts'
import { isExecutableScript } from './bundle-files.ts'

// Materialize validated payload bytes in the private launch directory.
// Mounting these paths read-only also isolates a long-lived Codex session
// from subsequent edits to an installation on the host.
export async function stageComponents(root: string, skills: Skill[], instructions?: string) {
  if (instructions) await writeFile(join(root, 'AGENTS.md'), instructions, { flag: 'wx', mode: 0o400 })
  await mkdir(join(root, '.agents/skills'), { recursive: true })
  for (const skill of skills) {
    const dir = join(root, '.agents/skills', skill.name)
    for (const [name, content] of Object.entries({ 'SKILL.md': skill.markdown, ...skill.files })) {
      const path = join(dir, name)
      await mkdir(dirname(path), { recursive: true })
      const executable = isExecutableScript(name, content)
      await writeFile(path, skillFileBytes(skill, name), { flag: 'wx', mode: executable ? 0o500 : 0o400 })
    }
  }
}
