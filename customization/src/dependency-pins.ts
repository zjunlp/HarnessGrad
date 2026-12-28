import { createHash } from 'node:crypto'
import type { Skill } from '../contract.ts'
import type { DependencyLock } from './project-contract.ts'
import { ActorUnavailable } from './trial-failure.ts'

// During preparation the author can keep editing the draft. During a trial an
// unavailable host, including a change between preflight and mount, pauses it.
export class DependencyEnvironmentError extends ActorUnavailable {
  constructor(message: string) {
    super(new Error(message))
  }
}

// Keep the component's published digest independent of the host used to test it.
// Pin each runtime separately so a retained tool can move between combinations.
export function pin(lock: DependencyLock, index: number) {
  const { packages, wheels } = lock.components[index]
  return createHash('sha256').update(JSON.stringify([lock.python, packages, wheels])).digest('hex')
}

export function checkPins(skills: Skill[], lock: DependencyLock) {
  skills.forEach((skill, i) => {
    if (skill.dependencyPin && skill.dependencyPin !== pin(lock, i))
      throw new DependencyEnvironmentError(skill.name + ' 的解释器或依赖文件已变化。请恢复受测环境，或显式更新依赖并重新试用。')
  })
}
