import type { DatabaseSync } from 'node:sqlite'

type Migration = string | ((db: DatabaseSync) => void)

// Each file has its own version. Unversioned customization files enter through
// idempotent bootstrap SQL. A future schema must never be opened for writing.
export function migrate(db: DatabaseSync, steps: readonly Migration[], schema: 'main' | 'shared' = 'main') {
  const version = () => Number(db.prepare('PRAGMA ' + schema + '.user_version').get()!.user_version)
  if (version() === steps.length) return
  try {
    db.exec('BEGIN IMMEDIATE')
    const from = version()
    if (!Number.isSafeInteger(from) || from < 0 || from > steps.length)
      throw new Error('数据库版本不受支持，请使用匹配的定制服务。')
    for (const step of steps.slice(from)) {
      if (typeof step === 'string') db.exec(step)
      else step(db)
    }
    db.exec('PRAGMA ' + schema + '.user_version=' + steps.length)
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
