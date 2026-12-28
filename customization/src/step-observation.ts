import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type { AgentStep, ResearchJob, Run } from '../contract.ts'
import { collectedProbe } from './dependency-probe.ts'
import type { ScriptObservation } from './script-probe-contract.ts'
import { publicText } from './knowledge-filter.ts'
import { privateContent } from './planner-data.ts'
import { publicUrl } from './research-client.ts'
import { publicTerms, researchSecret, safeOutbound } from './research-privacy.ts'
import type { AgentTool } from './session-tools.ts'
import type { StepDetails, StepItem } from './step-contract.ts'
import { stepItems } from './step-items.ts'
import { publicTrialExecutions } from './trial-files.ts'

const detailFields = new Map([
  ['propose_candidate', 'reason'],
  ['compare_variant', 'reason'],
  ['finish', 'reason'],
  ['add_probe', 'purpose'],
  ['repeat_probe', 'reason'],
  ['attach_criterion', 'reason'],
  ['ask_user', 'question'],
  ['reply_to_user', 'reply'],
  ['request_revision', 'reply'],
])

// Only the author supplies these optional, user-facing statements. Strip them
// before executing each tool so they never enter task design or public search.
const nextTools = new Set([
  'prepare_trial',
  'propose_candidate',
  'check_candidate',
  'compare_variant',
  'add_probe',
])

export function presentationFields(tool: AgentTool) {
  if (!nextTools.has(tool.name)) return tool.parameters
  return {
    ...tool.parameters,
    properties: {
      ...(tool.parameters.properties as object),
      ...(tool.name === 'prepare_trial' && {
        understanding: {
          type: 'string',
          description: '用一句话向用户说明你理解的任务、成功标准和关键约束。不复述样例、答案或私有材料。',
        },
      }),
      next: {
        type: 'string',
        description: '可选。简短说明本次操作后计划核对什么。不预告结果，不输出内部推理。',
      },
    },
  }
}

function hasHostPrivatePath(value: string): boolean {
  if (/(?:^|[\s"'(`\[])(?:file:\/\/|\/(?:home|root)\/)/iu.test(value)) return true
  const privateDirs = new Set<string>()
  const home = homedir().replace(/\/+$/, '')
  if (home && home !== '/') privateDirs.add(home)
  const customDir = process.env.HG_CUSTOMIZATION_DIR?.trim()
  if (customDir) {
    const resolved = resolve(customDir).replace(/\/+$/, '')
    if (resolved && resolved !== '/') privateDirs.add(resolved)
    const raw = customDir.replace(/\/+$/, '')
    if (raw && raw !== '/') privateDirs.add(raw)
  }
  for (const dir of privateDirs) {
    if (value === dir || value.includes(dir + '/')) return true
  }
  return false
}

// The author has no access to evaluator prose. Testing its own inputs against
// that prose would let it ask which terms occur in a private review.
// Allow ordinary sandbox paths (such as /tmp/output.csv) while blocking real
// host private paths (os.homedir(), /home/, /root/, HG_CUSTOMIZATION_DIR, file://)
// and real credentials.
export function authorText(apiKey: string, value: unknown) {
  if (typeof value !== 'string' || !value.trim() || privateContent(value, apiKey) || researchSecret(value))
    return
  if (/\p{Cf}|[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(value) || hasHostPrivatePath(value)) return
  return publicText(value)?.trim()
}

export function stepInput(apiKey: string, tool: string, input: Record<string, unknown>) {
  const { understanding, next, ...args } = input
  const field = detailFields.get(tool)
  const notes = {
    ...(field && { detail: authorText(apiKey, args[field]) }),
    ...(tool === 'prepare_trial' && { understanding: authorText(apiKey, understanding) }),
    ...(nextTools.has(tool) && { next: authorText(apiKey, next) }),
  }
  return { args: nextTools.has(tool) ? args : input, notes }
}

function webItems(key: string, rows: unknown[], provider: unknown): StepItem[] {
  const items: StepItem[] = []
  const label = authorText(key, provider)
  const text = (value: unknown) => {
    const clean = authorText(key, value)
    if (clean && safeOutbound(clean)) return clean
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('url' in row) || typeof row.url !== 'string') continue
    if (privateContent(row.url, key)) continue
    let url: string
    try {
      url = publicUrl(row.url).href
    } catch {
      continue
    }
    const title = text('title' in row && row.title)
    if (!title) continue
    const summary =
      'snippet' in row
        ? text(row.snippet)
        : 'year' in row && Number.isInteger(row.year)
          ? String(row.year)
          : undefined
    items.push({ title, url, summary, provider: label })
  }
  return items
}

function researchRefs(run: Run, result: Record<string, unknown>): StepDetails {
  const note = result.finding
  const finding =
    note && typeof note === 'object' && 'id' in note ? run.findings?.find((f) => f.id === note.id) : undefined
  const references = Array.isArray(result.evidence) ? result.evidence : [result.evidence]
  const ids = new Set([result.evidenceId, finding?.evidenceId, ...references.map((r) => r?.id)])
  const evidence = run.evidence?.filter((e) => ids.has(e.id)) ?? []
  const mounted = new Set(evidence.flatMap((e) => e.sourceIds ?? [e.sourceId]))
  if (result.id && typeof result.id === 'string') mounted.add(result.id)
  if (Array.isArray(result.sources)) for (const source of result.sources) mounted.add(source?.id)
  const sources = run.sources?.flatMap((s) => (s.id && mounted.has(s.id) ? [s.id] : [])) ?? []
  return {
    ...(finding && { findingId: finding.id }),
    ...(evidence.length && { evidenceIds: evidence.map((e) => e.id) }),
    ...(sources.length && { sourceIds: sources }),
  }
}

// An initiating request can return while the external operation is pending.
// Attach the completed projection to the originating step even if the agent
// never calls wait_research_job. Never copy a nested tool response to the run.
export function recordResearch(step: AgentStep, run: Run, key: string, query: unknown, value: unknown) {
  if (!value || typeof value !== 'object') return
  const result = value as Record<string, unknown>
  if ('error' in result || result.ok === false) {
    step.result = authorText(key, result.error) ?? '操作未完成'
    return
  }
  if (step.tool === 'search_web' || step.tool === 'search_public_web') {
    if (!Array.isArray(result.results)) return
    step.query = authorText(key, publicTerms(query))
    step.total = result.results.length
    step.items = webItems(key, result.results, result.provider)
    step.result = '找到 ' + step.total + (step.tool === 'search_web' ? ' 条文献记录' : ' 条网页结果')
    return
  }
  Object.assign(step, researchRefs(run, result))
  switch (step.tool) {
    case 'fetch_source':
      step.result = '已保存文献摘要'
      break
    case 'download_source':
      step.result = result.excerpt ? '已保存原件并提取正文' : '已保存原件，未提取到正文'
      break
    case 'read_source':
      if (typeof result.text === 'string')
        step.result = '从字节 ' + result.offset + ' 开始，读取 ' + Buffer.byteLength(result.text) + ' 字节'
      break
    case 'analyze_python':
      step.result = step.evidenceIds?.length ? '已保存计算结果和代码摘要' : '执行完成，没有打印结果'
      break
    case 'list_evidence':
      step.result = '共 ' + (step.evidenceIds?.length ?? 0) + ' 条依据'
      break
    case 'list_sources':
      step.result = '共 ' + (step.sourceIds?.length ?? 0) + ' 份已保存的资料'
      break
    case 'check_evidence':
      step.result = result.changed ? '已核对留存依据，同一网址存在不同版本' : '已核对留存依据'
      break
    case 'record_finding':
      step.result = '已记录研究判断'
      break
    case 'review_findings':
      if (Array.isArray(result.claims))
        step.result =
          '共 ' +
          result.claims.length +
          ' 条结论，' +
          result.claims.filter((claim) => claim.needsReview).length +
          ' 条待复核'
      break
  }
}

export function jobSummary(job: ResearchJob) {
  return {
    running: '已提交后台处理',
    done: '后台任务已完成',
    error: '后台任务未完成',
    cancelled: '后台任务已取消',
  }[job.status]
}

export function recordStep(
  step: AgentStep,
  run: Run,
  key: string,
  args: Record<string, unknown>,
  value: unknown,
) {
  if (!value || typeof value !== 'object') return
  const { tool } = step
  const result = value as Record<string, unknown>
  if (tool === 'finish' && result.locked === false) {
    step.outcome = 'waiting'
    step.result = '尚有用户消息待处理，未锁定版本'
    return
  }
  if (tool === 'finish' && result.stoppedWithoutTarget === true) {
    step.result = '已停止并保留已有试验结果，未锁定版本'
    delete step.candidate
    return
  }
  if (tool === 'probe_script') {
    const source = collectedProbe(value)
    const { componentSha256, timing, exitCode, ok, truncated, artifacts } = value as ScriptObservation
    const { candidate } = args
    if (source && timing && componentSha256 && candidate === source.candidate) {
      step.candidate = candidate
      step.scriptProbe = {
        revision: run.conversation?.revision ?? 1,
        candidate, componentSha256, ...(source.example && { example: source.example }), probeRef: source.probeRef, inputDigest: source.inputDigest, origin: source.origin,
        component: source.component, path: source.path, dependencySha256: source.dependencySha256,
        timing: { ...timing }, exitCode, ok, truncated: truncated === true, outputFiles: Object.keys(artifacts ?? {}).length,
      }
      const elapsed = '隔离试跑耗时 ' + timing.durationMs + ' 毫秒'
      step.result = elapsed + (timing.timedOut ? '，已超时' : ok
        ? '，取得 ' + step.scriptProbe.outputFiles + ' 个文件，内容未经评分'
        : '，' + (authorText(key, result.error) ?? '未完成'))
      return
    }
  }
  if ('error' in result || result.ok === false) {
    step.result = authorText(key, result.error) ?? '操作未完成'
    return
  }
  if (result.job && typeof result.job === 'object' && 'id' in result.job) {
    const { id } = result.job
    if (['inspect_trial_job', 'wait_trial_job', 'cancel_trial_job'].includes(tool)) {
      const trial = run.trialJobs?.find(item => item.id === id)
      if (trial) step.trialJobId = trial.id
      return
    }
    const job = run.researchJobs?.find((item) => item.id === id)
    if (!job) return
    step.jobId = job.id
    if (tool === 'wait_research_job' && job.status === 'running') step.result = '查询时后台任务仍在进行'
    else if (tool === 'wait_research_job' && job.status === 'done') step.result = '已取回后台结果'
    else step.result ??= jobSummary(job)
    if (
      tool === 'wait_research_job' &&
      job.status === 'done' &&
      result.result &&
      typeof result.result === 'object'
    )
      Object.assign(step, researchRefs(run, result.result as Record<string, unknown>))
    return
  }
  if (
    [
      'search_web',
      'search_public_web',
      'fetch_source',
      'read_source',
      'download_source',
      'analyze_python',
      'list_sources',
      'list_evidence',
      'check_evidence',
      'record_finding',
      'review_findings',
    ].includes(tool)
  ) {
    recordResearch(step, run, key, args.query, result)
    return
  }
  Object.assign(step, stepItems(tool, args, value, key))
  const draft = run.editingAttempt ?? 0
  switch (tool) {
    case 'inspect_trial_execution':
    case 'diagnose_trial': {
      const receipt = publicTrialExecutions(run).find(item => item.id === result.execution)
      if (receipt) step.trialExecution = receipt.id
      break
    }
    case 'list_research_jobs':
      step.result = '共 ' + (Array.isArray(result.jobs) ? result.jobs.length : 0) + ' 项后台任务'
      break
    case 'check_candidate':
    case 'compare_variant':
    case 'propose_candidate':
    case 'finish': {
      const actual = tool === 'finish' ? run.selectedAttempt ?? (run.versionKind === 'baseline' ? 0 : undefined)
        : typeof result.candidate === 'number' ? result.candidate : step.candidate
      if (actual === undefined) break
      step.candidate = actual
      const candidate = run.attempts?.[actual - 1]
      if (tool.startsWith('compare_') && typeof args.candidate === 'number') step.control = args.candidate
      if (tool === 'propose_candidate') step.control = candidate?.hypothesis?.candidate
      if (candidate?.citations?.length)
        step.evidenceIds = [...new Set(candidate.citations.map((c) => c.evidenceId))]
      break
    }
    case 'list_candidates':
    case 'record_experiment': {
      if (typeof result.candidate === 'number') step.candidate = result.candidate
      const control = (result.report as { control?: number } | undefined)?.control ??
        (Array.isArray(result.evidence) ? result.evidence[0]?.control : undefined)
      if (typeof control === 'number') step.control = control
      break
    }
    case 'read_candidate':
      // The reviewed version need not be the version currently selected.
      if (typeof args.candidate === 'number') step.candidate = args.candidate
      break
    case 'prepare_trial':
      step.candidate = 0
      if (typeof result.example === 'number') step.caseNo = result.example
      break
    case 'add_probe':
      if (result.observeOnly === true) {
        const receipt = publicTrialExecutions(run).find(item => item.id === result.execution)
        if (receipt) step.trialExecution = receipt.id
        if (result.reused) step.reused = true
        break
      }
      step.candidate = args.side === 'original' ? 0 : typeof result.candidate === 'number' ? result.candidate : draft
      if (typeof result.example === 'number') step.caseNo = result.example
      if (typeof result.review === 'number' || typeof result.review === 'string') step.reviewId = result.review
      break
  }
}
