import type { Answer, Harness, Skill } from '../contract.ts'
import { isNodeHelper, isPythonHelper } from './bundle-files.ts'
import type { DeliveryCheck, DeliveryEntry, DeliveryReport } from './delivery-contract.ts'

export function check(status: DeliveryCheck['status'], detail: string): DeliveryCheck {
  return { status, detail }
}

export function deliveryReport(harness: Harness, version: string, skills: Skill[]): DeliveryReport {
  const pending = () => check('uncertain', '尚未执行。')
  const entries: DeliveryEntry[] = []
  for (const skill of skills) {
    for (const entry of Object.keys(skill.files ?? {}).sort()) {
      if (!isPythonHelper(entry) && !isNodeHelper(entry)) continue
      // Do not mistake a library imported by the actual entry for a separate executable.
      if (skill.entry ? entry !== skill.entry : !entry.startsWith('scripts/') && !skill.markdown.includes(entry)) continue
      entries.push({
        component: skill.name, entry,
        kind: skill.kind === 'mcp' ? 'mcp' : isPythonHelper(entry) ? 'python' : 'node',
        tool: check('uncertain', '缺少经授权的独立输入和预期结果，未验证调用。'),
        permissions: pending(),
      })
    }
  }
  return {
    format: 'lightweight', target: { harness, version, platform: process.platform, arch: process.arch },
    formats: [], entries, build: pending(), install: pending(), terminal: pending(),
    permissions: pending(), task: pending(), remove: pending(),
    tools: entries.length ? pending() : check('not-applicable', '没有脚本或 MCP 入口。'),
  }
}

export function recordCheck(report: DeliveryReport, step: 'install' | 'smoke' | 'remove', status: DeliveryCheck['status']) {
  const name = step === 'smoke' ? 'task' : step
  const subject = { install: '空白项目安装和底座识别', task: '允许复验的公开任务', remove: '卸载和残留核对' }[name]
  report[name] = check(status, subject + ({ pass: '通过。', fail: '失败。', uncertain: '未确认。', 'not-applicable': '不适用。' }[status]))
}

// A task can succeed by working around a broken tool. A successful exit is
// evidence of invocation, but cannot substitute for checking expected output.
export function summarizeEntries(report: DeliveryReport, executions: Answer['executions'] = []) {
  for (const row of report.entries) {
    const calls = executions.filter((call) => row.component === call.component && row.kind === call.kind &&
      (row.kind === 'mcp' || call.entry === row.entry))
    if (calls.some(call => call.status === 'failed')) row.tool = check('fail', '复测时入口调用失败，请检查该工具。')
    else if (!row.probeSha256 && row.tool.status === 'uncertain' && calls.some(call => call.status === 'succeeded'))
      row.tool = check('uncertain', '复测时调用成功，缺少独立的工具输出核对。')
  }
  if (report.entries.length) {
    report.tools = report.entries.some(row => row.tool.status === 'fail')
      ? check('fail', '入口调用或输出核对失败，任务成绩单独记录。')
      : report.entries.every(row => row.tool.status === 'pass')
        ? check('pass', '已核对各入口的指定调用及输出。')
        : check('uncertain', '部分入口尚无独立输出核对结果。')
  }
  const permissions = [report.permissions, ...report.entries.map(row => row.permissions)]
  if (permissions.some(p => p.status === 'fail')) report.permissions = check('fail', '有权限探针失败，请检查终端和各入口。')
  else if (permissions.some(p => p.status === 'uncertain'))
    report.permissions = check('uncertain', '部分权限未经实测。受管环境限制不会随轻量包转移至用户终端。')
}
