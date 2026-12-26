import type { Answer, Harness, Skill } from '../contract.ts'
import { isNodeHelper, isPythonHelper, skillBody } from './bundle-files.ts'
import type { Delivery, DeliveryCheck, DeliveryEntry, DeliveryProbeBinding, DeliveryReport } from './delivery-contract.ts'

export function check(status: DeliveryCheck['status'], detail: string): DeliveryCheck {
  return { status, detail }
}

type Target = Pick<DeliveryEntry, 'component' | 'entry' | 'kind'>
type Requested = Pick<Target, 'component' | 'entry'>

// A component exports its declared entry. Ordinary Skills can document one
// or more local commands. The scripts/ directory alone is not an interface.
export function deliveryTargets(skills: Skill[], requested: Requested[] = []) {
  const entries: (Target & { required: boolean })[] = []
  const attachments: Target[] = []
  for (const skill of skills) {
    const body = skillBody(skill.markdown).replace(/\.agents\/skills\/([a-z0-9-]+)\/[\p{L}\p{M}\p{N}_./-]+/gu,
      (path, owner) => owner === skill.name ? path : '')
    for (const entry of Object.keys(skill.files ?? {}).sort()) {
      if (!isPythonHelper(entry) && !isNodeHelper(entry)) continue
      const declared = entry === skill.entry
      const target: Target = { component: skill.name, entry,
        kind: declared && skill.kind === 'mcp' ? 'mcp' : isPythonHelper(entry) ? 'python' : 'node' }
      // Keep explicit checks of an ordinary Skill's scripts/ files possible.
      // Only a manifest file can match. Never expose a tool's private imports.
      const selected = !skill.entry && entry.startsWith('scripts/') &&
        requested.some(item => item?.component === skill.name && item.entry === entry)
      if (declared || selected || (!skill.entry && body.includes(entry))) entries.push({ ...target, required: declared || selected })
      else attachments.push(target)
    }
  }
  return { entries, attachments }
}

function entryCheck(target: Target, required: boolean): DeliveryEntry {
  return { ...target, required, permissions: check('uncertain', '尚未执行。'),
    tool: check('uncertain', '尚无独立样例核对该入口的输出。') }
}

export function deliveryReport(harness: Harness, version: string, skills: Skill[], requested: Requested[] = []): DeliveryReport {
  const pending = () => check('uncertain', '尚未执行。')
  const { entries, attachments } = deliveryTargets(skills, requested)
  return {
    format: 'lightweight', target: { harness, version, platform: process.platform, arch: process.arch },
    formats: [], entries: entries.map(row => entryCheck(row, row.required)),
    ...(attachments.length && { attachments }),
    build: pending(), install: pending(), terminal: pending(),
    permissions: pending(), task: pending(), remove: pending(),
    tools: entries.length ? pending() : check('not-applicable', '没有需单独核查的脚本或 MCP 入口。'),
  }
}

// A registered probe remains required even if the original case or its
// locked grader can no longer be resolved for this candidate.
export function requireBindings(report: DeliveryReport, registered: DeliveryProbeBinding[],
  resolved: { sha256?: string }[]) {
  const ready = new Set(resolved.map(probe => probe.sha256))
  for (const binding of registered) {
    const row = report.entries.find(r => r.component === binding.component && r.entry === binding.entry)
    if (row) row.required = true
    if (row && ready.has(binding.sha256)) continue
    report.unresolvedBindings = (report.unresolvedBindings ?? 0) + 1
    if (row) row.tool = check('uncertain', '已登记的独立检查无法用于本次重装，未核对输出。')
  }
}

export function failedInstallationChecks(report: DeliveryReport): string[] {
  const checks = ['build', 'install', 'terminal', 'permissions', 'remove'] as const
  return [
    ...checks.filter(key => report[key]?.status === 'fail'),
    ...(report.entries ?? []).filter(entry => entry.required &&
      (entry.tool.status === 'fail' || entry.permissions.status === 'fail'))
      .map(entry => entry.component + ':' + entry.entry),
  ]
}

// Verify the actual package and its installation. Business outcomes determine
// recommendations separately. A declared helper can lack an independent output
// example for personal use, but an agreed check must have a result.
export function packageRestriction(delivery: Delivery | undefined, sharing = false): string | undefined {
  const report = delivery?.report
  if (!delivery?.archiveSha256 || !report || report.archiveSha256 !== delivery.archiveSha256)
    return '缺少与交付包摘要一致的重装报告。'
  if (delivery.status !== 'ready' && delivery.status !== 'unverified') return '交付检查未完成。'
  if (delivery.install !== 'pass' || report.install.status !== 'pass' || report.build.status !== 'pass')
    return '尚未通过构建或隔离安装检查。'
  if (delivery.remove !== 'pass' || report.remove.status !== 'pass') return '尚未通过卸载检查。'
  if (report.terminal.status !== 'pass' || report.permissions.status !== 'pass')
    return '尚未通过终端和权限检查。'
  if (report.unresolvedBindings || report.tools.status === 'fail') return '登记的入口检查不完整或执行失败。'
  for (const entry of report.entries) {
    if (entry.tool.status === 'fail' || entry.permissions.status === 'fail' ||
        (entry.required && entry.permissions.status !== 'pass'))
      return '组件入口或权限检查未通过。'
    if ((entry.probeSha256 || (sharing && entry.required)) && entry.tool.status !== 'pass')
      return '必要的入口输出检查尚未通过。'
  }
}

// Verification of the installed package and coverage of individual helpers
// answer different questions. A known failure still blocks delivery.
export function deliveryVerified(report: DeliveryReport) {
  return [report.build, report.install, report.terminal, report.permissions, report.task, report.remove]
    .every(item => item.status === 'pass') && !report.unresolvedBindings && report.tools.status !== 'fail' &&
    report.entries.every(row => (!row.required || row.tool.status === 'pass') && row.tool.status !== 'fail')
}

export function recordCheck(report: DeliveryReport, step: 'install' | 'smoke' | 'remove', status: DeliveryCheck['status']) {
  const name = step === 'smoke' ? 'task' : step
  const subject = { install: '空白项目安装和底座识别', task: '允许复验的公开任务', remove: '卸载和残留核对' }[name]
  report[name] = check(status, subject + ({ pass: '通过。', fail: '失败。', uncertain: '未确认。', 'not-applicable': '不适用。' }[status]))
}

// Only exact, attributed calls count. In particular, reading SKILL.md,
// invoking a generic interpreter or producing the right file proves no call.
export function summarizeEntries(report: DeliveryReport, executions: Answer['executions'] = []) {
  const matches = (row: Target) => executions.filter(call => row.component === call.component && row.kind === call.kind &&
    (row.kind === 'mcp' || call.entry === row.entry))
  if (report.attachments) {
    report.attachments = report.attachments.filter(file => {
      if (!matches(file).length) return true
      const row = entryCheck(file, false)
      row.permissions = { ...report.permissions }
      report.entries.push(row)
      return false
    })
  }
  for (const row of report.entries) {
    const calls = matches(row)
    if (calls.length || report.task.status === 'pass') {
      row.replay = { succeeded: 0, failed: 0, unknown: 0 }
      for (const call of calls) row.replay[call.status]++
    }
    if (!row.probeSha256 && !report.unresolvedBindings && calls.some(call => call.status === 'succeeded'))
      row.tool = check('uncertain', '复测时调用成功，缺少独立的工具输出核对。')
  }
  const failed = report.entries.some(row => row.tool.status === 'fail' || row.replay?.failed)
  const missing = report.entries.filter(row => row.tool.status !== 'pass')
  if (failed) report.tools = check('fail', '入口调用或输出核对失败，任务成绩单独记录。')
  else if (report.unresolvedBindings)
    report.tools = check('uncertain', '有 ' + report.unresolvedBindings + ' 项登记的入口检查无法执行。')
  else if (missing.length) report.tools = check('uncertain', missing.some(row => row.required)
    ? '必查入口仍有输出未核实。' : '有 ' + missing.length + ' 个附带脚本未单独核对输出，业务复测另计。')
  else if (report.entries.length) report.tools = check('pass', '已核对各入口的指定调用及输出。')
  const permissions = [report.permissions, ...report.entries.map(row => row.permissions)]
  if (permissions.some(p => p.status === 'fail')) report.permissions = check('fail', '有权限探针失败，请检查终端和各入口。')
  else if (permissions.some(p => p.status === 'uncertain'))
    report.permissions = check('uncertain', '部分权限未经实测。受管环境限制不会随轻量包转移至用户终端。')
}
