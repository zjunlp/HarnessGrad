import type { LicenseReader } from '../component-license.ts'
import type { FileEvaluator, Run, Skill } from '../../contract.ts'
import type { AcceptanceSpace } from '../acceptance-contract.ts'
import { componentInventory } from '../acceptance/requirements/index.ts'
import type { Progress } from '../activity.ts'
import { analysisTool } from '../analysis-tool.ts'
import { deployedComponentDigest } from '../components.ts'
import { probeScriptTool, scriptEntries, scriptInputProblem, type ReviewScripts } from '../dependency-probe.ts'
import { digest } from '../execution.ts'
import { validateExpectedFile } from '../file-content.ts'
import { privateContent } from '../planner-data.ts'
import { researchSecret } from '../research-privacy.ts'
import type { ScriptBatch } from '../script-probe-contract.ts'
import { CheckIssue, type Request } from '../trials.ts'
import { startEffect } from '../tool-operations.ts'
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
  records?: LicenseReader
  run: Run; space: AcceptanceSpace; field: FieldState; baseline?: Skill[]
  current: () => ReturnType<typeof assemble>
  request: Request; log: Progress; ready: () => boolean
}

const running = new WeakSet<ScriptBatch>()

// The generator has no mounted records, resources, services, or components.
// Only the explicitly validated text inputs can cross to the script sandbox.
function variants(component: string, path: string, rows: unknown, timeout?: number): ScriptBatch['variants'] {
  probeStage('validate', 'json')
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
    // Screen generated arguments and filenames for secrets too.
    probeFailure('input')
    checkProbeInput({ prompt: request.stdin ?? '', inputs: request.inputs,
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

export function reviewScripts({ run, records, space, field, current, baseline, request, log, ready }: Options) {
  const { signal, model } = request
  const selected = () => componentInventory(run, space, baseline).selected ?? []
  const entries = scriptEntries(selected())
  const sensitive = (value: unknown) => privateContent(value, model.apiKey) || researchSecret(value)
  const publicInputs = publicScriptInputs(run, current, sensitive)
  const prior = () => space.candidate ? componentInventory(run, space, baseline).baseline ?? [] : []
  const originalEntries = sensitive(prior()) ? [] : scriptEntries(prior())
  const primary: 'candidate' | 'original' = space.candidate ? 'candidate' : 'original'
  if ((!entries.length && !originalEntries.length) || sensitive(selected())) return
  function identity() {
    const components = selected().map(deployedComponentDigest)
    if (space.candidate && (!run.skills || digest(run.skills.map(deployedComponentDigest)) !== digest(components))) return
    return digest([run.id, run.conversation?.revision, space.id, space.candidate, components])
  }
  const version = identity()
  if (!version) return
  // The starting version may share an entry name with the candidate. Bind it
  // separately, and never infer which one to run from the path.
  const earlier = () => digest([version, 'original', prior().map(deployedComponentDigest)])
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
  const review: ReviewScripts = {
    async prepare(args) {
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
        return { response: {
          diagnosticOnly: true, ...status, ...detail(batch, item),
          ...(batch.code && { code: batch.code }), variants: structuredClone(variants),
        } }
      }
      const targets = side === primary ? entries : side === 'original' ? originalEntries : []
      if ((side !== 'candidate' && side !== 'original') || typeof component !== 'string' || typeof path !== 'string' ||
          !targets.some(e => e.component === component && e.path === path)) {
        probeFailure('entry')
        throw new CheckIssue('请按本版入口目录指定 side、component 和 path。')
      }
      const direct = ['argv', 'outputs', 'stdin', 'inputs']
      const fields = ['component', 'path', 'code', 'timeout', 'side', 'replay', 'publicInput', ...direct]
      if (sensitive(args) || (timeout !== undefined && typeof timeout !== 'number') || Object.keys(args).some(k => !fields.includes(k)))
        throw new CheckIssue('请按本版入口目录指定 side、component 和 path，直接输入或选择 code、publicInput、replay 之一。')
      const issue = scriptInputProblem({ component, path, timeout })
      if (issue) throw new CheckIssue(probeFailure(issue.kind))
      let code: string | undefined
      let origin: ScriptBatch['publicInput']
      let samples: ScriptBatch['variants']
      if (publicInput !== undefined) {
        if ('stdin' in args || 'inputs' in args) throw new CheckIssue('使用 publicInput 时请勿另传 inputs 或 stdin。')
        probeStage('source', 'public_input')
        const source = typeof publicInput === 'string' && publicInputs.resolve(publicInput)
        if (!source || 'code' in args || 'replay' in args)
          throw new CheckIssue('请从 scriptProbes.publicInputs 选择已核实的公开文件输入，另可指定 argv、outputs 和 timeout。')
        origin = { cite: source.cite, binding: source.binding }
        samples = variants(component, path, [{
          name: source.cite, argv: args.argv, inputs: source.inputs,
          outputs: 'outputs' in args ? args.outputs : source.outputs,
        }], timeout)
      } else if (replay !== undefined) {
        probeStage('source', 'replay')
        if (typeof replay !== 'number' || !Number.isSafeInteger(replay) || replay < 1 ||
            'code' in args || 'timeout' in args || direct.some(k => k in args))
          throw new CheckIssue('复用已有输入时只传 replay、component、path 和可选 side。若需改变参数请另建批次。')
        const priorBatch = field.scriptProbes?.[replay - 1]
        if (!priorBatch || summary(priorBatch, replay - 1).error || sensitive(priorBatch.code ?? ''))
          throw new CheckIssue('找不到本次验收中可核实的输入。请查看 scriptProbes.batches。')
        origin = structuredClone(priorBatch.publicInput)
        code = priorBatch.code
        const rows = priorBatch.variants.map(({ name, request: { component: _component, path: _path, ...args } }) => ({ name, ...args }))
        samples = variants(component, path, structuredClone(rows))
      } else if ('code' in args) {
        if (direct.some(k => k in args)) throw new CheckIssue('请在生成的批次中提供各项脚本输入。')
        if (typeof args.code !== 'string' || !args.code.trim()) throw new CheckIssue('请提供非空的合成输入生成代码。')
        code = args.code
        probeStage('generate')
        const generate = analysisTool({ signal, systemPython: true, strictOutput: true, onActivity() {}, onFailure: probeFailure })
        startEffect()
        const output = await generate.execute({ code }) as { ok: boolean; stdout?: string; truncated?: boolean }
        verify()
        if (!output.ok || output.truncated || !output.stdout || sensitive(output)) {
          if (output.ok && !output.stdout) probeFailure('empty')
          return { response: { diagnosticOnly: true, error: '未取得可用的合成输入，请查看 acceptance_state.toolDiagnostics。' } }
        }
        const rows = conforms('inputs.json', output.stdout, { kind: 'json' }) && JSON.parse(output.stdout.trimStart())
        samples = variants(component, path, rows, timeout)
      } else {
        const { argv, stdin, inputs, outputs } = args
        samples = variants(component, path, [structuredClone({ argv, stdin, inputs, outputs })], timeout)
      }
      if (sensitive(samples)) throw new CheckIssue('输入含受保护内容，未运行脚本。')
      const skills = structuredClone(side === primary ? selected() : prior())
      startEffect()
      const batches = (field.scriptProbes ??= [])
      const index = batches.length + 1
      const plan = { index, at: Date.now(), version: binding(side)!, side, component, path,
        ...(origin && { publicInput: origin }), ...(code && { code }),
        ...(replay !== undefined && { replay: replay as number }), variants: structuredClone(samples) } as const
      const batch: ScriptBatch = { ...plan, results: [], receipt: digest(plan) }
      batches.push(batch)
      log('已登记脚本诊断 ' + index + '，共 ' + samples.length + ' 项。')
      running.add(batch)
      probeStage('execute')
      return {
        skills, requests: samples.map(s => s.request),
        verify() {
          verify()
          if (origin && publicInputs.resolve(origin.cite)?.binding !== origin.binding) {
            probeStage('source', 'changed')
            throw new CheckIssue('公开试用输入已变化，请重新核对。')
          }
        },
        record(result) {
          const { timing, exitCode, launcherExitCode, signal, dependencies, componentSha256, ok, error, stdout, stderr, artifacts,
            extraArtifactCount, truncated, command, detailsWithheld, unavailable } = result
          const saved = { timing, exitCode, launcherExitCode, signal, truncated, componentSha256, dependencySha256: dependencies?.sha256,
            ...(sensitive(result) ? { ok: false, error: '结果含受保护内容。' }
              : { ok, command, error, stdout, stderr, artifacts, extraArtifactCount, detailsWithheld, unavailable }) }
          batch.receipt = digest([batch.receipt, saved])
          batch.results.push(saved)
          log('脚本诊断 ' + index + ' 已记录 ' + batch.results.length + '/' + samples.length + ' 项。')
        },
        close: () => running.delete(batch),
        finish() {
          verify()
          probeStage('result', 'changed')
          const status = summary(batch, index - 1)
          if (status.error) throw new CheckIssue(status.error)
          return {
            diagnosticOnly: true, ...status, ...detail(batch),
            variants: batch.results.map(({ ok, error, exitCode, signal, timing, truncated, artifacts }, i) =>
              ({ item: i + 1, name: samples[i].name, ok, error, exitCode, signal, timing, truncated, files: Object.keys(artifacts ?? {}) })),
          }
        },
      }
    },
  }
  return {
    tool: probeScriptTool({ run, records, signal, prepare: review.prepare }),
    context: () => version === identity() && baselineVersion === earlier()
      ? { side: primary, entries: structuredClone(entries), publicInputs: publicInputs.list(),
          ...(originalEntries.length && { originalEntries: structuredClone(originalEntries) }),
          batches: field.scriptProbes?.map(summary) ?? [] }
      : undefined,
  }
}
