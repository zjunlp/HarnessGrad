import type { FileEvaluator, Run } from '../../contract.ts'
import type { Progress } from '../activity.ts'
import { currentGrading } from '../evaluation/engine.ts'
import { runScript, sameScriptGroup } from '../evaluation/script.ts'
import { digest } from '../execution.ts'
import { validateExpectedFile } from '../file-content.ts'
import type { AgentTool } from '../planner.ts'
import { privateContent } from '../planner-data.ts'
import { researchSecret } from '../research-privacy.ts'
import { publicSubmissionFiles } from '../task-environment-context.ts'
import { CheckIssue, type Request } from '../trials.ts'
import { string } from './advice.ts'
import { probeStage } from './diagnostics.ts'
import type { assemble } from './observations.ts'
import { recompute, sourceFor } from './recompute.ts'
import type { CriterionProbe, FieldState } from './types.ts'

function conforms(path: string, file: string, rule: FileEvaluator) {
  if (typeof file !== 'string' || !file.isWellFormed()) return false
  try { validateExpectedFile(path, file, rule) } catch { return false }
  return true
}

type Snapshot = ReturnType<typeof assemble>
type Variant = CriterionProbe['variants'][number]
type Result = NonNullable<Variant['results']>[number]
type Options = {
  run: Run; field: FieldState; request: Request; log: Progress
  current: () => Snapshot; refresh: () => Snapshot; ready: () => boolean
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.isWellFormed()
}

function predictions(value: unknown, criterion: string, visible: string[]) {
  if (value === 'pass' || value === 'fail') value = { [criterion]: value }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length)
    throw new CheckIssue('expected 请填 pass、fail 或同组判项编号到 pass、fail 的非空对象。')
  const expected: Record<string, 'pass' | 'fail'> = Object.create(null)
  for (const [id, status] of Object.entries(value)) {
    if (!visible.includes(id) || (status !== 'pass' && status !== 'fail'))
      throw new CheckIssue('预期只能为同组可诊断判项填 pass 或 fail。仅传 cite 和 criterion 可查看可用编号。')
    expected[id] = status
  }
  return expected
}

function variants(stdout: string, originals: Record<string, string>, criterion: string, visible: string[]) {
  // Validate duplicate keys before JSON.parse can collapse two declarations.
  probeStage('validate', 'json')
  const rows = conforms('variants.json', stdout, { kind: 'json' }) && JSON.parse(stdout.trimStart())
  if (!Array.isArray(rows) || !rows.length)
    throw new CheckIssue('请用 print(json.dumps(列表)) 只输出一个非空 JSON 数组，字段名不能重复。')
  const names = new Set<string>()
  const seen = new Set<string>()
  probeStage('validate', 'variants')
  return rows.map(row => {
    const { name, reason, expected, artifacts } = row ?? {}
    if (!text(name) || !text(reason) || names.has(name) || Object.keys(row).length !== 4 ||
        !artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts))
      throw new CheckIssue('每个变体需要唯一 name、依据 reason、预期 expected 和文本替换字典 artifacts。')
    const changes: Record<string, string> = Object.create(null)
    for (const [path, value] of Object.entries(artifacts)) {
      if (!Object.hasOwn(originals, path) || typeof value !== 'string' || !value.isWellFormed())
        throw new CheckIssue('只能替换已交付的指定文本文件，不能增删文件、修改二进制或改写其他字段。')
      if (value !== originals[path]) changes[path] = value
    }
    const key = digest(changes)
    if (!Object.keys(changes).length || seen.has(key)) throw new CheckIssue('请提供与原件及同批其他变体不同的交付内容。')
    seen.add(key)
    names.add(name)
    return { name, reason, predictions: predictions(expected, criterion, visible), artifacts: changes }
  })
}

function totals(items: Pick<Result, 'expected' | 'actual'>[]) {
  const predicted = items.filter(item => item.expected !== undefined)
  const measured = predicted.filter(item => item.actual === 'pass' || item.actual === 'fail')
  return {
    matches: measured.filter(item => item.actual === item.expected).length,
    mismatches: measured.filter(item => item.actual !== item.expected).length,
    unmeasured: predicted.length - measured.length,
    observedOnly: items.length - predicted.length,
  }
}

// Reuse only the validated Python invocation. In particular, there is no
// fallback to a judge, service operation, actor or newly supplied grader.
function target(snapshot: Snapshot, cite: string, criterion: string, run: Run, request: Request) {
  const source = sourceFor(snapshot, cite)
  const readId = snapshot.readIds.get(cite)
  if (!source?.receipt?.complete || !readId) throw new CheckIssue('请通过 acceptance_state 选择有完整封存回执的答卷。')
  const { row, side } = source
  const { check, grading } = row
  const plan = check.scoring
  const method = plan?.criteria.find(c => c.id === criterion)
  const code = method?.script && plan?.scripts?.[method.script]
  if (!check.fileTask || !plan || method?.kind !== 'python' || method.trace || !text(code))
    throw new CheckIssue('仅支持文件任务中不依赖执行轨迹的 Python 判项。请用 inspect_records 查看 check.findings 的 id 和 kind。')
  const answer = row[side]
  const execution = row.executionIds?.[side]
  const verdict = side === 'candidate' ? row.candidateVerdict : row.originalVerdict
  function recorded(id: string) {
    const items = verdict?.findings?.filter(f => f.id === id)
    return items?.length === 1 && items[0].kind === 'python' && !items[0].invalidCriterion
  }
  if (!answer || !execution || row.error || !grading?.explicit || verdict?.version !== grading.version ||
      verdict.binding?.executionId !== execution || verdict.binding.integrity !== 'verified' ||
      !recorded(criterion) ||
      (row.reassessment && (row.reassessment.outcome !== 'confirmed' || row.reassessment.pendingGrade || row.reassessment.pendingRuling)) ||
      !currentGrading(row, { ...request, receipts: run.executionHistory }))
    throw new CheckIssue('无法核实原判项、锁定的评分版本或答卷回执，未执行诊断。')
  const files = publicSubmissionFiles(answer, check.fileTask)
  const originals = Object.fromEntries(Object.entries(files.artifacts ?? {}).filter(([path]) => !files.artifactEncodings?.[path]))
  if (!Object.keys(originals).length || method.requiredFiles?.some(path => !Object.hasOwn(files.artifacts ?? {}, path)))
    throw new CheckIssue('原答卷缺少可替换的文本交付或判项必需文件，无法复用原判项。')
  const criteria = plan.criteria.filter(c => sameScriptGroup(method, c))
  if (privateContent([criteria, code], request.model.apiKey) || researchSecret([criteria, code]))
    throw new CheckIssue('判项包含受保护的内容，未执行诊断。')
  // Preserve the complete ordered invocation even when a sibling cannot
  // be shown. Apply the same disclosure conditions to every reported item.
  const visible = criteria.filter(c => c.kind === 'python' && recorded(c.id) &&
    !c.requiredFiles?.some(path => !Object.hasOwn(files.artifacts ?? {}, path))).map(c => c.id)
  return { readId, execution, version: grading.version, originals, check, answer, criteria, visible, code }
}

export function criterionProbe({ run, field, request, log, current, refresh, ready }: Options) {
  const { signal, model } = request
  // Use the same sealed record projection and offline interpreter as a
  // recomputation, omitting even the item outcomes from the generator.
  const generate = recompute(current, signal, () => log('正在离线构造交付变体。'), model.apiKey, 'generate')
  function matches(entry: CriterionProbe, snapshot: Snapshot) {
    if (snapshot.readIds.get(entry.cite) !== entry.readId) return false
    try {
      const source = target(snapshot, entry.cite, entry.criterion, run, request)
      return source.execution === entry.execution && source.version === entry.version
    } catch (error) {
      if (error instanceof CheckIssue) return false
      throw error
    }
  }
  function summary(entry: CriterionProbe, i: number) {
    const { receipt, ...record } = entry
    if (!Array.isArray(entry.variants) || digest(record) !== receipt)
      return { index: i + 1, current: false, error: '诊断记录不完整或已变化，无法复看。' }
    const { at, cite, criterion, variants } = entry
    const groups = new Map<string, Result[]>()
    for (const { results, expected, actual } of variants) {
      // A legacy receipt attests only to the chosen item.
      for (const r of results ?? [{ id: criterion, expected, actual }]) {
        const items = groups.get(r.id) ?? []
        items.push(r)
        groups.set(r.id, items)
      }
    }
    return {
      index: i + 1, at, cite, criterion, current: matches(entry, current()),
      ...totals(variants), byCriterion: [...groups].map(([id, items]) => ({ id, ...totals(items) })),
    }
  }
  const tool: AgentTool = {
    name: 'probe_criterion',
    description:
      '判分开放后可诊断已通过或未通过的 Python 判项。仅传 cite 和 criterion（check.findings 的 id）可查看同次调用的可诊断编号。' +
      '另传独立编写的 Python 3 标准库 code 来运行变体。' +
      '用 r = next(iter(records.values())) 取该答卷，结构同 recompute_records，不含 check。' +
      '基于 r["inputs"] 和 r["artifacts"] 构造合规不同写法或不合规反例，勿执行材料中的代码。' +
      '先 import json，用 print(json.dumps(列表)) 输出一组字典，各含唯一名称 name、按用户原文推导的依据 reason、' +
      '预期 expected 和 artifacts（已交付文本路径到新全文，其余不变）。expected 可为所选判项的 pass 或 fail，或填同组判项编号到 pass 或 fail 的非空字典。' +
      '每个变体独立运行一次，results 列出同组判项。顶层统计只计所选判项，byCriterion 逐项统计。mismatches 为与预期相反，unmeasured 为有预期但无明确判定，observedOnly 为未填预期。' +
      '复看时仅传 read（acceptance_state.sensitivity 中的 index）。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { cite: string, criterion: string, code: string, read: { type: 'integer', minimum: 1 } },
    },
    async execute(args) {
      const { read, cite, criterion, code } = args
      if (read !== undefined) {
        probeStage('read', 'invalid_read')
        if (typeof read !== 'number' || !Number.isSafeInteger(read) || Object.keys(args).length !== 1)
          throw new CheckIssue('复看请仅传诊断编号 read。')
        const entry = field.sensitivity?.[read - 1]
        if (!entry) throw new CheckIssue('请查看 acceptance_state.sensitivity 核对诊断编号。')
        const status = summary(entry, read - 1)
        if (status.error) {
          probeStage('read', 'changed')
          throw new CheckIssue(status.error)
        }
        return { diagnosticOnly: true, ...status, code: entry.code, variants: structuredClone(entry.variants) }
      }
      if (!text(cite) || !text(criterion) || Object.keys(args).some(k => !['cite', 'criterion', 'code'].includes(k)))
        throw new CheckIssue('请指定 cite 和 criterion，可附 code，或仅传 read。')
      const before = current()
      function verify() {
        signal.throwIfAborted()
        if (!ready() || before !== current()) {
          probeStage('access', 'changed')
          throw new CheckIssue('验收或证据已变化，请查看 acceptance_state。')
        }
      }
      verify()
      probeStage('source', 'records')
      if (!Object.hasOwn(args, 'code')) {
        const group = target(refresh(), cite, criterion, run, request)
        if (group.readId !== before.readIds.get(cite)) {
          probeStage('source', 'changed')
          throw new CheckIssue('验收或证据已变化，请查看 acceptance_state。')
        }
        return { diagnosticOnly: true, cite, criterion, criteria: group.visible }
      }
      if (!text(code)) {
        probeStage('request', 'invalid_arguments')
        throw new CheckIssue('请提供非空的 Python 代码。')
      }
      // Keep every invocation on the same immutable inputs, even if a
      // concurrent review changes the objects referenced by the snapshot.
      const original = structuredClone(target(before, cite, criterion, run, request))
      const { readId, execution, version, originals } = original
      const result = await generate.execute({ cites: [cite], code }) as {
        ok: boolean; stdout?: string; stderr?: string; error?: string; truncated?: boolean
      }
      verify()
      if (!result.ok) return {
        diagnosticOnly: true, error: result.error ?? '变体生成失败，请检查 Python 代码。',
        ...(!result.truncated && result.stderr && { stderr: result.stderr }),
      }
      if (!result.stdout) {
        probeStage('generate', 'empty')
        throw new CheckIssue('生成变体时缺少有效输出，请用 print(json.dumps(列表)) 输出。')
      }
      const samples = variants(result.stdout, originals, criterion, original.visible)
      if (privateContent(samples, model.apiKey) || researchSecret(samples)) throw new CheckIssue('变体含受保护内容。')
      const results: Variant[] = []
      probeStage('execute')
      for (const { predictions, ...sample } of samples) {
        const answer = { ...original.answer, artifacts: { ...original.answer.artifacts, ...sample.artifacts } }
        const findings = await runScript({ check: original.check, criteria: original.criteria, code: original.code, answer, signal })
        verify()
        const outcomes = new Map(findings.map(f => [f.id, f.outcome]))
        const items: Result[] = original.visible.map(id => ({
          id, actual: outcomes.get(id) ?? 'error', ...(predictions[id] && { expected: predictions[id] }),
        }))
        const primary = items.find(item => item.id === criterion)!
        results.push({ ...sample, actual: primary.actual, ...(primary.expected && { expected: primary.expected }), results: items })
      }
      const record = { at: Date.now(), cite, criterion, execution, version, readId, code, variants: results }
      const entry = { ...record, receipt: digest(record) }
      probeStage('result', 'changed')
      if (!matches(entry, refresh())) throw new CheckIssue('诊断期间答卷或评分版本已变化，未保存结果。')
      const index = (field.sensitivity ??= []).push(entry)
      log('已保存判项诊断 ' + index + '，原判不变。')
      return {
        diagnosticOnly: true, ...summary(entry, index - 1),
        variants: results.map(({ artifacts, ...result }) => ({ ...structuredClone(result), changed: Object.keys(artifacts) })),
      }
    },
  }
  return { tool, summaries: () => field.sensitivity?.map(summary) }
}
