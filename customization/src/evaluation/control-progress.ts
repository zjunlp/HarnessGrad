import { digest } from '../execution.ts'
import type { ControlScratch } from './control-contract.ts'

export function controlProgress(
  owner: ControlScratch,
  identity: object,
  verify: () => void,
  log: (message: string) => void,
) {
  const scope = digest({ format: 1, identity })
  const key = (sample: string, id: string) => digest({ scope, sample, id })
  return {
    read(sample: string, id: string) {
      const target = key(sample, id)
      const receipt = owner.pendingControls?.[scope]?.[target]
      if (receipt)
        return (['pass', 'fail'] as const).find(status => receipt === digest({ target, status }))
    },
    save(sample: string, actual: Record<string, string>) {
      verify()
      const results = ((owner.pendingControls ??= {})[scope] ??= {})
      for (const [id, status] of Object.entries(actual)) {
        const target = key(sample, id)
        results[target] = digest({ target, status })
      }
      log('已保存补充对照的判项进度，整组核验尚未完成。')
    },
    clear() {
      if (!owner.pendingControls) return
      delete owner.pendingControls[scope]
      if (!Object.keys(owner.pendingControls).length) delete owner.pendingControls
    },
  }
}

export type ControlProgress = ReturnType<typeof controlProgress>
