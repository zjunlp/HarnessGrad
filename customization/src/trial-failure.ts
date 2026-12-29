import type { Skill } from '../contract.ts'

// Only a public execution failure can cross the tool boundary. Failures
// in persistence, review, authorization and private tasks remain host errors.
export class TrialFailure extends Error {
  receipt: string
  // A paired trial or a repeat may already have other answers on record.
  relatedExecutions?: string[]
  constructor(message: string, receipt: string) {
    super(message)
    this.receipt = receipt
  }
}

// A rejected account or an unusable runtime cannot be fixed by choosing
// another plugin. Keep the original cause for private file recovery.
export class ActorUnavailable extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause })
  }
}

// A launcher that never spawned is a host failure. After spawn, a required
// MCP service can also prevent the first request. Keep that trial diagnosable
// without guessing the cause from text printed by a project command.
export function startupFailure(name: string, skills: Skill[], spawned: boolean) {
  if (spawned && skills.some(skill => skill.kind === 'mcp'))
    return new Error(name + ' 在首次模型请求前退出，原因未确认。请检查 MCP 服务脚本、Python、libseccomp 和 Bubblewrap。')
  return new ActorUnavailable(new Error(name + ' 隔离环境启动失败，请检查底座、Bubblewrap 和系统权限。'))
}
