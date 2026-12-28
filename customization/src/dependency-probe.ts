import { componentLicenseIssue, type DiscoveryScope, type LicenseReader } from './component-license.ts'
import { confirmed, outcome, refused } from './tool-operations.ts'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Skill, Comparison } from '../contract.ts'
import { modelJSON } from './planner-data.ts'
import { digest } from './execution.ts'
import { analyzeScript } from './analysis-tool.ts'
import type { ScriptObservation, ScriptRequest } from './script-probe-contract.ts'
import { isPythonHelper, pythonScriptMain, validText } from './bundle-files.ts'
import { componentDigest, validateComponent, validateStoredComponents } from './components.ts'
import { probeDependencies } from './dependency-runtime.ts'
import { artifactReport, publicFiles, stageInputFiles, validateFileTask, type ActorFiles } from './file-task.ts'
import { exampleIndex } from './public-cases.ts'
import { researchSecret } from './research-privacy.ts'
import type { AgentTool } from './session-tools.ts'

export function scriptInputDigest(request: Partial<ScriptRequest>, encodings?: ActorFiles['encodings']) {
  return digest({
    argv: request.argv ?? [], stdin: request.stdin ?? '', inputs: request.inputs ?? {},
    outputs: request.outputs ?? [], encodings: encodings ?? {},
  })
}

const runner = `
import json, os, sys, tempfile
job = json.loads(reference)
entry = job["entry"]
if os.path.isdir("/opt/skill-packages"):
    sys.path.append("/opt/skill-packages")
sys.argv = [entry, *job["argv"]]
with tempfile.TemporaryFile(dir="/tmp") as stream:
    stream.write(job["stdin"].encode("utf-8"))
    stream.seek(0)
    os.dup2(stream.fileno(), 0)
    sys.stdin = sys.__stdin__ = open(0, encoding="utf-8", closefd=False)
${pythonScriptMain}
`

// Minimal component probe. Stage only the selected component and its explicit
// references, plus the selected component's own Python packages. Preserve the
// /work layout without exposing a model, model socket or host workspace.
async function stage(root: string, skills: Skill[], selected: Skill) {
  const installed = new Map(skills.map((s) => [s.name, s]))
  const needed = new Set([selected.name])
  const directory = join(root, 'agents')
  const staged: Skill[] = []
  for (const name of needed) {
    const skill = installed.get(name)
    if (!skill) continue
    staged.push(skill)
    for (const dependency of skill.requires ?? []) needed.add(dependency.name)
    for (const [path, body] of Object.entries({ 'SKILL.md': skill.markdown, ...skill.files })) {
      const target = join(directory, 'skills', name, path)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, body, { flag: 'wx', mode: 0o400 })
    }
  }
  return { mounts: ['--ro-bind', directory, '/work/.agents'], skills: staged }
}

type Invocation = Pick<ScriptRequest, 'component' | 'path'> & {
  example?: number
  candidate: number
  dependencySha256: string
  inputDigest: string
}

type ProbeResult = ScriptObservation & {
  invocation?: Invocation
  reason?: string
  availableEntries?: { component: string; path: string }[]
  binaryArtifacts?: Record<string, { bytes: number; sha256: string }>
  dependencies?: ReturnType<typeof probeDependencies>['lock']
}

export function scriptEntries(skills: Skill[]) {
  return skills.flatMap((entry) =>
    ['tool', 'skill'].includes(entry.kind ?? 'skill')
      ? Object.keys(entry.files ?? {}).filter((file) => isPythonHelper(file) &&
          (entry.kind !== 'tool' || entry.entry === file) && !researchSecret([entry.name, file]))
        .map((path) => ({ component: entry.name, path }))
      : [],
  )
}

// Validate a generated batch before starting any of its entries. Private
// diagnostic records use only the kind, never a validator's message.
export function scriptInputProblem(request: ScriptRequest, encodings?: ActorFiles['encodings']) {
  const { argv = [], stdin = '', inputs = {}, outputs = [], timeout } = request
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2 ** 31 - 1))
    return { kind: 'invalid_timeout', message: 'timeout 请指定 Node 定时器可用的正秒数。' } as const
  if (!Array.isArray(argv) || !argv.every(validText) ||
      !validText(stdin) || !inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
      !Array.isArray(outputs) || researchSecret(request) ||
      Object.keys(request).some((k) => !['component', 'path', 'argv', 'stdin', 'inputs', 'outputs', 'timeout'].includes(k)))
    return { kind: 'invalid_arguments', message: '请指定已有 skill 的 Python 脚本或 tool 入口及公开文本参数。' } as const
  try {
    if (outputs.length || Object.keys(inputs).length) validateFileTask({ inputs, deliverables: outputs, encodings, outputs: {} })
    for (const name of Object.keys(encodings ?? {})) {
      if (Object.hasOwn(inputs, name) && researchSecret(Buffer.from(inputs[name], 'base64').toString('utf8').replaceAll('\0', '')))
        return { kind: 'input', message: '输入文件含受保护内容，未运行脚本。' } as const
    }
  } catch (error) {
    return { kind: 'invalid_files', message: error instanceof Error ? error.message : '请核对输入及交付路径。' } as const
  }
}

export function scriptInputIssue(request: ScriptRequest, encodings?: ActorFiles['encodings']) {
  return scriptInputProblem(request, encodings)?.message
}

export async function probeScript(
  skills: Skill[], request: ScriptRequest, signal: AbortSignal, encodings?: ActorFiles['encodings'], records?: LicenseReader,
  run?: DiscoveryScope,
): Promise<ProbeResult> {
  signal.throwIfAborted()
  const { component, path, argv = [], stdin = '', inputs = {}, outputs = [], timeout } = request
  const skill = skills.find((item) => item.name === component)
  const availableEntries = scriptEntries(skills)
  if (!skill || !availableEntries.some((entry) => entry.component === component && entry.path === path))
    return refused({
      ok: false, reason: 'entry', availableEntries,
      error: availableEntries.length ? '请从 availableEntries 中选择公开的脚本入口。' : '此候选没有可独立试跑的 Python 入口。',
    }, 'script', ['entry'])
  const issue = scriptInputIssue(request, encodings)
  if (issue) return refused({ ok: false, error: issue }, 'script', ['input'])
  // A script probe returns requested contents directly to the caller.
  // Unlisted working files are never part of that diagnostic response.
  const files: ActorFiles | undefined = outputs.length || Object.keys(inputs).length
    ? { inputs, outputs, encodings, outputMode: 'fixed' } : undefined
  try {
    validateStoredComponents(skills)
    validateComponent(skill)
  } catch (error) {
    return refused({ ok: false, error: error instanceof Error ? error.message : '请核对组件依赖、输入及交付路径。' }, 'script', ['dependencies'])
  }

  const root = await mkdtemp(join(tmpdir(), 'hg-probe-'))
  // Keep only trusted metadata if decoding or checking an artifact fails.
  let receipt: Pick<ProbeResult, 'componentSha256' | 'dependencies' | 'timing'> = {}
  try {
    const { lock, mounts } = probeDependencies(root, skill)
    const componentSha256 = componentDigest(skill)
    const entry = '.agents/skills/' + component + '/' + path
    const staged = await stage(root, skills, skill)
    mounts.push(...staged.mounts, ...await stageInputFiles(root, files))
    const restriction = componentLicenseIssue(staged.skills, records, 'trial', run)
    if (restriction) return refused({ ok: false, error: restriction }, 'script', ['license'])
    const result: ProbeResult = await analyzeScript(
      { mounts, files, timeoutMs: timeout === undefined ? undefined : Math.ceil(timeout * 1000) },
      runner, JSON.stringify({ entry, argv, stdin }), signal,
    )
    receipt = { componentSha256, dependencies: lock, ...(result.timing && { timing: result.timing }) }
    if (result.timing?.timedOut)
      return { ...receipt, ok: false, error: '本次隔离试跑超时，未取得完整结果。请查看 timing，核对耗时与输入规模。' }
    if (result.truncated && encodings)
      return { ...receipt, ...result, stdout: undefined }
    if (!files || result.truncated || typeof result.stdout !== 'string')
      return { ...receipt, ...result }
    // The trusted file runner appends the last line after child termination.
    // A JSON line printed by the component itself cannot substitute for it.
    const start = result.stdout.lastIndexOf('\n{')
    const event = start >= 0 && JSON.parse(result.stdout.slice(start))
    const report = event?.type === 'file.artifacts' && artifactReport(files, event)
    if (!report) return { ...receipt, ok: false, error: '未收到安全、完整的文件记录。' }
    if (researchSecret(report)) return { ...receipt, ok: false, detailsWithheld: true, error: '文件内容不适合展示。' }
    const stdout = result.stdout.slice(0, start)
    const missing = outputs.filter((name) => !Object.hasOwn(report.artifacts, name))
    // Binary results are diagnostic fingerprints, never model text or inputs
    // to a subsequent trial. The host alone reads the encoded artifact frame.
    const binaryArtifacts: NonNullable<ProbeResult['binaryArtifacts']> = Object.create(null)
    for (const name of Object.keys(report.artifactEncodings ?? {})) {
      const bytes = Buffer.from(report.artifacts[name], 'base64')
      if (researchSecret(bytes.toString('utf8').replaceAll('\0', '')))
        return { ...receipt, ok: false, detailsWithheld: true, error: '文件内容不适合展示。' }
      binaryArtifacts[name] = { bytes: bytes.length, sha256: hash('sha256', bytes) }
      delete report.artifacts[name]
    }
    return {
      ...receipt, ...result, stdout, artifacts: report.artifacts,
      ...(report.extraArtifactCount && { extraArtifactCount: report.extraArtifactCount }),
      ...(report.artifactEncodings && { binaryArtifacts }),
      ...(missing.length && result.ok ? { ok: false, error: '未生成文件 ' + missing.join('、') + '。' } : {}),
    }
  } catch {
    signal.throwIfAborted()
    return { ...receipt, ok: false, error: '未能核对包文件或完成隔离执行，请检查已声明的依赖、脚本入口和运行环境。' }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// The coordinator adds presentation fields with an object spread. A private
// symbol survives that spread but cannot be supplied by JSON, a script, or Pi.
// Bind the attestation to the bytes collected by the sandbox before handoff.
const source = Symbol('isolated public script')
type Collected = { [source]?: Invocation & { origin: string; digest: string; probeRef: string; files: string } }

export function collectedProbe(result: unknown) {
  if (!result || typeof result !== 'object') return
  const receipt = (result as Collected)[source]
  if (!receipt) return
  const { remainingSeconds: _, ...observation } = result as {remainingSeconds?: number}
  if (receipt.digest === hash('sha256', JSON.stringify(observation))) return receipt
}

export function probeExample(row: Comparison, example: number) {
  return digest([row.publicCase, example, row.source, row.check, row.grading?.version])
}

type Workspace = {
  run?: DiscoveryScope
  records?: LicenseReader
  signal: AbortSignal
}

type Development = {
  skills: (candidate: number) => Skill[] | undefined
  publicCases?: readonly Comparison[]
  onActivity?: (text: string) => void
}

// The host chooses the target and how observations may be stored. Neither a
// tool argument nor a generated fixture can expand the session's scope.
type ScriptTrial = {
  skills: Skill[]
  requests: ScriptRequest[]
  encodings?: ActorFiles['encodings']
  verify?: () => void
  record: (result: ProbeResult) => void
  finish: () => unknown
  close?: () => void
}
type Prepared = ScriptTrial | { response: unknown }
type Args = Record<string, unknown>
export type ReviewScripts = {
  prepare: (args: Args) => Promise<Prepared>
}

function developmentTrial(options: Development, { candidate, example, ...args }: Args): Prepared {
  if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0)
    return { response: refused({ ok: false, error: '请指定已保存的候选号。' }, 'script', ['candidate']) }
  const skills = options.skills(candidate)
  if (!skills) return { response: refused({ ok: false, error: '未找到该候选。请先保存版本。' }, 'script', ['candidate']) }
  const request = args as ScriptRequest
  let encodings: ActorFiles['encodings']
  let origin = 'explicit'
  if (example !== undefined) {
    if ('inputs' in request || 'outputs' in request)
      return { response: refused({ ok: false, error: '使用 example 时无需重传 inputs 或 outputs。' }, 'script', ['example']) }
    const row = typeof example === 'number' && Number.isSafeInteger(example) && example > 0
      ? options.publicCases?.[exampleIndex(options.publicCases, example)] : undefined
    const files = row?.kind === 'development' && publicFiles(row.check)
    if (!files || (!Object.keys(files.inputs).length && !files.outputs.length))
      return { response: refused({ ok: false, error: '请选择含公开文件的试用案例，或直接提供公开文本输入。' }, 'script', ['public files']) }
    origin = probeExample(row, example as number)
    encodings = files.encodings
    request.inputs = files.inputs
    request.outputs = files.outputs
  }
  options.onActivity?.('正在隔离副本核对候选脚本及其依赖。')
  let observation: ProbeResult
  return {
    skills, requests: [request], encodings,
    record(result) {
      options.onActivity?.(result.ok ? '脚本探针已运行，请核对产物。' : '脚本探针未通过，请检查运行记录。')
      observation = result
      if (!result.timing || !result.dependencies) return
      const { component, path } = request
      result.invocation = {
        candidate, ...(typeof example === 'number' && { example }), component, path, dependencySha256: result.dependencies.sha256,
        inputDigest: scriptInputDigest(request, encodings),
      }
      const collected: Collected & ProbeResult = result
      collected[source] = {
        ...result.invocation,
        origin, digest: hash('sha256', JSON.stringify(result)),
        probeRef: randomUUID(),
        // Share only staged public files. Never archive stdin, argv,
        // process output or environment variables as input material.
        files: modelJSON({ inputs: request.inputs ?? {}, outputs: request.outputs ?? [], encodings }),
      }
    },
    finish: () => outcome(observation) ? observation : confirmed(observation),
  }
}

export function probeScriptTool(options: Workspace & (Development | ReviewScripts)): AgentTool {
  const text = { type: 'string' }
  const index = { type: 'integer', minimum: 1 }
  const review = 'prepare' in options
  return {
    name: 'probe_script',
    ...(review ? {} : { operationKey: (args: Args) => args, retrySafe: () => true }),
    description:
      '在全新离线副本中用系统 Python 和组件声明的依赖试跑脚本。传 component、path 和可选的 argv、stdin、inputs、outputs、timeout。' +
      '不要传入凭据或参考答案。timing.durationMs 包含启动，sandboxReady 仅表示解释器就绪。试跑不产生判分，不能证明底座实际调用。' +
      (review
        ? '按 acceptance_state.scriptProbes.entries 选择锁定版入口。若列有 originalEntries，可用 side=original 试起始版。' +
          '也可选 publicInput、code 或 replay。用 actions.read 回查私有记录，actions.replayOther 在另一版同名入口重放，先核对接口。' +
          '各项独立计时，超时只说明本次未完成。interrupted 批次中 result 为 null 的项未取得结果。'
        : '按 candidate 选择已保存版本。可用 example 引用公开试用文件。二进制产物只返回大小和摘要。'),
    parameters: {
      type: 'object', additionalProperties: false,
      required: review ? [] : ['candidate', 'component', 'path'],
      properties: {
        component: { ...text, description: '组件名。' },
        path: { ...text, description: '相对于该组件的 Python 脚本路径。tool 须用声明的 entry。' },
        argv: { type: 'array', items: text, description: '脚本参数，不含 python3 和脚本路径。' },
        stdin: text,
        timeout: { type: 'number', exclusiveMinimum: 0, maximum: (2 ** 31 - 1) / 1000,
          description: '单次试跑时限（秒，可为小数），与操作员上限取较短者。' },
        inputs: { type: 'object', additionalProperties: text, description: '相对 /work 的只读文件名到公开文本的映射。' },
        outputs: { type: 'array', items: text, description: '要回收的 UTF-8 文件名。' },
        ...(review ? {
          side: { type: 'string', enum: ['candidate', 'original'] },
          publicInput: { ...text, description: '按 scriptProbes.publicInputs 的 cite 引用公开文件，可选 argv 和 outputs。' },
          code: { ...text, description: '用 Python 标准库生成合成输入，无答卷或参考。用 print(json.dumps(列表)) 输出字典数组，每项可含 name、argv、stdin、inputs、outputs、timeout。' },
          replay: { ...index, description: '按 batches 编号原样复用同批输入、参数、交付路径和时限，仅更换入口。' },
          read: { ...index, description: '仅传 read 批次编号复看输入、代码、标准流和产物，可加 item 选项号。' },
          item: index,
        } : {
          candidate: { type: 'integer', minimum: 0, description: '已保存的候选编号。0 为起始版本。' },
          example: { ...index, description: '复用公开试用的文本或二进制文件及交付路径。与 inputs、outputs 互斥。' },
        }),
      },
    },
    async execute(args) {
      options.signal.throwIfAborted()
      const trial = review ? await options.prepare(args) : developmentTrial(options, args)
      if ('response' in trial) return trial.response
      try {
        for (const request of trial.requests) {
          trial.verify?.()
          const result = await probeScript(trial.skills, request, options.signal, trial.encodings, options.records, options.run)
          trial.verify?.()
          trial.record(result)
        }
        return trial.finish()
      } finally {
        trial.close?.()
      }
    },
  }
}
