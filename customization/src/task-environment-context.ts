import type { Answer, Comparison, FileTask, ServiceEvidence, TaskComponentReport, TaskReport } from '../contract.ts'
import { deliveryInventory, fileEntry, openCollection, submittedPaths } from './file-contract.ts'
import { orderedOperations } from './operation-order.ts'
import { publicOperationFacts } from './environments/component.ts'
import { reviewSignals } from './environments/simulation-signals.ts'
import { taskEnvironments } from './environments/catalog.ts'
import { SubmissionIssue } from './planner.ts'

// Only the profile selected on this task is relevant. Provider settings and
// the existence of other profiles (including independent review tasks) stay private.
export function environmentContext(id?: string) {
  if (id === undefined) return {}
  const environment = taskEnvironments().find(item => item.id === id)
  if (!environment) throw new SubmissionIssue('所选任务环境未在服务端登记，请核对配置。')
  return { environment }
}

export const environmentInstructions =
  '\nenvironment 是用户选定的任务环境。系统为每次作答准备同一配置的独立环境，并按组件实际执行结果核对。后续任务自动沿用，不要提交环境编号、环境配置或组件实现代码。可同时使用文件与本地服务。仅依据公开说明设计可在该环境完成的请求，不能虚构工具、初态、隐藏检查或运行结果。不能用文字回答或模拟服务代替真实操作。正文及文件内容另行核对。无文件交付时默认仍须提交正文，允许省略时指定 reply=optional。' +
  '只读挂载和启动自检只证明环境就绪。要求读取资料并回答时须单独核对正文内容，非空答复无法证明读数正确。' +
  '\nenvironment.components[].capabilities 描述每个组件的可用操作 operations、工具用法 tools、恢复途径 recovery 和限制 limits。它们只说明可以做什么。' +
  '试用记录用 sequence 标明跨组件顺序，ok 仅表示调用成功与否。判断业务操作是否生效要看 facts.effect 及最终检查，HTTP 成功也可能没有写入。' +
  '缺少确认或效果为 unknown 时，先按 facts.recovery 提示核对状态，避免重复写入。缺少 facts 的记录不能据此推断操作结果。'

// Counts and outcomes are safe to inspect. Credentials, configuration,
// browser identities and raw requests must stay with their providers.
export function publicMeasurements({ type, details }: TaskComponentReport) {
  const result: Record<string, number | boolean | string> = {}
  if (!details) return result
  function counts(...keys: string[]) {
    for (const key of keys) {
      const value = details?.[key]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[key] = value
    }
  }
  if (type === 'web') counts('requests', 'blocked', 'total', 'passed')
  if (type === 'simulation') {
    counts('steps', 'limit', 'batches', 'nonzeroSteps', 'firstSuccessStep')
    if (typeof details.ended === 'boolean') result.ended = details.ended
  }
  if (type === 'audit') {
    counts('missing')
    if (typeof details.prohibited === 'boolean') result.prohibited = details.prohibited
    if (typeof details.reversed === 'boolean') result.reversed = details.reversed
  }
  if (type === 'runtime') {
    if (typeof details.matched === 'boolean') result.matched = details.matched
    if (details.probe === 'pass' || details.probe === 'not-configured') result.probe = details.probe
  }
  return result
}

function checkCounts({ type, details }: TaskComponentReport) {
  if (type === 'web' && details) {
    const { total, passed } = details
    if (typeof total === 'number' && typeof passed === 'number' &&
        Number.isSafeInteger(total) && Number.isSafeInteger(passed) && total >= passed && passed >= 0)
      return { total, executed: total, failed: total - passed }
  }
  const counts = type === 'repository' && details?.checks
  if (!counts || typeof counts !== 'object') return
  const { total, executed, failed } = counts as Record<string, number>
  if ([total, executed, failed].every(Number.isSafeInteger) && total >= executed && executed >= failed && failed >= 0)
    return { total, executed, failed }
}

function publicCall({ tool, ok, sequence, durationMs, facts }: TaskComponentReport['calls'][number]) {
  const safe = publicOperationFacts(facts)
  return {
    tool, ok,
    ...(sequence !== undefined && Number.isSafeInteger(sequence) && sequence > 0 && { sequence }),
    ...(durationMs !== undefined && Number.isSafeInteger(durationMs) && durationMs >= 0 && { durationMs }),
    ...(safe && { facts: safe }),
  }
}

// Never forward provider-specific payloads, hidden check bodies or call digests.
export function publicTaskReport({ id, components }: TaskReport, { review = false } = {}) {
  return {
    id,
    components: components.map(component => {
      const { id, type, status, reason, calls, verifies } = component
      const checks = checkCounts(component)
      const measurements = publicMeasurements(component)
      const signals = review && type === 'simulation' && reviewSignals(component.details)
      return { id, type, status, reason, calls: calls.map(publicCall), ...(verifies && { verifies }),
        ...(checks && { checks }), ...(signals && { signals }),
        ...(Object.keys(measurements).length > 0 && { measurements }) }
    }),
  }
}

export { orderedOperations }

export function taskOperations({ components }: TaskReport) {
  return orderedOperations(components.flatMap(({ id, calls }) =>
    calls.map(call => ({ ...publicCall(call), tool: id + '.' + call.tool }))))
}

export function publicServiceEvidence({ calls, state, browser, events }: ServiceEvidence) {
  return {
    state,
    calls: calls.map(({ method, path, status }) => ({ method, path, status })),
    ...(events && { events: events.map(({ sequence, event, method, path }) => ({ sequence, event, method, path })) }),
    ...(browser && { browser: {
      actions: browser.actions.map(a => a.action === 'click'
        ? { action: a.action, button: a.button, label: a.label, call: a.call }
        : { action: a.action }),
      ...(browser.attemptedButtons && { attemptedButtons: [...browser.attemptedButtons] }),
      ...(browser.layout && { layout: browser.layout.map(({ method, path }) => ({ method, path })) }),
    } }),
  }
}

// The collected bytes have their own encoding. A hidden comparator cannot
// tell us whether a free-form submission with the same name is binary.
export function publicSubmissionFiles(
  { artifacts, artifactEncodings, extraArtifactCount }: Answer, task?: FileTask,
): Pick<Answer, 'artifacts' | 'artifactEncodings' | 'extraArtifactCount'> {
  const submitted = task ? submittedPaths(task, { artifacts }) : []
  const extra = Object.keys(artifacts ?? {}).length - submitted.length
  const encodings = artifactEncodings ?? (task && !openCollection(task) ? task.encodings : undefined)
  const binary = submitted.filter(path => fileEntry(encodings, path) === 'base64')
  return {
    // Selecting permitted paths does not itself require reading their bytes.
    ...(artifacts && { artifacts: Object.defineProperties({}, Object.fromEntries(
      submitted.map(path => [path, Object.getOwnPropertyDescriptor(artifacts, path)!]),
    )) }),
    ...(binary.length > 0 && { artifactEncodings: Object.fromEntries(binary.map(path => [path, 'base64'])) }),
    ...((extra > 0 || extraArtifactCount !== undefined) && { extraArtifactCount: (extraArtifactCount ?? 0) + extra }),
  }
}

export function collectionScope(task: FileTask, answer: Answer) {
  const inventory = deliveryInventory(task, answer)
  const open = openCollection(task)
  const scope = inventory.unavailable ? '缺少有效采集记录，无法确认已收取的文件。'
    : open ? '按实际相对路径收取。未同名的参考路径不表示缺交，收取不代表已检查或正确。' +
      (inventory.extra ? '另有未收取的项目，没有可供核对的原件。' : '')
    : inventory.extra ? '仅收取指定路径，清单外的文件只记录数量。' : undefined
  return { ...inventory, ...(open && { open: true as const }),
    ...(answer.artifactOmissions && { omissions: answer.artifactOmissions }), ...(scope && { scope }) }
}

// A calculation can use the submitted bytes without seeing private reference paths.
export function collectionNotice(task: FileTask | undefined, answer: Answer) {
  if (!task) return
  const { scope, unavailable, omissions } = collectionScope(task, answer)
  return scope ? { scope, unavailable, omissions } : undefined
}

export function publicTrialAnswer(
  row: Comparison | undefined,
  side: 'original' | 'candidate',
  options?: { allowValidation?: boolean },
) {
  if (!row) return
  if (row.kind !== 'development' && !options?.allowValidation) return
  const answer = row[side]
  if (!answer) return
  const { service, environment, artifacts: _artifacts, artifactEncodings: _encodings, extraArtifactCount: _extra, ...visible } = answer
  const inventory = row.check.fileTask && collectionScope(row.check.fileTask, answer)
  return {
    ...visible,
    ...(inventory && (inventory.open || inventory.missing.length || inventory.extra !== 0) && { collection: inventory }),
    // An agent receiving a trial result can request a specific file later.
    // Do not inline a workspace full of incidental files into its context.
    ...(inventory?.open ? {
      ...(inventory.extra && { extraArtifactCount: inventory.extra }),
      ...(inventory.present.length && { readFiles: '按执行编号用 inspect_trial_execution 查清单和文本，或用 recompute_records 核算原件。' }),
    } : publicSubmissionFiles(answer, row.check.fileTask)),
    ...(service && { service: publicServiceEvidence(service) }),
    ...(environment && environment.id === row.check.fileTask?.environment && { environment: publicTaskReport(environment) }),
  }
}
