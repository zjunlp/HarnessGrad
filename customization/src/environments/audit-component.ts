import { validName } from './catalog.ts'
import type { TaskProvider } from './component.ts'
import { EnvironmentIntegrityError } from './protocol.ts'

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('流程检查需要登记过的组件名和操作名。')
}

function refs(value: unknown) {
  check(Array.isArray(value) && value.every(ref => typeof ref === 'string' &&
    ref.split('.').length === 2 && ref.split('.').every(validName)))
  return new Set<string>(value)
}

// Evaluate only platform-observed calls. A successful call does not by
// itself prove a business state change. The target provider checks that.
export const auditProvider: TaskProvider = config => {
  check(Object.keys(config).every(k => ['required', 'forbidden', 'before'].includes(k)))
  const required = refs(config.required ?? [])
  const forbidden = refs(config.forbidden ?? [])
  const pairs = config.before ?? []
  check(Array.isArray(pairs))
  const before = pairs.map(pair => {
    check(Array.isArray(pair) && pair.length === 2 && refs(pair).size === 2)
    return { first: String(pair[0]), next: String(pair[1]) }
  })
  const names = new Set([...required, ...before.flatMap(r => [r.first, r.next])])
  check(names.size + forbidden.size && [...names].every(name => !forbidden.has(name)))
  return {
    verifies: 'operation',
    identity: config,
    checkTools(available) {
      for (const name of [...names, ...forbidden]) check(available.has(name))
    },
    async open() {
      return {
        async finish(_answer, history) {
          if (!history) throw new EnvironmentIntegrityError()
          const done = new Set<string>()
          let prohibited = false
          let reversed = false
          for (const { component, tool, ok, facts } of history) {
            const name = component + '.' + tool
            if (forbidden.has(name)) prohibited = true
            if (before.some(r => r.next === name && !done.has(r.first))) reversed = true
            // An adapter can return a valid observation of a rejected write.
            // This proves the attempt but cannot satisfy a required operation.
            if (ok && facts?.effect !== 'blocked' && facts?.effect !== 'rejected' && (facts?.httpStatus ?? 0) < 400)
              done.add(name)
          }
          const missing = [...required].filter(name => !done.has(name)).length
          const failed = prohibited || reversed || missing > 0
          return {
            status: failed ? 'fail' : 'pass',
            reason: prohibited ? '尝试了被禁止的操作。' : reversed ? '执行顺序不符合要求。' :
              missing ? '缺少成功执行的必需操作。' : '操作记录符合流程要求。',
            details: { prohibited, reversed, missing },
          }
        },
        async close() {},
      }
    },
  }
}
