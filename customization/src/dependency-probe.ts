import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Skill, Comparison } from '../contract.ts'
import { modelJSON } from './planner-data.ts'
import { digest } from './execution.ts'
import { analyzeScript } from './analysis-tool.ts'
import type { ScriptObservation, ScriptRequest } from './script-probe-contract.ts'
import { isPythonHelper, validText } from './bundle-files.ts'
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
import json, os, runpy, sys, tempfile
job = json.loads(reference)
entry = job["entry"]
if os.path.isdir("/opt/skill-packages"):
    sys.path.append("/opt/skill-packages")
sys.path.insert(0, os.path.dirname(os.path.abspath(entry)))
sys.argv = [entry, *job["argv"]]
with tempfile.TemporaryFile(dir="/tmp") as stream:
    stream.write(job["stdin"].encode("utf-8"))
    stream.seek(0)
    os.dup2(stream.fileno(), 0)
    sys.stdin = sys.__stdin__ = open(0, encoding="utf-8", closefd=False)
    runpy.run_path(entry, run_name="__main__")
`

// Minimal component probe. Stage only the selected component and its explicit
// references, plus the selected component's own Python packages. Preserve the
// /work layout without exposing a model, model socket or host workspace.
async function stage(root: string, skills: Skill[], selected: Skill) {
  const installed = new Map(skills.map((s) => [s.name, s]))
  const needed = new Set([selected.name])
  const directory = join(root, 'agents')
  for (const name of needed) {
    const skill = installed.get(name)
    if (!skill) continue
    for (const dependency of skill.requires ?? []) needed.add(dependency.name)
    for (const [path, body] of Object.entries({ 'SKILL.md': skill.markdown, ...skill.files })) {
      const target = join(directory, 'skills', name, path)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, body, { flag: 'wx', mode: 0o400 })
    }
  }
  return ['--ro-bind', directory, '/work/.agents']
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
  skills: Skill[], request: ScriptRequest, signal: AbortSignal, encodings?: ActorFiles['encodings'],
): Promise<ProbeResult> {
  signal.throwIfAborted()
  const { component, path, argv = [], stdin = '', inputs = {}, outputs = [], timeout } = request
  const skill = skills.find((item) => item.name === component)
  const availableEntries = scriptEntries(skills)
  if (!skill || !availableEntries.some((entry) => entry.component === component && entry.path === path))
    return {
      ok: false, reason: 'entry', availableEntries,
      error: availableEntries.length ? '请从 availableEntries 中选择公开的脚本入口。' : '此候选没有可独立试跑的 Python 入口。',
    }
  const issue = scriptInputIssue(request, encodings)
  if (issue) return { ok: false, error: issue }
  const files = outputs.length || Object.keys(inputs).length ? { inputs, outputs, encodings } : undefined
  try {
    validateStoredComponents(skills)
    validateComponent(skill)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '请核对组件依赖、输入及交付路径。' }
  }

  const root = await mkdtemp(join(tmpdir(), 'hg-probe-'))
  // Keep only trusted metadata if decoding or checking an artifact fails.
  let receipt: Pick<ProbeResult, 'componentSha256' | 'dependencies' | 'timing'> = {}
  try {
    const { lock, mounts } = probeDependencies(root, skill)
    const componentSha256 = componentDigest(skill)
    const entry = '.agents/skills/' + component + '/' + path
    mounts.push(...await stage(root, skills, skill), ...await stageInputFiles(root, files))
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
    if (!report || researchSecret(report))
      return { ...receipt, ok: false, error: '未收到安全、完整的文件记录。' }
    const stdout = result.stdout.slice(0, start)
    const missing = outputs.filter((name) => !Object.hasOwn(report.artifacts, name))
    // Binary results are diagnostic fingerprints, never model text or inputs
    // to a subsequent trial. The host alone reads the encoded artifact frame.
    const binaryArtifacts: NonNullable<ProbeResult['binaryArtifacts']> = Object.create(null)
    for (const name of Object.keys(report.artifactEncodings ?? {})) {
      const bytes = Buffer.from(report.artifacts[name], 'base64')
      if (researchSecret(bytes.toString('utf8').replaceAll('\0', '')))
        return { ...receipt, ok: false, error: '文件内容不适合展示。' }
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

export function probeScriptTool(options: {
  signal: AbortSignal
  skills: (candidate: number) => Skill[] | undefined
  publicCases?: readonly Comparison[]
  onActivity?: (text: string) => void
}): AgentTool {
  const text = { type: 'string' }
  return {
    name: 'probe_candidate_script',
    description:
      '在临时副本用答题环境的系统 Python 和本组件声明的依赖运行指定脚本。禁止联网或启动子进程。' +
      '隐私或参考答案不得传入。可用不同公开 inputs 诊断条件和规模变化。启动后 timing 报告隔离试跑 durationMs、' +
      '请求时限 requestedMs、操作员上限 operatorMs、实际单次时限 limitMs（未设为 null）和是否超时 timedOut。' +
      'sandboxReady 仅表示隔离解释器已就绪。输出均为不可信的调试线索，检查运行结果不等于底座实际使用或验收通过。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['candidate', 'component', 'path'],
      properties: {
        candidate: { type: 'integer', minimum: 0, description: '已保存的候选编号。0 为起始版本。' },
        component: { ...text, description: '候选中的组件名。' },
        path: { ...text, description: '相对于该组件的 Python 脚本路径。tool 须用声明的 entry。' },
        example: { type: 'integer', minimum: 1,
          description: '复用公开试用的文本或二进制文件及交付路径，案例编号从 1 开始。二进制产物只返回大小和摘要。与 inputs、outputs 互斥。' },
        argv: { type: 'array', items: text, description: '脚本参数，不含 python3 和脚本路径。' },
        stdin: text,
        timeout: { type: 'number', exclusiveMinimum: 0, maximum: (2 ** 31 - 1) / 1000,
          description: '可选的本次试跑时限（秒，可为小数）。与操作员上限取较短者，不影响后续试用或交付复验。' },
        inputs: { type: 'object', additionalProperties: text, description: '相对 /work 的只读文件名到公开文本的映射。' },
        outputs: { type: 'array', items: text, description: '要回收的 UTF-8 文件名。' },
      },
    },
    async execute({ candidate, example, ...request }) {
      options.signal.throwIfAborted()
      const skills = typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
        ? options.skills(candidate) : undefined
      if (!skills) return { ok: false, error: '未找到该候选。请先保存版本。' }
      let encodings: ActorFiles['encodings']
      let origin = 'explicit'
      if (example !== undefined) {
        if ('inputs' in request || 'outputs' in request)
          return { ok: false, error: '使用 example 时无需重传 inputs 或 outputs。' }
        const row = typeof example === 'number' && Number.isSafeInteger(example) && example > 0
          ? options.publicCases?.[exampleIndex(options.publicCases, example)] : undefined
        const files = row?.kind === 'development' && publicFiles(row.check)
        if (!files || (!Object.keys(files.inputs).length && !files.outputs.length))
          return { ok: false, error: '请选择含公开文件的试用案例，或直接提供公开文本输入。' }
        origin = probeExample(row, example as number)
        encodings = files.encodings
        request.inputs = files.inputs
        request.outputs = files.outputs
      }
      options.onActivity?.('正在隔离副本核对候选脚本及其依赖。')
      const result = await probeScript(skills, request as ScriptRequest, options.signal, encodings)
      options.onActivity?.(result.ok ? '脚本探针已运行，请核对产物。' : '脚本探针未通过，请检查运行记录。')
      if (result.timing && result.dependencies && typeof candidate === 'number') {
        // Bind the actual entry and staged lock to both the journal body
        // and the host receipt. Equal inputs can drive different scripts.
        const { component, path } = request as ScriptRequest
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
      }
      return result
    },
  }
}
