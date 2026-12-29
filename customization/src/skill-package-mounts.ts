import { lstatSync, realpathSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Skill } from '../contract.ts'
import { DependencyEnvironmentError, stageProjectDependencies } from './dependency-runtime.ts'
import { checkPins } from './dependency-pins.ts'
import { projectPackages, projectPython, pythonLauncher, pythonLaunchers, pythonRoot } from './deploy-python.ts'

export function systemPythonMasks(root: string) {
  const name = basename(realpathSync('/usr/bin/python3'))
  return [
    '/usr/lib/python3/dist-packages',
    '/usr/lib/' + name + '/dist-packages',
    '/usr/lib/' + name + '/site-packages',
  ].filter(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
    .flatMap(path => ['--ro-bind', join(root, 'empty'), path])
}

// Trials run the same project launcher as installations. Use the checked
// runtime digest for this temporary project, before a ZIP has been built.
export async function stageTrialPython(root: string, skills: Skill[], expected?: string) {
  if (!expected && !skills.some(projectPython)) return
  const staging = join(root, 'skill-packages')
  const { lock } = stageProjectDependencies(skills, staging)
  checkPins(skills, lock)
  if (expected && expected !== lock.sha256) throw new DependencyEnvironmentError('脚本入口或运行依赖已变化，请重新锁定候选。')
  const packages = projectPackages(skills, lock.sha256, lock)
  if (!packages) return
  const directory = join(root, pythonRoot(packages))
  await mkdir(join(directory, 'bin'), { recursive: true, mode: 0o700 })
  if (lock.components.some(c => c.packages.length)) await rename(staging, join(directory, 'packages'))
  for (const [path, content] of pythonLaunchers(skills, packages))
    await writeFile(join(root, path), content, { flag: 'wx', mode: 0o500 })
  return pythonLauncher(packages)
}
