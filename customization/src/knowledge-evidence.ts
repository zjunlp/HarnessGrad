import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../contract.ts'
import type { KnowledgeEffectiveness, KnowledgeItem, PublicPairs } from './knowledge-contract.ts'
import { historyPrompt, visibleText } from './knowledge-filter.ts'
import { addRepeats, compatibleRules, deploymentReplay, publicBaseline, publicPairs, rules, sameExecution } from './knowledge-state.ts'
import { isSnapshotArchived } from './controls.ts'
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
  const { findings, reasons, tests, uses, tasks, feedback, related } = value
  if (item.state === 'review') {
    findings.push('stale')
    reasons.push('需求、资料或相同公开输入的期望与判据不同或无法核对，请由用户重新确认适用性。')
  } else if (item.state === 'inactive') {
    findings.push('inactive')
    reasons.push('用户已在本项目停用该版本。')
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
  if (tasks.total)
    reasons.push(
      `关联 ${tasks.runs} 次任务的 ${tasks.total} 个公开首答对照，其中 ${tasks.improved} 个由失败转为通过，${tasks.regressed} 个由通过转为失败。对照覆盖整套方案，不能归因于单个条目。`,
    )
  for (const side of ['original', 'candidate'] as const) {
    const repeat = tasks.repeats?.[side]
    if (!repeat) continue
    reasons.push(`${side === 'original' ? '原版' : '候选'}公开复测通过 ${repeat.pass} 次，失败 ${repeat.fail} 次，未核实 ${repeat.uncertain} 次，无效 ${repeat.invalid} 次。复测不增加独立样本。`)
    if ((repeat.fail || repeat.uncertain || repeat.invalid) && !findings.includes('repeat_issue'))
      findings.push('repeat_issue')
  }
  if (tasks.regressed)
    reasons.push('复用前请先检查发生退步的公开案例，核对输入条件和例外，再用本次公开样例验证。')
  else if (!tasks.total)
    reasons.push('暂无与当前规则匹配的成对公开结果。复用前请核对适用条件，用本次公开样例验证。')
  if (related.some((other) => other.relation === 'duplicate')) {
    findings.push('duplicate')
    reasons.push('有适用范围、正文与脚本一致的条目，合并前请核对依据。')
  }
  if (related.some((other) => other.relation === 'conflict')) {
    findings.push('conflict')
    reasons.push('有同名条目的范围、正文或脚本不同，可能冲突，请对照原文确认。')
  }
}

// Request-local caches keep repeated application links from re-reading the same
// project. Never persist a summary: subsequent reservations can hide old cases.
export function evaluator(db: DatabaseSync, records: Records, items: KnowledgeItem[], scope?: Run) {
  const related = relationships(items, scope)
  const visible = new Map<string, ReturnType<typeof visibleText>>()
  const pairs = new Map<string, { context: string; result: PublicPairs } | undefined>()
  const contexts = new Map<string, string>()
  function context(run: Run) {
    if (!contexts.has(run.id)) contexts.set(run.id, rules(run, records))
    return contexts.get(run.id)!
  }
  let summaries: ReturnType<Records['list']> | undefined
  function measurements(runId: string, current: Run) {
    if (pairs.has(runId)) return pairs.get(runId)
    const project = current.projectId ?? current.id
    const run = records.get(runId, project)
    const baseline = run && publicBaseline(run, records)
    let result: { context: string; result: PublicPairs } | undefined
    if (
      run &&
      run.id === runId &&
      !isSnapshotArchived(run) &&
      (run.projectId ?? run.id) === project &&
      sameExecution(run, current) &&
      baseline !== undefined && !deploymentReplay(run, baseline) &&
      compatibleRules(rules(run, records), context(current)) &&
      (run.stage === 'ready' || run.stage === 'unchanged')
    ) {
      if (!visible.has(project)) visible.set(project, visibleText([current], records))
      const eligible = historyPrompt(run, current, records, visible.get(project)!)
      result = { context: rules(run, records), result: publicPairs(run.comparisons ?? [], eligible) }
    }
    pairs.set(runId, result)
    return result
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
      tasks: { runs: 0, total: 0, original: 0, candidate: 0, improved: 0, regressed: 0 },
      feedback: { effective: 0, notApplicable: 0 },
      related: related(item),
    }
    const { tests, uses, tasks, feedback } = effectiveness
    for (const { operation, result, n } of db
      .prepare(
        'SELECT operation,result,count(*) AS n FROM method_observations WHERE id=? AND version=? AND project=? GROUP BY operation,result',
      )
      .all(id, version, project)) {
      if (operation === 'test' && (result === 'pass' || result === 'mismatch' || result === 'error'))
        tests[result] = Number(n)
      if (operation === 'apply' && (result === 'completed' || result === 'error')) uses[result] = Number(n)
    }
    for (const { result, n, selected } of db
      .prepare(
        'SELECT result,count(*) AS n,max(run=?) AS selected FROM method_feedback WHERE id=? AND version=? AND project=? GROUP BY result',
      )
      .all(item.scopeRunId, id, version, project)) {
      if (result !== 'effective' && result !== 'not_applicable') continue
      feedback[result === 'effective' ? 'effective' : 'notApplicable'] = Number(n)
      if (selected) feedback.current = result
    }

    let publicResult: KnowledgeItem['publicResult']
    let applications = 0
    let untracked = 0
    if (current && item.applications) {
      // One task may have several references as its candidate changes. Count
      // the task once and require evidence of a use under the final rules.
      const links = Map.groupBy(
        db.prepare(`SELECT a.run, c.rules FROM applications a
          LEFT JOIN application_context c USING (id,version,run)
          WHERE a.id=? AND a.version=? AND (c.project=? OR c.project IS NULL)`)
          .all(id, version, project),
        (row) => row.run,
      )
      summaries ??= records.list()
      for (const row of summaries) {
        if ((row.projectId ?? row.id) !== project) continue
        const use = links.get(row.id)
        if (!use) continue
        applications++
        if (!item.script) uses.referenced++
        if (use[0].rules === null) {
          untracked++
          continue
        }
        const measured = measurements(row.id, current)
        if (!measured || !use.some(({ rules: saved }) =>
          typeof saved === 'string' && compatibleRules(saved, context(current)) && compatibleRules(saved, measured.context),
        )) continue
        const pair = measured.result
        if (!pair?.total) continue
        const { total, original, candidate, improved, regressed } = pair
        publicResult ??= { runId: row.id, total, original, candidate }
        tasks.runs++
        tasks.total += total
        tasks.original += original
        tasks.candidate += candidate
        tasks.improved += improved
        tasks.regressed += regressed
        addRepeats(tasks, pair.repeats)
      }
    }
    if (untracked)
      effectiveness.reasons.push(`有 ${untracked} 次旧引用缺少引用时的规则记录，仅保留使用次数。`)
    const unmatched = applications - untracked - tasks.runs
    if (unmatched)
      effectiveness.reasons.push(
        `有 ${unmatched} 次引用的规则或资料版本不匹配、公开判据或执行环境有变化，或任务缺少完整公开对照，未计入结果。`,
      )
    explain(item, effectiveness)
    return { ...item, applications: scope ? applications : item.applications, effectiveness, publicResult }
  }
}
