import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contract.ts'
import type { KnowledgeEffectiveness, KnowledgeItem, MethodReceipt } from './knowledge-contract.ts'
import { canRecallSession, publicText } from './knowledge-filter.ts'
import { accessGeneration } from './knowledge-access.ts'
import { normalize, type Records } from './records.ts'

// Compare only active, visible revisions. Never provide an equality oracle
// for a script that this project's planner is unable to inspect.
function relationships(items: KnowledgeItem[], scope?: Run) {
  const keys = new Map<string, { version: number; title: string; body: string; inspectable: boolean }>()
  for (const item of items) {
    if (item.state !== 'active') continue
    const inspectable =
      !item.script || (item.authorized && (!scope || item.projectId === (scope.projectId ?? scope.id)))
    keys.set(item.id, {
      version: item.version,
      title: normalize(item.title).toLowerCase(),
      body: normalize(item.body),
      inspectable: !!inspectable,
    })
  }
  return (item: KnowledgeItem) => {
    const own = keys.get(item.id)
    const links: KnowledgeEffectiveness['related'] = []
    if (own?.version !== item.version || item.state !== 'active') return links
    for (const peer of items) {
      const key = keys.get(peer.id)
      if (!key || peer.id === item.id || peer.kind !== item.kind) continue
      if (!scope && peer.projectId !== item.projectId) continue
      const sameText = key.body === own.body && peer.appliesTo === item.appliesTo
      if (sameText && item.script && peer.script && !(own.inspectable && key.inspectable)) continue
      const duplicate = sameText && item.script === peer.script
      if (!duplicate && key.title !== own.title) continue
      links.push({
        id: peer.id,
        version: peer.version,
        title: peer.title,
        relation: duplicate ? 'duplicate' : 'conflict',
      })
    }
    return links
  }
}

function explain(item: KnowledgeItem, value: KnowledgeEffectiveness) {
  const { findings, reasons, tests, uses, feedback, related } = value
  if (item.contextChanged) {
    findings.push('context_changed')
    reasons.push('与保存时的需求、资料或判据有差异，或无法核对。可查阅原记录判断适用范围。')
  }
  if (item.state === 'inactive') {
    findings.push('inactive')
    reasons.push(item.disabledByOwner ? '来源项目已停用该版本。' : '用户已在本项目停用该版本。')
  }
  if (feedback.notApplicable) findings.push('not_applicable')
  if (feedback.effective || feedback.notApplicable)
    reasons.push(
      `用户在 ${feedback.effective} 次任务中反馈有效，在 ${feedback.notApplicable} 次任务中反馈不适用。`,
    )
  else reasons.push('本项目尚无该版本的用户反馈。')

  if (item.script) {
    if (tests.pass || tests.mismatch || tests.error)
      reasons.push(
        `脚本试用匹配 ${tests.pass} 次，输出不符 ${tests.mismatch} 次，执行失败 ${tests.error} 次。`,
      )
    else reasons.push('本项目尚未试用该版本的脚本。')
    if (uses.completed || uses.error)
      reasons.push(
        `任务中脚本运行完成 ${uses.completed} 次，执行失败 ${uses.error} 次。运行完成只表示执行结束。`,
      )
  } else if (uses.referenced) {
    const kind = item.kind === 'experience' ? '经验' : '文字方法'
    reasons.push(`定制 Agent 在 ${uses.referenced} 次任务中自报引用该${kind}。引用不能证明实际采纳或有效。`)
  } else reasons.push('本项目尚无该版本的引用记录。')

  const testFailure = tests.mismatch || tests.error
  if (testFailure || uses.error) findings.push('failure')
  if (
    (feedback.effective && feedback.notApplicable) ||
    (tests.pass && testFailure) ||
    (uses.completed && uses.error)
  ) {
    findings.push('mixed')
    reasons.push('同一版本有不同的反馈或运行结果，请复核适用条件和失败情形。')
  }
  if (related.some((other) => other.relation === 'duplicate')) {
    findings.push('duplicate')
    reasons.push('有适用范围、正文与脚本一致的条目，合并前请核对依据。')
  }
  if (related.some((other) => other.relation === 'conflict')) {
    findings.push('conflict')
    reasons.push('有同名条目的范围、正文或脚本不同，可能冲突，请对照原文确认。')
  }
}

// Resolve each observation against its own run and the actual recipient.
// Never join whole-task scores to a method. The run IDs provide a route back
// to the original evidence without turning temporal association into credit.
export function evaluator(db: DatabaseSync, records: Records, items: KnowledgeItem[], scope?: Run) {
  const related = relationships(items, scope)
  const sessions = new Map<string, boolean>()
  function accessible(runId: string, current?: Run) {
    if (!current) return false
    const key = JSON.stringify([current.id, runId])
    if (!sessions.has(key)) {
      const project = current.projectId ?? current.id
      const run = records.get(runId, project)
      sessions.set(key, !!run && run.id === runId && (run.projectId ?? run.id) === project &&
        canRecallSession(run, current, records))
    }
    return sessions.get(key)
  }
  return (item: KnowledgeItem) => {
    const current = scope ?? records.get(item.scopeRunId)
    const project = current ? (current.projectId ?? current.id) : item.projectId
    const { id, version } = item
    const effectiveness: KnowledgeEffectiveness = {
      reasons: [],
      findings: [],
      tests: { pass: 0, mismatch: 0, error: 0 },
      uses: { referenced: 0, completed: 0, error: 0 },
      references: [],
      observations: [],
      feedback: { effective: 0, notApplicable: 0 },
      feedbackHistory: [],
      related: related(item),
    }
    const { tests, uses, references, observations, feedback, feedbackHistory } = effectiveness
    const generation = current && accessGeneration(db, current, id, version)
    for (const row of db.prepare(`
      SELECT run,operation,result,at,observationId,generation,failure,warning FROM method_observations
      WHERE id=? AND version=? AND project=? ORDER BY at DESC, rowid DESC`).all(id, version, project)) {
      const { operation, result, failure, warning } = row
      const runId = String(row.run)
      if (!accessible(runId, current)) continue
      if (operation === 'test' && (result === 'pass' || result === 'mismatch' || result === 'error')) {
        tests[result]++
      } else if (operation === 'apply' && (result === 'completed' || result === 'error')) {
        uses[result]++
      } else continue
      // Withdrawing execution access does not erase the historical outcome.
      // A renewed grant cannot restore access to the earlier receipt.
      const receipt: MethodReceipt | undefined = item.authorized && row.generation === generation ? {
        observationId: String(row.observationId),
        ...(failure && { failure: failure as MethodReceipt['failure'] }),
        ...(failure === 'output_limit' && { truncated: true }),
        ...(warning === 1 && { warning: true }),
      } : undefined
      observations.push({ runId, at: Number(row.at), operation, result, ...(receipt && { receipt }) })
    }
    const rated = new Set<string>()
    for (const row of db.prepare(`
      SELECT run,at,result,reason FROM method_feedback
      WHERE id=? AND version=? AND project=? ORDER BY seq DESC`).all(id, version, project)) {
      const runId = String(row.run)
      const { result } = row
      if (!accessible(runId, current) ||
          (result !== 'clear' && result !== 'effective' && result !== 'not_applicable')) continue
      const reason = publicText(row.reason)
      feedbackHistory.push({ runId, at: Number(row.at), result, ...(reason && { reason }) })
      if (rated.has(runId)) continue
      rated.add(runId)
      if (result === 'clear') continue
      feedback[result === 'effective' ? 'effective' : 'notApplicable']++
      if (runId === item.scopeRunId) feedback.current = result
    }
    for (const row of db.prepare(`
      SELECT run FROM applications WHERE id=? AND version=? AND project=? ORDER BY rowid DESC`)
      .all(id, version, project)) {
      const runId = String(row.run)
      if (accessible(runId, current)) references.push(runId)
    }
    if (!item.script) uses.referenced = references.length
    explain(item, effectiveness)
    return {
      ...item,
      applications: scope ? references.length : item.applications,
      effectiveness,
      lastTest: observations.find(entry => entry.operation === 'test'),
      lastUse: observations.find(entry => entry.operation === 'apply'),
    }
  }
}
