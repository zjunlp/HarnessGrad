import type { AcceptanceCase, FileTask, StartRequest } from '../contract.ts'
import type { MaterialGroupInput, MaterialGroupPolicy, SearchInput } from './material-groups.ts'

export const rootInputs = 'development-inputs'

export function sameInput(a: SearchInput, b: SearchInput) {
  return a.field === b.field && a.file === b.file && a.caseId === b.caseId
}

type Example = Pick<AcceptanceCase, 'fileTask' | 'scoring' | 'expected' | 'hasScoring' | 'exact'>

// Enumerate only the fields of the submitted development task. Never walk a
// run object, generated trial or mutable history.
export function searchInventory(primary: StartRequest | undefined, cases: AcceptanceCase[]) {
  const entries: { ref: SearchInput; value: () => unknown }[] = []
  function example(row: Example, text?: string, caseId?: string) {
    const add = (field: SearchInput['field'], value: () => unknown, file?: string) => {
      entries.push({ ref: { field, ...(caseId && { caseId }), ...(file && { file }) }, value })
    }
    if (text) add('trial', () => text)
    if (row.expected) add('expected', () => row.expected)
    const task = row.fileTask
    if (task?.service) add('service', () => task.service)
    if (row.expected || row.scoring || row.hasScoring || task?.evaluators || task?.presenceOnly || task?.deliverables ||
        row.exact !== undefined || task?.reply || task?.outputMode) {
      add('scoring', () => ({
        ...(row.scoring && { scoring: row.scoring }),
        ...((row.expected || row.exact !== undefined) && { exact: row.exact ?? false }),
        ...(task?.evaluators && { evaluators: task.evaluators }), ...(task?.presenceOnly && { presenceOnly: task.presenceOnly }),
        ...(task?.outputMode && { outputMode: task.outputMode }),
        ...(task?.deliverables && { deliverables: task.deliverables }), ...(task?.reply && { reply: task.reply }),
      }))
    }
    for (const file of Object.keys(task?.inputs ?? {})) add('input', () => task!.inputs[file], file)
    for (const file of Object.keys(task?.outputs ?? {})) add('output', () => task!.outputs[file], file)
  }
  if (primary?.dailyRequest) entries.push({ ref: { field: 'dailyRequest' }, value: () => primary.dailyRequest })
  if (primary?.reference) entries.push({ ref: { field: 'reference' }, value: () => primary.reference })
  if (primary) example(primary, primary.trial)
  for (const item of cases) example(item, item.prompt, item.id)
  return entries
}

export function selectedText(value: string, range?: SearchInput['range']) {
  if (!range) return value
  const [start, end] = range
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > value.length)
    return
  const part = value.slice(start, end)
  if (part.trim() && part.isWellFormed()) return part
}

export function selectedFile(task: FileTask | undefined, ref: SearchInput) {
  return ref.file && task ? (ref.field === 'output' ? task.outputs : task.inputs)[ref.file] : undefined
}

// Resolve the single-use "all" shortcut now. On a continuation a submitted
// replacement has a new identity even when the supplied bytes are identical.
export function selectSearchInputs(
  request: StartRequest, primary: StartRequest | undefined, cases: AcceptanceCase[],
  raw?: MaterialGroupInput, before?: MaterialGroupPolicy,
): Pick<MaterialGroupPolicy, 'allowOutboundSearch' | 'searchInputs'> {
  const none = { allowOutboundSearch: false }
  if (raw?.allowOutboundSearch !== undefined && raw.searchInputs !== undefined)
    throw new Error('请为该组选择整组授权或逐项指定线索。')
  if (request.research === 'off' || raw?.allowOutboundSearch === false) return none
  if (request.research === 'all' || raw?.allowOutboundSearch) return { allowOutboundSearch: true }
  const entries = searchInventory(primary, cases)
  const selected: SearchInput[] = []
  if (raw?.searchInputs !== undefined) {
    for (const { caseIndex, ...ref } of raw.searchInputs) {
      if (caseIndex !== undefined) {
        if (ref.caseId || !cases[caseIndex]?.id) throw new Error('请核对检索线索的案例编号或位置。')
        ref.caseId = cases[caseIndex].id
      }
      const entry = entries.find(item => sameInput(item.ref, ref))
      if (!entry || selected.some(other => sameInput(other, ref))) throw new Error('检索线索重复或未对应本组的研发原件。')
      if (ref.range) {
        const value = entry.value()
        const task = ref.caseId ? cases.find(item => item.id === ref.caseId)?.fileTask : primary?.fileTask
        if (typeof value !== 'string' || (ref.file && task?.encodings?.[ref.file] === 'base64') ||
            !selectedText(value, ref.range)) throw new Error('请在原件中选择完整、非空的文本片段。')
      }
      selected.push(ref)
    }
  } else if (before && request.research === undefined) {
    for (const { ref } of entries) {
      const field = ref.field
      const original = ref.caseId ? raw?.cases === undefined
        : field === 'input' || field === 'output' || field === 'service' ? !request.fileTask && request.trial === undefined
        : field === 'scoring' ? !request.scoring && request.exact === undefined && request.expected === undefined &&
          !request.fileTask && request.trial === undefined
        : request[field] === undefined && (field !== 'expected' || request.trial === undefined)
      if (!original) continue
      const grant = before.allowOutboundSearch ? ref : before.searchInputs?.find(item => sameInput(item, ref))
      if (grant) selected.push(grant)
    }
  }
  if (!selected.length) return none
  return selected.length === entries.length && selected.every(ref => !ref.range)
    ? { allowOutboundSearch: true }
    : { allowOutboundSearch: false, searchInputs: selected }
}
