import { lstat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Skill } from '../contract.ts'
import { isExecutableScript } from './bundle-files.ts'

function* installedFiles(skills: Skill[]) {
  for (const skill of skills) {
    for (const [path, content] of Object.entries({ 'SKILL.md': skill.markdown, ...skill.files })) {
      const execute = isExecutableScript(path, content) ? 0o100 : 0
      yield { path: join('.agents/skills', skill.name, path), content, execute }
    }
  }
}

// Restored files can have lost or gained execute bits. Overlay only files
// whose mode differs from policy, using verified bytes in the launch directory.
export async function workbenchExecutables(root: string, project: string, skills: Skill[]): Promise<string[]> {
  const mounts: string[] = []
  let index = 0
  for (const { path, content, execute } of installedFiles(skills)) {
    const info = await lstat(join(project, path))
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) throw new Error('交付组件已变化。')
    if ((info.mode & 0o111) === execute) continue
    const copy = join(root, 'workbench-file-' + index++)
    await writeFile(copy, content, { flag: 'wx', mode: 0o400 | execute })
    mounts.push('--ro-bind', copy, join('/work', path))
  }
  return mounts
}
