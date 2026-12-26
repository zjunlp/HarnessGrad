import type { Comparison, FileGradingScope } from '../contract.ts'
import { deliveryPaths, replyMode } from './file-contract.ts'

// Use the same frozen method targets as the evaluator. Reading an artifact
// (aggregate control, model context, script input) does not make it a target.
// A reference and several criteria for the same path count only once.
export function fileGradingScope(row: Comparison): FileGradingScope | undefined {
  const files = row.check.fileTask
  if (!files || row.grading?.status !== 'validated') return
  const { methods } = row.grading
  const paths = deliveryPaths(files)
  const targets = new Set(methods.map(method => method.path))
  const replyCriterion = methods.some(method => !method.path &&
    ['text', 'bytes', 'csv', 'json', 'model'].includes(method.kind))
  return {
    declaredFiles: paths.length,
    filesWithCriteria: paths.filter(path => targets.has(path)).length,
    reply: replyMode({ outputs: paths, reply: files.reply }),
    // The manifest allows omission by default with files. Only an explicit
    // optional setting makes a reply criterion inapplicable to an empty reply.
    replyContent: !replyCriterion ? 'none' : files.reply === 'optional' ? 'ifSubmitted' : 'criterion',
    script: methods.some(method => method.kind === 'python'),
    service: methods.some(method => method.kind === 'service') ? 'criterion' : files.service ? 'context' : 'none',
    environment: methods.some(method => method.kind === 'environment'),
  }
}

function describe(scope: FileGradingScope) {
  const { declaredFiles, filesWithCriteria, reply, replyContent, script, service, environment } = scope
  const checks = [declaredFiles ? '交付文件清单' : '是否多交文件']
  const notes: string[] = []
  if (filesWithCriteria) {
    const coverage = filesWithCriteria === declaredFiles
      ? declaredFiles + ' 个文件' + (declaredFiles === 1 ? '有判据' : '均有判据')
      : '共 ' + declaredFiles + ' 个文件，仅 ' + filesWithCriteria + ' 个有判据'
    checks.push('文件内容（' + coverage + '）')
  } else if (declaredFiles) {
    notes.push(declaredFiles + ' 个文件' + (declaredFiles === 1 ? '无' : '均无') + (script ? '单独的' : '') + '内容判据')
  }
  if (replyContent === 'ifSubmitted') checks.push('回答正文内容（如有提交）')
  else if (replyContent === 'criterion') checks.push(reply === 'optional' ? '回答正文内容（含空提交）' : '回答正文内容')
  else if (reply !== 'optional') checks.push(reply === 'required' ? '是否提交回答正文' : '是否按要求省略正文')
  if (script) checks.push('自定义脚本判项')
  if (environment) checks.push('任务环境记录')
  if (service === 'criterion') checks.push('服务操作记录')
  if (service === 'context') notes.push('模拟服务仅供作答，未设置服务操作判据')
  return [(checks.length === 1 ? '仅核对' : '核对') + checks.join('、'), ...notes].join('。')
}

export function gradingActivity(row: Comparison) {
  // The same journal survives publication. Keep even the number and kinds
  // of criteria out of it for reserved, sealed and historical comparisons.
  if (row.kind !== 'development' || row.source === 'history') {
    const subject = row.kind === 'validation' ? '验收答卷' : '匿名答卷'
    return { start: '按锁定判据核对' + subject, summary: subject + '核对结束' }
  }
  const fileGrading = fileGradingScope(row)
  if (fileGrading) {
    const start = describe(fileGrading)
    return { start, summary: '本次' + start, fileGrading }
  }
  if (row.check.scoring || row.check.fileTask)
    return { start: '按已验证的评分方案逐项核对', summary: '已按评分方案完成核对' }
  return {
    start: row.check.match === 'exact' ? '按预先给出的答案逐字核对回答正文' : '独立评审正在核对回答正文',
    summary: '回答正文核对结束',
  }
}
