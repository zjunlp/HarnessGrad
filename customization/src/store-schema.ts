import type { DatabaseSync } from 'node:sqlite'

export const formats = { runs: 16, knowledge: 8, library: 4, shared: 5, tryouts: 1, workbench: 1 } as const

export type Store = keyof typeof formats
const names: Record<Store, string> = {
  runs: '运行记录',
  knowledge: '方法库',
  library: '私人组件库',
  shared: '项目组件库',
  tryouts: '本地试用记录',
  workbench: '交付工作台会话',
}

function unsupportedVersion(store: Store, actual: number) {
  return `${names[store]}的数据库版本不受支持（实际 ${actual}，要求 ${formats[store]}）。请核对数据来源和服务版本。`
}

// Catalog reads and backup checks open each database directly, including the project library.
export function versionProblem(db: DatabaseSync, store: Store) {
  const actual = Number(db.prepare('PRAGMA user_version').get()!.user_version)
  if (actual !== formats[store]) return unsupportedVersion(store, actual)
}

export function initializeStore(db: DatabaseSync, store: Store, ddl: string) {
  const schema = store === 'shared' ? 'shared' : 'main'
  const version = () => Number(db.prepare('PRAGMA ' + schema + '.user_version').get()!.user_version)
  const expected = formats[store]
  if (version() === expected) return
  try {
    db.exec('BEGIN IMMEDIATE')
    const current = version()
    if (current !== expected) {
      // Only initialize a database with no schema objects and no assigned version.
      if (current !== 0 || db.prepare('SELECT 1 FROM ' + schema + '.sqlite_schema LIMIT 1').get())
        throw new Error(unsupportedVersion(store, current))
      db.exec(ddl)
      db.exec('PRAGMA ' + schema + '.user_version=' + expected)
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
