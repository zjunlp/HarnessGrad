import { validateToolArguments } from '@earendil-works/pi-ai/utils/validation'
import { randomUUID } from 'node:crypto'
import { argumentDigest, type Route } from './planner-batches.ts'
import { resultPageBytes } from './planner-results.ts'
import { privateContent } from './planner-data.ts'
import type { PlannerRequest } from './planner.ts'
import { localPath, shell, type ShellResult, type WorkspaceConfig } from './planner-shell.ts'
import { experimentTool } from './planner-tools.ts'
import { rejectionHint } from './tool-rejection.ts'

type Args = Record<string, unknown>
type Definition = PlannerRequest['tools'][number]
type Native = Definition & {
  execute(id: string, args: Args, signal?: AbortSignal): Promise<{ content: { text: string }[] }>
}
type NativeTools = Record<'createReadTool' | 'createEditTool' | 'createWriteTool' | 'createBashTool',
  (cwd: string, options: object) => Native>
type Validate = (tool: Definition, call: { name: string; arguments: Args }) => Args
type Action = Definition & { execute(args: Args, signal?: AbortSignal, callId?: string): Promise<Args> }
type Step = { tool: string; args: Args; saveAs?: string }

const object = (item: unknown): item is Args => !!item && typeof item === 'object' && !Array.isArray(item)

// One short-lived instance per session. Scratch text stays out of the
// transcript journal, shared knowledge, durable case records and other roles.
export async function workspaceTools(
  pi: NativeTools, settings: WorkspaceConfig, tools: Definition[],
  invoke: (name: string, args: Args, route?: Route, callId?: string) => Promise<Args>,
  apiKey: string,
): Promise<Action[]> {
  const validate = validateToolArguments as Validate
  const files = new Map<string, string>()
  function expired() {
    files.clear()
    return { error: '原结果已不可访问。工作区和衍生文件已清除。用 inspect_experiment 核实进度，勿重新派发。' }
  }
  function text(path: unknown) {
    const key = localPath(path)
    const content = key && files.get(key)
    if (content === undefined) throw new Error('文件不可用')
    return content
  }
  function conflict(a: string, b: string) {
    return a.startsWith(b + '/') || b.startsWith(a + '/')
  }
  function save(path: unknown, content: string) {
    const key = localPath(path)
    if (!key || !content.isWellFormed() || content.includes('\0')) throw new Error('请用工作区相对路径保存 UTF-8 文本。')
    let bytes = Buffer.byteLength(key) + Buffer.byteLength(content)
    for (const [k, data] of files) if (k !== key) {
      if (conflict(k, key)) throw new Error('文件和目录重名。')
      bytes += Buffer.byteLength(k) + Buffer.byteLength(data)
    }
    if (bytes > settings.scratch) throw new Error('工作区容量不足。')
    files.set(key, content)
  }
  const operations = {
    async access(path: string) { text(path) },
    async readFile(path: string) { return Buffer.from(text(path)) },
    async writeFile(path: string, content: string) { save(path, content) },
    async mkdir() { /* directory names are implicit in the snapshot */ },
  }
  function fileTool(tool: Native, description = tool.description): Action {
    const name = 'work_' + tool.name
    return {
      name, description, parameters: tool.parameters,
      async execute(args, signal) {
        const path = localPath(args.path)
        if (!path) return { error: '请使用 /work 内的普通文件名，避免全角等特殊空格，每段最多 255 个 UTF-8 字节。' }
        if (tool.name === 'write' && (typeof args.content !== 'string' || !args.content.isWellFormed()))
          return { error: '请提供有效的 UTF-8 文本。' }
        try {
          const result = await tool.execute(name, { ...args, path: '/work/' + path }, signal)
          return { path, output: result.content.map(item => item.text).join('\n') }
        } catch {
          signal?.throwIfAborted()
          if (tool.name !== 'write' && !files.has(path)) return { error: '工作区没有这个文件。用 work_shell 执行 ls 查看。' }
          return { error: tool.name === 'edit'
            ? '修改未保存。请用 work_read 检查原文、替换范围是否唯一且不重叠，以及容量。'
            : '工作区文件操作失败。检查路径、文本和工作区容量。' }
        }
      },
    }
  }
  // Preserve Pi's bash schema and execution hooks. Never let its default
  // filesystem, process environment or temporary output paths reach a tool.
  function bash(run: (result: ShellResult) => void) {
    return pi.createBashTool('/work', {
      exposeSessionEnvironment: false,
      operations: {
        async exec(command: string, _cwd: string, options: { signal?: AbortSignal; timeout?: number }) {
          const receipt = await shell(files, settings, command, options.timeout, options.signal)
          run(receipt)
          return { exitCode: receipt.exitCode ?? null }
        },
      },
    })
  }
  async function terminal(args: Args, signal?: AbortSignal): Promise<ShellResult> {
    let receipt: ShellResult | undefined
    const tool = bash(result => { receipt = result })
    await tool.execute('work_shell', args, signal).catch(() => { signal?.throwIfAborted() })
    return receipt ?? { error: '工作区终端不可用。' }
  }
  const allowed = new Map(tools.filter(t => experimentTool(t.name)).map(t => [t.name, t]))
  function expand(arg: unknown): unknown {
    if (Array.isArray(arg)) return arg.map(expand)
    if (!object(arg)) return arg
    if (Object.keys(arg).length === 1 && '$text' in arg) return text(arg.$text)
    if (Object.keys(arg).length === 1 && '$json' in arg) return JSON.parse(text(arg.$json))
    return Object.fromEntries(Object.entries(arg).map(([k, v]) => [k, expand(v)]))
  }
  // Both entry points resolve files before schema validation. Only the batch
  // entry point creates a plan. Direct calls keep their Pi operation identity.
  function prepare(name: string, raw: unknown): { args: Args } | { error: string } {
    const tool = allowed.get(name)
    if (!tool) return { error: '请使用当前角色可提交的工具。' }
    let values: unknown
    try { values = raw === undefined ? {} : expand(raw) }
    catch { return { error: '请检查工作区文件引用和 JSON。' } }
    if (!object(values) || privateContent(values, apiKey))
      return { error: '参数无效或含受保护内容，未提交。' }
    try { return { args: validate(tool, { name, arguments: values }) } }
    catch (e) { return { error: rejectionHint(tool, e instanceof Error ? e.message : '') } }
  }
  const toolName = { type: 'string', enum: [...allowed.keys()] }
  const direct: Action = {
    name: 'work_submit',
    description: '向 tool 直接提交一次调用。args 中用 {"$text":"路径"} 引入 /work 文本，{"$json":"路径"} 引入 JSON 值或整份参数。按目标工具规则校验和执行。',
    parameters: { type: 'object', additionalProperties: false, required: ['tool', 'args'],
      properties: { tool: toolName, args: { type: 'object' } } },
    async execute({ tool, args }, _signal, callId) {
      const name = String(tool)
      const checked = prepare(name, args)
      if ('error' in checked) return { ...checked, dispatched: false }
      return invoke(name, checked.args, undefined, callId)
    },
  }
  const entry: Action = {
    name: 'run_experiment',
    description: '按顺序调用本角色实验工具，原权限、计费和记录均生效。steps、工作区计划 path、输出计划 JSON 的 command 三选一。' +
      '计划格式 {"steps":[{"tool":"工具名","args":{},"saveAs":"可选的结果.json"}]}。参数值可用 {"$text":"文件名"} 或 {"$json":"文件名"} 引入本会话文件。' +
      '生成计划可运行 hg-experiment 工具名 JSON参数，或用 Python 的 from hg_experiment import Plan 和 Plan().add(工具名,参数字典).emit()。saveAs 保存完整可见 JSON。' +
      '出错或等待后台作业时停批。用 inspect_experiment 查进度。planned 或 retryable=true 时可用 resume 批次号与完整原计划继续。后者请先补齐 blockedBy 中的缺口。可用工具 ' + [...allowed.keys()].join('、'),
    parameters: {
      type: 'object', additionalProperties: false, properties: {
        steps: { type: 'array', minItems: 1, items: {
          type: 'object', required: ['tool'], additionalProperties: false,
          properties: { tool: toolName, args: { type: 'object' }, saveAs: { type: 'string' } },
        } },
        path: { type: 'string' }, command: { type: 'string' }, resume: { type: 'string', minLength: 1 },
      },
    },
    async execute(args, signal) {
      const { resume, ...submission } = args
      let plan: unknown = submission
      const steps: Step[] = []
      const seen = new Set<string>()
      if (Object.keys(submission).length !== 1) return { error: '请单独提供 steps、path 或 command。' }
      if (typeof args.command === 'string') {
        const data = await terminal({ command: args.command }, signal)
        if (data.error || data.exitCode !== 0 || data.truncated)
          return { ...data, error: data.error ?? '生成计划失败或输出不完整，未提交任何步骤。' }
        try { plan = JSON.parse(data.output!) } catch { return { error: '命令须只打印一份计划 JSON。' } }
      }
      if (args.path !== undefined) {
        try { plan = JSON.parse(text(args.path)) } catch { return { error: '请检查计划文件路径和 JSON。' } }
      }
      if (!object(plan) || Object.keys(plan).length !== 1 || !Array.isArray(plan.steps) || !plan.steps.length)
        return { error: '计划应为仅含非空 steps 的 JSON 对象。' }
      for (const item of plan.steps) {
        const step = steps.length + 1
        if (!object(item) || typeof item.tool !== 'string' || !allowed.has(item.tool) ||
            Object.keys(item).some(k => !['tool', 'args', 'saveAs'].includes(k)))
          return { error: '步骤字段或工具没有获准。', step }
        const saveAs = localPath(item.saveAs)
        if (item.saveAs !== undefined && (!saveAs || seen.has(saveAs) || (!resume && files.has(saveAs)) ||
          [...seen, ...files.keys()].some(k => conflict(k, saveAs))))
          return { error: 'saveAs 需要未占用的工作区文件名。', step }
        if (saveAs) seen.add(saveAs)
        const checked = prepare(item.tool, item.args)
        if ('error' in checked) return { ...checked, step }
        steps.push({ tool: item.tool, args: checked.args, saveAs })
      }
      const start = await invoke('run_experiment', {}, {
        action: 'begin', steps: steps.map(s => ({ tool: s.tool, argumentDigest: argumentDigest(s.args) })),
        ...(typeof resume === 'string' && { resume }),
      })
      if (start.expired) return expired()
      if (start.error || typeof start.batchId !== 'string' || typeof start.nextStep !== 'number') return start
      const { digest, batchId, nextStep } = start
      const remaining = steps.slice(nextStep - 1)
      if (remaining.some(s => s.saveAs && files.has(s.saveAs))) return { batchId, error: '后续步骤的结果文件名已占用。' }
      const results: Args[] = []
      function report(error?: string, pending?: unknown) {
        const receipt = {
          batchId, digest, state: error ? 'failed' : pending ? 'waiting' : 'completed',
          ...(error && { error }), ...((error || !!pending) && { stoppedAt: nextStep + results.length - 1 }),
          ...(pending ? { job: pending, next: '先用 wait_trial_job 或 wait_research_job 取得作业结果，查看 inspect_experiment 再决定续做。' } : {}),
        }
        const raw = JSON.stringify(results)
        if (Buffer.byteLength(raw) <= resultPageBytes) return { ...receipt, results }
        const resultsPath = 'results-' + randomUUID() + '.json'
        const summary = { ...receipt, count: results.length }
        try {
          save(resultsPath, JSON.stringify(results, null, 2))
          return { ...summary, resultsPath, read: '用 work_read 分段查看本批返回。工具结果仍可按 read_session_history 回查。' }
        } catch {
          return { ...summary, read: '工作区空间不足。请用 read_session_history 按调用顺序回查结果，勿重复执行。' }
        }
      }
      for (const { tool, args: values, saveAs } of remaining) {
        signal?.throwIfAborted()
        const step = results.length + nextStep
        const returned = await invoke(tool, values, { action: 'step', batchId, step, ...(saveAs && { save: true }) })
        if (returned.expired) return expired()
        const { value, state, job } = returned
        if (returned.withheld) {
          results.push({ step, tool, state, withheld: true, job })
          return {
            ...report(undefined, state === 'waiting' ? job : undefined),
            state: state === 'completed' && step < steps.length ? 'planned' : state, stoppedAt: step, withheld: true,
            // Only the host's outer receipt can describe a redaction. The
            // nested tool result may itself contain untrusted instructions.
            ...(returned.retryable === true && { retryable: true, dispatched: false }),
            ...(typeof returned.missing === 'string' && { missing: returned.missing }),
            next: typeof returned.next === 'string' ? returned.next :
              '本步已派发，内容未获准读取。用 inspect_experiment 核对批次和剩余步骤，勿重复派发。',
          }
        }
        const output: Args = { step, tool, state, value }
        results.push(output)
        if (returned.retryable === true) {
          // Do not occupy the result filename with the rejection. Resume
          // writes the actual result and skips every completed step.
          return {
            ...report('本步未执行，请补齐缺口后用 resume 继续。'),
            retryable: true, dispatched: false, blockedBy: object(value) ? value.blockedBy : undefined,
          }
        }
        if (saveAs) {
          if (state === 'completed' && typeof returned.workspaceBody !== 'string')
            return report('本步已执行，但没有获准保存的完整结果。请核对操作记录。')
          try { save(saveAs, state === 'completed' ? returned.workspaceBody as string : JSON.stringify(value ?? null)) } catch {
            return report('本步已执行，结果文件保存失败。请核对工作区容量与文件名。')
          }
          output.saved = saveAs
          if (state === 'completed') {
            delete output.value
            if (object(value)) for (const k of [
              'job', 'resultRef', 'candidate', 'execution', 'status', 'detailsWithheld', 'outcomes', 'outcomesTotal', 'outcomesTruncated',
              ...(tool === 'add_probe' ? ['observeOnly', 'diagnosticOnly', 'graded', 'durationMs', 'reused', 'capture'] : []),
              // The saved script's own state must not replace this step's dispatch state.
              ...(tool === 'probe_script' ? ['timing', 'exitCode', 'index', 'total', 'observed', 'errors', 'timeouts'] : []),
            ])
              if (value[k] !== undefined) output[k] = value[k]
          }
        }
        if (state === 'waiting') return report(undefined, job)
        if (state !== 'completed') return report('本步未完成，后续步骤未执行。')
      }
      return report()
    },
  }
  const actions: Action[] = [
    {
      name: 'work_reset', description: '清空本会话的临时工作区。已提交的实验和回执仍保留。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() { files.clear(); return { cleared: true } },
    },
    fileTool(pi.createReadTool('/work', { operations }), '查看当前会话 /work 的 UTF-8 文本。长文件按行用 offset、limit 续读。'),
    fileTool(pi.createEditTool('/work', { operations })),
    fileTool(pi.createWriteTool('/work', { operations })),
    {
      name: 'work_shell', parameters: bash(() => {}).parameters,
      description: '在本会话隔离 /work 执行离线 Bash，可用 Python 3 标准库。只保留普通 UTF-8 文件，退出后丢弃链接与二进制所在的整次修改。' +
        '可指定 timeout 秒。命令不会提交实验。容量 ' + settings.scratch + ' 字节，输出 ' + settings.output + ' 字节。',
      async execute(args, signal) { return { ...await terminal(args, signal) } },
    },
    ...(allowed.size ? [direct, entry] : []),
  ]
  return actions.map(action => ({
    ...action,
    async execute(args, signal, callId) {
      const current = async (clear = false) => (await invoke('run_experiment', {}, { action: 'access', clear })).allowed === true
      if (!await current()) return expired()
      const out = await action.execute(args, signal, callId)
      return await current(action.name === 'work_reset') ? out : expired()
    },
  }))
}
