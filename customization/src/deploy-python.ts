// Only the trusted installer generates these files. The ZIP contains neither
// a launcher nor a list of paths to write to or delete from the project.
import { createHash } from 'node:crypto'
import { closeSync, constants, openSync } from 'node:fs'
import { join } from 'node:path'
import type { Skill } from '../contract.ts'
import { isPythonHelper, pythonFlags, pythonScriptMain } from './bundle-files.ts'
import { hashFile, validatePackagePath } from './dependency-files.ts'
import { compatibleLock, skillPackages, stageProjectDependencies } from './dependency-runtime.ts'
import type { DependencyLock } from './project-contract.ts'

// Both proposal feedback and the installation guide describe the tested
// source for each component, without naming any operator-owned directory.
export function pythonPrerequisites(lock: DependencyLock) {
  const lines = lock.components.flatMap(({ name, packages, wheels }) => {
    if (!packages.length || !wheels) return []
    const pins = wheels.pins.join('、')
    const origin = wheels.source === 'wheelhouse' ? '本地 wheel 目录 HG_CUSTOMIZATION_WHEELHOUSE' : '获准的 PyPI 或相同内容的本地 wheel 目录'
    return [name + ' 使用 ' + wheels.platform + ' 的锁定依赖 ' + pins + '。可用已核实的缓存，重建来源为' + origin + '。']
  })
  if (lock.python) {
    const { version, sha256 } = lock.python
    const minor = version.split('.').slice(0, 2).join('.')
    lines.unshift('系统 /usr/bin/python3 需为 ' + minor + '.x 且符合组件声明的版本范围。实测版本 ' + version + '，SHA-256 ' + sha256 + '。')
  }
  return lines
}

export type ProjectPackages = {
  digest: string
  lock: DependencyLock
}

export function projectPackages(skills: Skill[], sha256: string, lock: unknown): ProjectPackages | undefined {
  if (!skills.some(skill => skillPackages(skill).length)) return
  const checked = lock as ProjectPackages['lock']
  if (!/^[a-f0-9]{64}$/.test(sha256) || !checked || checked.components?.length !== skills.length ||
    skills.some((skill, i) => checked.components[i].name !== skill.name ||
      Boolean(skillPackages(skill).length) !== Boolean(checked.components[i].packages?.length)))
    throw new Error('第三方 Python 包需要完整的交付依赖锁。')
  return { digest: sha256, lock: checked }
}

export function pythonRoot({ digest }: ProjectPackages) {
  return '.agents/.hgpy-' + digest
}

export function pythonLauncher(packages: ProjectPackages) {
  return pythonRoot(packages) + '/run'
}

// A normal "python3 relative/script.py" resolves through PATH. Other commands
// retain their original interpreter. No site hooks, bytecode writes or global
// Python settings. Match only installed script paths, including absolute ones.
function selector(entries: Record<string, string>) {
  return `#!/usr/bin/python3 -IBS
import os, sys
here = os.path.dirname(os.path.realpath(__file__))
root = os.path.dirname(here)
project = os.path.dirname(os.path.dirname(root))
# Recognize a direct script operand only. Forward ordinary interpreter
# switches to Python itself so buffering, warnings and optimization apply.
args = sys.argv[1:]
options = []
while args and args[0].startswith('-'):
    flag = args.pop(0)
    if flag == '--':
        break
    if flag.startswith(('-W', '-X')):
        options.append(flag)
        if len(flag) == 2 and args:
            options.append(args.pop(0))
    elif flag != '-' and all(c in '${pythonFlags}' for c in flag[1:]):
        options.append(flag)
    else:
        args = []
        break
paths = ${JSON.stringify(entries)}
entry = os.path.relpath(args[0], project) if args and args[0] and not args[0].startswith('-') else None
if entry not in paths:
    os.environ['PATH'] = os.pathsep.join(p for p in os.get_exec_path() if os.path.realpath(p) != here)
    os.execvp('python3', ['python3'] + sys.argv[1:])
if options:
    os.execv(sys.executable, [sys.executable, '-IBS', *options, __file__, *args])
sys.argv = args
sys.path.append(os.path.join(root, 'packages', paths[entry]))
${pythonScriptMain}
`
}

export function pythonLaunchers(skills: Skill[], packages: ProjectPackages) {
  const root = pythonRoot(packages)
  const entries: Record<string, string> = {}
  for (const skill of skills) {
    if (!skillPackages(skill).length) continue
    for (const file of Object.keys(skill.files ?? {}).filter(isPythonHelper).sort())
      entries['.agents/skills/' + skill.name + '/' + file] = skill.name
  }
  const run = `#!/bin/sh
set -eu
cd -P -- "\${0%/*}/../.."
export PATH="$PWD/${root}/bin:$PATH"
exec "$@"
`
  return new Map([[root + '/bin/python3', selector(entries)], [pythonLauncher(packages), run]])
}

export type DeploymentFile = string | ((fd: number) => void)

// The inventory records file names only. Verify the full component payload
// on install, check and removal, even after the wheel source has gone away.
export function projectPythonFiles(
  files: Map<string, DeploymentFile>, scripts: Set<string>, skills: Skill[],
  packages: ProjectPackages, source: { staging: string } | { read: (path: string) => string },
) {
  const root = pythonRoot(packages)
  const inventory = root + '/files.json'
  const groups: string[][] = []
  const staging = 'staging' in source ? source.staging : undefined
  const mismatch = new Error('项目 Python 依赖与交付锁不符。')
  if ('read' in source) {
    const saved = JSON.parse(source.read(inventory))
    if (!Array.isArray(saved)) throw mismatch
    for (const row of saved) groups.push(row)
  } else {
    const { lock } = stageProjectDependencies(skills, source.staging, (_, paths) => groups.push(paths))
    if (!compatibleLock(packages.lock, lock)) throw mismatch
  }
  files.set(inventory, JSON.stringify(groups))
  const selected = packages.lock.components.filter(item => item.packages.length)
  if (groups.length !== selected.length) throw mismatch
  const buffer = Buffer.allocUnsafe(128 * 1024)
  for (const [group, { name, wheels }] of selected.entries()) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !wheels) throw mismatch
    const paths = groups[group]
    if (!Array.isArray(paths) || !paths.length) throw mismatch
    const hash = createHash('sha256')
    for (const [index, path] of paths.entries()) {
      if (typeof path !== 'string') throw mismatch
      validatePackagePath(path)
      const key = join(root, 'packages', name, path)
      if (files.has(key)) throw mismatch
      files.set(key, (fd) => {
        const input = staging ? openSync(join(staging, name, path), constants.O_RDONLY | constants.O_NOFOLLOW) : fd
        try {
          const digest = hashFile(input, buffer, staging ? fd : undefined)
          hash.update(JSON.stringify([path, digest]))
          if (index === paths.length - 1 && hash.digest('hex') !== wheels.payloadSha256) throw mismatch
        } finally {
          if (staging) closeSync(input)
        }
      })
    }
  }
  for (const [path, content] of pythonLaunchers(skills, packages)) {
    files.set(path, content)
    scripts.add(path)
  }
}
