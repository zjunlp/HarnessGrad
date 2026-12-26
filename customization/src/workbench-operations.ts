// A send and its receipt commit together before any model work starts.
// Store no second copy of the message, and never expose or log the request
// identifier in conversation history, file paths or the model's input.
import type { DatabaseSync } from 'node:sqlite'
import { RequestError } from './workflow.ts'

export type Send = { operationId: string; revision: string; prompt: string; threadId?: string }

function checkId(id: string) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
    throw new RequestError(400, '请刷新工作台。发送和核对消息都需要本次发送的随机编号（operationId，UUID v4）。')
}

export function sendReceipts(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sends(
      operation TEXT PRIMARY KEY, turn TEXT UNIQUE REFERENCES turns(id), revision TEXT, requestedThread TEXT
    ) STRICT;
  `)
  const find = db.prepare(`SELECT s.turn, s.revision, s.requestedThread, t.thread, t.prompt
    FROM sends s LEFT JOIN turns t ON t.id=s.turn WHERE s.operation=?`)
  const insert = db.prepare('INSERT INTO sends(operation,turn,revision,requestedThread) VALUES(?,?,?,?)')
  function previous({ operationId, revision, threadId, prompt }: Send) {
    checkId(operationId)
    if (typeof revision !== 'string' || !revision)
      throw new RequestError(400, '请刷新工作台。发送消息时需要项目文件版本（state 返回的 revision）。')
    const row = find.get(operationId)
    if (!row) return
    if (!row.turn) throw new RequestError(409, '该次发送已取消。请核对草稿和项目文件后重新发送。')
    if (row.prompt !== prompt || row.requestedThread !== (threadId ?? null) || row.revision !== revision)
      throw new RequestError(409, '该发送编号已用于另一条消息、会话或文件版本，请核对原记录。')
    return { threadId: row.thread, turnId: row.turn }
  }

  function record({ operationId, revision, threadId }: Send, turn: string, start: () => void) {
    db.exec('BEGIN IMMEDIATE')
    try {
      start()
      insert.run(operationId, turn, revision, threadId ?? null)
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  // A connection may fail before the original POST reaches us. Close the
  // identifier before saying "not received", so a delayed POST cannot start
  // after the user has edited the draft or chosen a new send.
  function resolve(operationId: string) {
    checkId(operationId)
    const row = find.get(operationId)
    if (row?.turn) return { accepted: true, threadId: row.thread, turnId: row.turn }
    if (!row) {
      // File snapshots span asynchronous I/O in their own transaction. Never
      // acknowledge cancellation inside a transaction that may roll back.
      if (db.isTransaction) throw new RequestError(409, '项目文件正在保存，请稍后重新核对发送状态。')
      insert.run(operationId, null, null, null)
    }
    return { accepted: false }
  }
  return { previous, record, resolve }
}
