import type { Answer, Harness, Run, Skill } from '../contract.ts'
import { isNodeHelper, isPythonHelper, skillBody } from './bundle-files.ts'
import { usesNode, usesPython } from './dependency-runtime.ts'
import type { Delivery, DeliveryCheck, DeliveryEntry, DeliveryProbeBinding, DeliveryReport, RequiredEntries } from './delivery-contract.ts'

export function check(status: DeliveryCheck['status'], detail: string): DeliveryCheck {
  return { status, detail }
}

type Target = Pick<DeliveryEntry, 'component' | 'entry' | 'kind'>
export function selectedEntries(run?: Pick<Run, 'attempts' | 'selectedAttempt'>) {
  return run?.selectedAttempt ? run.attempts?.[run.selectedAttempt - 1]?.requiredEntries : undefined
}

function script(skill: Skill, entry: string) {
  return (skill.kind ?? 'skill') === 'skill' && Object.hasOwn(skill.files ?? {}, entry) &&
    (isPythonHelper(entry) || isNodeHelper(entry))
}

// Validate both candidate input and the portable manifest against actual component files.
export function checkedEntries(skills: Skill[], value: unknown): RequiredEntries | undefined {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('requiredEntries 请按普通 Skill 名列出本版必需的脚本路径。')
  const rows = Object.entries(value).map(([name, paths]) => {
    const owner = skills.find(skill => skill.name === name)
    if (!owner || (owner.kind ?? 'skill') !== 'skill' || !Array.isArray(paths) ||
        new Set(paths).size !== paths.length || paths.some(p => typeof p !== 'string' || !script(owner, p)))
      throw new Error('requiredEntries 中的组件或脚本不匹配。每个普通 Skill 的入口只能列一次，工具和 MCP 入口自动保留。')
    return [name, [...paths].sort()] as const
  })
  return rows.length ? Object.fromEntries(rows) : undefined
}

// Keep usage with its own component. Adding a new Skill cannot silently
// declare its scripts optional or erase another Skill's required entries.
export function inheritedEntries(skills: Skill[], source: (skill: Skill) => RequiredEntries | undefined,
  explicit?: RequiredEntries) {
  const result: RequiredEntries = {}
  for (const skill of skills) {
    if ((skill.kind ?? 'skill') !== 'skill') continue
    const declarations = explicit && Object.hasOwn(explicit, skill.name) ? explicit : source(skill)
    if (declarations && Object.hasOwn(declarations, skill.name)) result[skill.name] = declarations[skill.name]
  }
  return Object.keys(result).length ? result : undefined
}

// References and templates also declare an entry file, but it isn't executable.
export function declaredEntryKind(skill: Skill): Target['kind'] | undefined {
  if (skill.kind === 'mcp') return 'mcp'
  if (skill.kind === 'tool' && skill.entry) return isPythonHelper(skill.entry) ? 'python' : 'node'
}

// A component exports its declared entry. Ordinary Skills can document one
// or more local commands. The scripts/ directory alone is not an interface.
export function deliveryTargets(skills: Skill[], requested: Pick<Target, 'component' | 'entry'>[] = [], requiredEntries?: RequiredEntries) {
  const entries: (Target & { required: boolean })[] = []
  const attachments: Target[] = []
  const usageUnknown: string[] = []
  for (const skill of skills) {
    const kind = declaredEntryKind(skill)
    const paths = requiredEntries && Object.hasOwn(requiredEntries, skill.name) ? requiredEntries[skill.name] : undefined
    if (!paths && Object.keys(skill.files ?? {}).some(path => script(skill, path)))
      usageUnknown.push(skill.name)
    const body = skillBody(skill.markdown).replace(/\.agents\/skills\/([a-z0-9-]+)\/[\p{L}\p{M}\p{N}_./-]+/gu,
      (path, owner) => owner === skill.name ? path : '')
    for (const entry of Object.keys(skill.files ?? {}).sort()) {
      if (!isPythonHelper(entry) && !isNodeHelper(entry)) continue
      const declared = kind !== undefined && entry === skill.entry
      const required = declared || !!paths?.includes(entry)
      const target: Target = { component: skill.name, entry,
        kind: declared ? kind : isPythonHelper(entry) ? 'python' : 'node' }
      // Only a manifest file can match. Never expose a tool's private imports.
      const selected = script(skill, entry) &&
        requested.some(item => item?.component === skill.name && item.entry === entry)
      if (required || selected || (script(skill, entry) && body.includes(entry))) entries.push({ ...target, required })
      else attachments.push(target)
    }
  }
  return { entries, attachments, ...(usageUnknown.length && { usageUnknown }) }
}

function entryCheck(target: Target, required: boolean): DeliveryEntry {
  return { ...target, required, permissions: check('uncertain', '尚未执行。'),
    invocation: check('uncertain', '尚无本包安装后成功调用该入口的记录。'),
    tool: check('uncertain', '尚无独立样例核对该入口的输出。') }
}

// A service runs in its own process. Its Python files are not terminal commands.
// Undocumented helpers and declared runtimes still need a terminal check.
// Ignore the harness's own shell activity when it only loaded a static Skill.
export function needsTerminal(skills: Skill[], calls: Answer['executions'] = []) {
  return skills.some(skill =>
    calls.some(call => call.component === skill.name && call.kind !== 'mcp') ||
    (skill.kind !== 'mcp' &&
      (skill.kind === 'tool' || usesPython(skill) || usesNode(skill) || !!skill.dependencies?.commands.length)))
}

export function deliveryReport(harness: Harness, version: string, skills: Skill[], requested: Pick<Target, 'component' | 'entry'>[] = [], requiredEntries?: RequiredEntries): DeliveryReport {
  const pending = () => check('uncertain', '尚未执行。')
  const { entries, attachments, usageUnknown } = deliveryTargets(skills, requested, requiredEntries)
  const terminal = needsTerminal(skills)
  const service = entries.some(e => e.kind === 'mcp')
  return {
    format: 'lightweight', target: { harness, version, platform: process.platform, arch: process.arch },
    formats: [], entries: entries.map(row => entryCheck(row, row.required)),
    ...(usageUnknown && { usageUnknown }),
    ...(attachments.length && { attachments }),
    build: pending(), install: pending(), terminal: terminal ? pending() : check('not-applicable', '该组合无需通过共享终端运行。'),
    permissions: terminal || service ? pending() : check('not-applicable', '仅加载静态内容，无脚本或服务权限需核对。'),
    task: check('not-applicable', '装后业务未测，本次未安排业务作答。'), remove: pending(),
    tools: entries.length ? pending() : check('not-applicable', '没有需单独核查的脚本或 MCP 入口。'),
  }
}

// Registration schedules a check. It does not change the candidate's declared use.
export function requireBindings(report: DeliveryReport, registered: DeliveryProbeBinding[],
  resolved: { sha256?: string }[]) {
  const ready = new Set(resolved.map(probe => probe.sha256))
  for (const binding of registered) {
    const row = report.entries.find(r => r.component === binding.component && r.entry === binding.entry)
    if (row) row.registered = true
    if (row && ready.has(binding.sha256)) continue
    report.unresolvedBindings = (report.unresolvedBindings ?? 0) + 1
    if (row) row.tool = check('uncertain', '已登记的独立检查无法用于本次重装，未核对输出。')
  }
}

// N/A is only valid when there is no runtime to check. Validate the actual
// component list as well at action time (including hidden script attachments).
function runtimeChecked(report: DeliveryReport) {
  const terminal = report.terminal?.status
  const permissions = report.permissions?.status
  if (terminal === 'pass') return permissions === 'pass'
  if (terminal !== 'not-applicable' || report.entries.some(row => row.kind !== 'mcp')) return false
  return permissions === (report.entries.length ? 'pass' : 'not-applicable')
}

export type PackageUse = 'self' | 'select' | 'share'

// Selecting a project default does not certify an unmeasured call. Keep
// verification and distribution stricter than the owner's selection.
function entryRestriction(report: DeliveryReport, use: PackageUse | 'verify') {
  if (use === 'share' && report.usageUnknown?.length)
    return '扩大共享前请先核实随包脚本的用途和相应入口。'
  for (const row of report.entries) {
    if (!row.required) continue
    const label = row.component + '/' + row.entry
    if (row.tool.status === 'fail' || row.permissions.status !== 'pass')
      return '组件入口或权限检查未通过（' + label + '）。'
    if (use === 'self') continue
    const invocation = row.invocation?.status
    if (invocation === 'fail' || (invocation !== 'pass' && row.replay?.unrecovered))
      return '必需入口的装后调用失败（' + label + '）。'
    const unmeasured = invocation === undefined || invocation === 'uncertain'
    if (invocation !== 'pass' && !(use === 'select' && unmeasured))
      return '尚未核实必需入口的装后调用（' + label + '）。'
    if (row.registered && (!row.probeSha256 || !['pass', 'not-applicable'].includes(row.tool.status)))
      return '登记的入口检查尚未完成（' + label + '）。请从原委托继续定制并重新交付。'
    if (use === 'share' && row.tool.status !== 'pass')
      return '扩大共享所需的入口输出检查尚未通过（' + label + '）。'
  }
}

export function packageRestriction(delivery: Delivery | undefined, use: PackageUse = 'self'): string | undefined {
  const report = delivery?.report
  if (!delivery?.archiveSha256 || !report || report.archiveSha256 !== delivery.archiveSha256)
    return '缺少与交付包摘要一致的重装报告。'
  if (delivery.status !== 'ready' && delivery.status !== 'unverified') return '交付检查未完成。'
  if (delivery.install !== 'pass' || report.install.status !== 'pass' || report.build.status !== 'pass')
    return '尚未通过构建或隔离安装检查。'
  if (delivery.remove !== 'pass' || report.remove.status !== 'pass') return '尚未通过卸载检查。'
  if (!runtimeChecked(report))
    return '尚未通过终端和权限检查。'
  return entryRestriction(report, use)
}

// Verification of the installed package and coverage of individual helpers
// answer different questions. Optional entry failures stay in the report.
export function deliveryVerified(report: DeliveryReport) {
  return [report.build, report.install, report.remove].every(step => step?.status === 'pass') &&
    runtimeChecked(report) && !entryRestriction(report, 'verify')
}

export function recordCheck(report: DeliveryReport, step: 'install' | 'smoke' | 'remove', status: DeliveryCheck['status']) {
  const name = step === 'smoke' ? 'task' : step
  const subject = { install: '空白项目安装和底座识别', task: '允许复验的公开任务', remove: '卸载和残留核对' }[name]
  report[name] = check(status, subject + ({ pass: '通过。', fail: '失败。', uncertain: '未确认。', 'not-applicable': '不适用。' }[status]))
  if (name === 'install' && status === 'pass') {
    const { harness, version, platform, arch, dependencySha256 } = report.target
    report.install.detail += '使用 deploy.ts install 和 check-installed 的安装器，在 ' +
      platform + '/' + arch + ' 启动受管 ' + harness + ' ' + version + '。' +
      (dependencySha256 ? '已核对 manifest.json 中的 dependencyLock。' : '')
  }
  if (name === 'remove' && status === 'pass') report.remove.detail += '使用 deploy.ts remove 的卸载器，重新启动受管底座核对。'
}

// Only exact, attributed calls count. In particular, reading SKILL.md,
// invoking a generic interpreter or producing the right file proves no call.
type Invocation = NonNullable<Answer['executions']>[number] & { trial?: number }

function matchesEntry(row: Target, call: Invocation) {
  return row.component === call.component && row.kind === call.kind && (row.kind === 'mcp' || row.entry === call.entry)
}

// Completion order only establishes that a later call to the same entry
// succeeded in this answer. It says nothing about another public trial.
export function unresolvedCalls(calls: Invocation[], required?: DeliveryEntry[]) {
  const failed = new Set<string>()
  for (const call of calls) {
    if (required && !required.some(row => row.required && matchesEntry(row, call))) continue
    const key = JSON.stringify([call.trial, call.component, call.kind, call.entry])
    if (call.status === 'failed') failed.add(key)
    else if (call.status === 'succeeded') failed.delete(key)
  }
  return failed.size
}

export function summarizeEntries(report: DeliveryReport, executions: Invocation[] = []) {
  const matches = (row: Target) => executions.filter(call => matchesEntry(row, call))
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
      const unresolved = unresolvedCalls(calls)
      if (unresolved) row.replay.unrecovered = unresolved
    }
    if (calls.some(call => call.status === 'succeeded')) {
      if (!row.probeSha256 || row.invocation?.status === 'uncertain')
        row.invocation = check('pass', '装后业务实测已成功调用该入口。')
      if (!row.probeSha256 && !row.registered && row.tool.status === 'uncertain')
        row.tool = check('uncertain', '复测时调用成功，缺少独立的工具输出核对。')
    } else if (calls.length && !row.probeSha256) {
      row.invocation = row.replay?.unrecovered
        ? check('fail', '装后业务实测调用入口失败。')
        : check('uncertain', '已观察到装后调用，未确认成功。')
    }
  }
  summarizeTools(report)
}

function summarizeTools(report: DeliveryReport) {
  const failed = report.entries.some(row => row.tool.status === 'fail')
  const missing = report.entries.filter(row => row.tool.status === 'uncertain')
  if (failed) report.tools = check('fail', report.entries.some(row => row.required && row.tool.status === 'fail')
    ? '必需入口调用或输出核对失败，任务成绩单独记录。' : '可选入口调用或输出核对失败，请查看逐项结果。')
  else if (report.unresolvedBindings)
    report.tools = check('uncertain', '有 ' + report.unresolvedBindings + ' 项登记的入口检查无法执行。')
  else if (report.entries.some(row => row.replay?.unrecovered))
    report.tools = check('uncertain', '公开任务中有入口调用失败，未在同次作答中观察到后续成功。独立检查与业务成绩另计。')
  else if (report.entries.some(row => row.required && row.invocation?.status !== 'pass'))
    report.tools = check('uncertain', '仍有必需入口未核实安装后的实际调用。')
  else if (missing.length) report.tools = check('uncertain', '有 ' + missing.length + ' 个入口未单独核对输出，业务实测另计。')
  else if (report.entries.some(row => row.tool.status === 'not-applicable'))
    report.tools = check(report.entries.every(row => row.tool.status === 'not-applicable') ? 'not-applicable' : 'uncertain',
      '仅调用的入口未核对输出，请查看逐项结果。')
  else if (report.entries.length) report.tools = check('pass', '已核对各入口的指定调用及输出。')
  const permissions = [
    ...(report.terminal.status === 'not-applicable' ? [] : [report.permissions]),
    ...report.entries.map(row => row.permissions),
  ]
  if (permissions.some(p => p.status === 'fail')) report.permissions = check('fail', '有权限探针失败，请检查终端和各入口。')
  else if (permissions.some(p => p.status === 'uncertain'))
    report.permissions = check('uncertain', '部分权限未经实测。受管环境限制不会随轻量包转移至用户终端。')
  else if (permissions.length && report.terminal.status === 'not-applicable' &&
      permissions.every(row => row.status === 'pass'))
    report.permissions = check('pass', '已核对各 MCP 服务权限。')
}
