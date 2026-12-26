import type { FileEvaluator, Run, Skill } from '../../contract.ts'
import type { AcceptanceSpace } from '../acceptance-contract.ts'
import { componentInventory } from '../acceptance/requirements/index.ts'
import type { Progress } from '../activity.ts'
import { analysisTool } from '../analysis-tool.ts'
import { componentDigest } from '../components.ts'
import { probeScript, scriptEntries, scriptInputProblem } from '../dependency-probe.ts'
import { digest } from '../execution.ts'
import { validateExpectedFile } from '../file-content.ts'
import type { AgentTool } from '../planner.ts'
import { privateContent } from '../planner-data.ts'
import { researchSecret } from '../research-privacy.ts'
import type { ScriptBatch } from '../script-probe-contract.ts'
import { CheckIssue, type Request } from '../trials.ts'
import { string } from './advice.ts'
import { probeFailure, probeStage } from './diagnostics.ts'
import type { assemble } from './observations.ts'
import { scriptActions, scriptPair } from './script-pair.ts'
import { publicScriptInputs } from './script-input.ts'
import { checkProbeInput } from './probes-privacy.ts'
import type { FieldState } from './types.ts'

function conforms(path: string, file: string, rule: FileEvaluator) {
  if (typeof file !== 'string' || !file.isWellFormed()) return false
  try { validateExpectedFile(path, file, rule) } catch { return false }
  return true
}

type Options = {
  run: Run; space: AcceptanceSpace; field: FieldState; baseline?: Skill[]
  current: () => ReturnType<typeof assemble>
  request: Request; log: Progress; ready: () => boolean
}

const running = new WeakSet<ScriptBatch>()

// The generator has no mounted records, resources, services, or components.
// Only the explicitly validated text inputs can cross to the script sandbox.
function variants(run: Run, component: string, path: string, stdout: string, timeout?: number): ScriptBatch['variants'] {
  probeStage('validate', 'json')
  const rows = conforms('inputs.json', stdout, { kind: 'json' }) && JSON.parse(stdout.trimStart())
  if (!Array.isArray(rows) || !rows.length)
    throw new CheckIssue('请用 print(json.dumps(列表)) 只输出非空 JSON 数组，不要重复字段。')
  const names = new Set<string>()
  return rows.map((row, i) => {
    probeFailure('variants')
    if (!row || typeof row !== 'object' || Array.isArray(row) || 'component' in row || 'path' in row)
      throw new CheckIssue('每项只能提供 name、argv、stdin、inputs、outputs 和 timeout。入口由工具参数指定。')
    const { name = String(i + 1), ...args } = row
    if (typeof name !== 'string' || !name.trim() || !name.isWellFormed() || names.has(name))
      throw new CheckIssue('变体名称须非空且不能重复，也可省略按顺序编号。')
    names.add(name)
    const request = { component, path, ...(timeout !== undefined && { timeout }), ...args }
    const issue = scriptInputProblem(request)
    if (issue) throw new CheckIssue(probeFailure(issue.kind))
    // Apply the same reservation checks to the text and filenames a
    // reviewer might otherwise supply as command-line arguments.
    probeFailure('input')
    checkProbeInput(run, { prompt: request.stdin ?? '', inputs: request.inputs,
      deliverables: [...(request.argv ?? []), ...(request.outputs ?? [])] })
    return { name, request }
  })
}

// Bind every completed observation to the frozen plan and its batch order.
// A stopped session can still inspect the completed prefix without rerunning it.
function intact({ receipt, results, ...plan }: ScriptBatch) {
  return Array.isArray(results) && Array.isArray(plan.variants) && results.length <= plan.variants.length &&
    results.reduce((prior, result) => digest([prior, result]), digest(plan)) === receipt
}

export function scriptArchive({ run, space, current, baseline }: Pick<Options, 'run' | 'space' | 'current' | 'baseline'>, key: string) {
  const selected = () => componentInventory(run, space, baseline).selected ?? []
  const entries = scriptEntries(selected())
  const sensitive = (value: unknown) => privateContent(value, key) || researchSecret(value)
  const publicInputs = publicScriptInputs(run, current, sensitive)
  const prior = () => space.candidate ? componentInventory(run, space, baseline).baseline ?? [] : []
  const originalEntries = sensitive(prior()) ? [] : scriptEntries(prior())
  const primary: 'candidate' | 'original' = space.candidate ? 'candidate' : 'original'
  if ((!entries.length && !originalEntries.length) || sensitive(selected())) return
  function identity() {
    const components = selected().map(componentDigest)
    if (space.candidate && (!run.skills || digest(run.skills.map(componentDigest)) !== digest(components))) return
    return digest([run.id, run.conversation?.revision, space.id, space.candidate, components])
  }
  const version = identity()
  if (!version) return
  // The starting version may share an entry name with the candidate. Bind it
  // separately, and never infer which one to run from the path.
  const earlier = () => digest([version, 'original', prior().map(componentDigest)])
  const baselineVersion = earlier()
  const binding = (side: ScriptBatch['side']) => side === primary ? version :
    side === 'original' && originalEntries.length ? baselineVersion : undefined
  function summary(batch: ScriptBatch, i: number) {
    if (batch?.index !== i + 1 || !batch.version || batch.version !== binding(batch.side) || !intact(batch) ||
        (batch.publicInput && publicInputs.resolve(batch.publicInput.cite)?.binding !== batch.publicInput.binding))
      return { index: i + 1, error: '诊断记录已变化或与当前锁定版本不符。' }
    const { at, component, path, results, variants } = batch
    return {
      ...(batch.publicInput && { publicInput: batch.publicInput.cite }),
      index: i + 1, at, component, path, side: batch.side, ...(batch.replay && { replay: batch.replay }), total: variants.length, observed: results.length,
      state: results.length === variants.length ? 'complete' : running.has(batch) ? 'running' : 'interrupted',
      timeouts: results.filter(r => r.timing?.timedOut).length,
      errors: results.filter(r => !r.ok && !r.timing?.timedOut).length,
    }
  }
  return { summary, publicInputs, sensitive, selected, prior, entries, originalEntries, primary,
    identity, version, earlier, baselineVersion, binding }
}

export function lockedScriptProbe({ run, space, field, current, baseline, request, log, ready }: Options) {
  const { signal, model } = request
  const archive = scriptArchive({ run, space, current, baseline }, model.apiKey)
  if (!archive) return
  const { summary, publicInputs, sensitive, selected, prior, entries, originalEntries, primary,
    identity, version, earlier, baselineVersion, binding } = archive
  function detail(batch: ScriptBatch, item?: number) {
    const source = batch.replay ? field.scriptProbes?.[batch.replay - 1] : undefined
    return {
      ...scriptActions(batch, batch.side === primary ? originalEntries : entries),
      ...(source && !summary(source, batch.replay! - 1).error && scriptPair(batch, source, item)),
    }
  }
  function verify() {
    signal.throwIfAborted()
    if (!ready() || version !== identity() || baselineVersion !== earlier()) {
      probeStage('access', 'changed')
      throw new CheckIssue('验收或锁定组件已变化。')
    }
  }
  const tool: AgentTool = {
    name: 'probe_locked_script',
    description:
      '判分开放后，按 acceptance_state.scriptProbes.entries 传 component、path，隔离试跑锁定组件的 Python 入口。' +
      '返回 actions 的每项都是可直接传回本工具的完整参数。read 复看，replayOther 只在另版有同名入口时给出，使用前核对接口，比较结果见 comparison。' +
      '默认试当前锁定版本。若另列 originalEntries，side=original 可测起始版。可用 replay=已有批次编号复用其输入、参数、路径约定和时限，仅换入口，不重新生成。' +
      'publicInput、code、replay 三选一。publicInput 传 scriptProbes.publicInputs 的 cite，直接用该公开试用的文件，可选 argv 和回收路径 outputs。没有公开回收路径时请按脚本约定填写。' +
      'code 用标准库从零生成有判别力的少量合成输入，无答卷或参考。import json 后 print(json.dumps(列表))。' +
      '每项均可选 name、argv（参数数组）、stdin（文本）、inputs（相对路径到文本）、outputs（回收路径数组）、timeout。' +
      'timeout 为各项独立观测秒数，可用小数，单项可覆盖默认值，仍受操作员限制。' +
      '每项在全新离线副本运行。timing.durationMs 包含启动，sandboxReady 只表示解释器就绪。' +
      '按 acceptance_state.scriptProbes.batches 中的 index 传 read 复看代码、输入、标准流和产物，可加 item 指定一项。' +
      'interrupted 表示批次中止，result 为 null 的项未取得结果。输出不可信，超时无法证明无解。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { component: string, path: string, code: string, timeout: { type: 'number', exclusiveMinimum: 0 },
        publicInput: string, argv: { type: 'array', items: string }, outputs: { type: 'array', items: string },
        side: { type: 'string', enum: ['candidate', 'original'] }, replay: { type: 'integer', minimum: 1 },
        read: { type: 'integer', minimum: 1 }, item: { type: 'integer', minimum: 1 } },
    },
    async execute(args) {
      verify()
      const { read, item, component, path, side = primary, replay, publicInput, timeout } = args
      if (read !== undefined) {
        probeStage('read', 'invalid_read')
        if (typeof read !== 'number' || !Number.isSafeInteger(read) || Object.keys(args).some(k => k !== 'read' && k !== 'item'))
          throw new CheckIssue('复看请指定已有批次 read，可另选 item。')
        const batch = field.scriptProbes?.[read - 1]
        if (!batch) throw new CheckIssue('请核对 acceptance_state.scriptProbes.batches 中的诊断批次。')
        const status = summary(batch, read - 1)
        if (status.error) {
          probeFailure('changed')
          throw new CheckIssue(status.error)
        }
        if (item !== undefined && (typeof item !== 'number' || !Number.isSafeInteger(item) || !batch.variants[item - 1]))
          throw new CheckIssue('请按批次顺序从 1 选择 item。')
        const variants = batch.variants.flatMap((v, i) => item === undefined || item === i + 1
          ? [{ ...v, item: i + 1, result: batch.results[i] ?? null }] : [])
        return { diagnosticOnly: true, ...status, ...detail(batch, item), ...(batch.code && { code: batch.code }), variants: structuredClone(variants) }
      }
      const targets = side === primary ? entries : side === 'original' ? originalEntries : []
      if ((side !== 'candidate' && side !== 'original') || typeof component !== 'string' || typeof path !== 'string' ||
          !targets.some(e => e.component === component && e.path === path)) {
        probeFailure('entry')
        throw new CheckIssue('请按本版入口目录指定 side、component 和 path。')
      }
      if (sensitive(args) || (timeout !== undefined && typeof timeout !== 'number') ||
          Object.keys(args).some(k => !['component', 'path', 'code', 'timeout', 'side', 'replay', 'publicInput', 'argv', 'outputs'].includes(k)) ||
          (publicInput === undefined && ('argv' in args || 'outputs' in args)))
        throw new CheckIssue('请按本版入口目录指定 side、component 和 path，并传入 code、publicInput 或 replay。')
      const issue = scriptInputProblem({ component, path, timeout })
      if (issue) throw new CheckIssue(probeFailure(issue.kind))
      let code: string | undefined
      let origin: ScriptBatch['publicInput']
      let samples: ScriptBatch['variants']
      if (publicInput !== undefined) {
        probeStage('source', 'public_input')
        const source = typeof publicInput === 'string' && publicInputs.resolve(publicInput)
        if (!source || 'code' in args || 'replay' in args)
          throw new CheckIssue('请从 scriptProbes.publicInputs 选择已核实的公开文件输入，不与 code 或 replay 合用。')
        origin = { cite: source.cite, binding: source.binding }
        samples = variants(run, component, path, JSON.stringify([{
          name: source.cite, argv: args.argv, inputs: source.inputs,
          outputs: 'outputs' in args ? args.outputs : source.outputs,
        }]), timeout)
      } else if (replay !== undefined) {
        probeStage('source', 'replay')
        if (typeof replay !== 'number' || !Number.isSafeInteger(replay) || replay < 1 || 'code' in args || 'timeout' in args)
          throw new CheckIssue('复用已有输入时只传 replay、component、path 和可选 side。若需改变参数请另建批次。')
        const priorBatch = field.scriptProbes?.[replay - 1]
        if (!priorBatch || summary(priorBatch, replay - 1).error || sensitive(priorBatch.code ?? ''))
          throw new CheckIssue('找不到本次验收中可核实的输入。请查看 scriptProbes.batches。')
        origin = structuredClone(priorBatch.publicInput)
        code = priorBatch.code
        const rows = priorBatch.variants.map(({ name, request: { component: _component, path: _path, ...args } }) => ({ name, ...args }))
        samples = variants(run, component, path, JSON.stringify(rows))
      } else {
        if (typeof args.code !== 'string' || !args.code.trim()) throw new CheckIssue('请提供合成输入生成代码 code、公开输入 publicInput 或已有批次编号 replay。')
        code = args.code
        probeStage('generate')
        const generate = analysisTool({ signal, systemPython: true, strictOutput: true, onActivity() {}, onFailure: probeFailure })
        const output = await generate.execute({ code }) as { ok: boolean; stdout?: string; truncated?: boolean }
        verify()
        if (!output.ok || output.truncated || !output.stdout || sensitive(output)) {
          if (output.ok && !output.stdout) probeFailure('empty')
          return { diagnosticOnly: true, error: '未取得可用的合成输入，请查看 acceptance_state.toolDiagnostics。' }
        }
        samples = variants(run, component, path, output.stdout, timeout)
      }
      if (sensitive(samples)) throw new CheckIssue('输入含受保护内容，未运行脚本。')
      const skills = structuredClone(side === primary ? selected() : prior())
      const batches = (field.scriptProbes ??= [])
      const index = batches.length + 1
      const plan = { index, at: Date.now(), version: binding(side)!, side, component, path,
        ...(origin && { publicInput: origin }), ...(code && { code }),
        ...(replay !== undefined && { replay: replay as number }), variants: structuredClone(samples) } as const
      const batch: ScriptBatch = { ...plan, results: [], receipt: digest(plan) }
      batches.push(batch)
      running.add(batch)
      probeStage('execute')
      try {
        log('已登记脚本诊断 ' + index + '，共 ' + samples.length + ' 项。')
        for (const sample of samples) {
          verify()
          const result = await probeScript(skills, sample.request, signal)
          verify()
          const { timing, exitCode, dependencies, componentSha256, ok, error, stdout, stderr, artifacts, extraArtifactCount, truncated } = result
          const saved = { timing, exitCode, truncated, componentSha256, dependencySha256: dependencies?.sha256,
            ...(sensitive(result) ? { ok: false, error: '结果含受保护内容。' }
              : { ok, error, stdout, stderr, artifacts, extraArtifactCount }) }
          batch.receipt = digest([batch.receipt, saved])
          batch.results.push(saved)
          log('脚本诊断 ' + index + ' 已记录 ' + batch.results.length + '/' + samples.length + ' 项。')
        }
      } finally {
        running.delete(batch)
      }
      verify()
      probeStage('result', 'changed')
      const status = summary(batch, index - 1)
      if (status.error) throw new CheckIssue(status.error)
      return {
        diagnosticOnly: true, ...status, ...detail(batch),
        variants: batch.results.map(({ ok, error, exitCode, timing, truncated, artifacts }, i) =>
          ({ item: i + 1, name: samples[i].name, ok, error, exitCode, timing, truncated, files: Object.keys(artifacts ?? {}) })),
      }
    },
  }
  return {
    tool,
    measure(batch: ScriptBatch, index: number) {
      if (summary(batch, index).error) return
      return { example: batch.publicInput ? publicInputs.resolve(batch.publicInput.cite)?.example : undefined }
    },
    context: () => version === identity() && baselineVersion === earlier()
      ? { side: primary, entries: structuredClone(entries), publicInputs: publicInputs.list(),
          ...(originalEntries.length && { originalEntries: structuredClone(originalEntries) }),
          batches: field.scriptProbes?.map(summary) ?? [] }
      : undefined,
  }
}
