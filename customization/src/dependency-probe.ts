import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Skill, Comparison } from '../contract.ts'
import { analyzeScript } from './analysis-tool.ts'
import { isPythonHelper, validText } from './bundle-files.ts'
import { componentDigest, validateComponent, validateStoredComponents } from './components.ts'
import { probeDependencies } from './dependency-runtime.ts'
import { artifactReport, publicFiles, stageInputFiles, validateFileTask, type ActorFiles } from './file-task.ts'
import { researchSecret } from './research-privacy.ts'
import type { AgentTool } from './session-tools.ts'

type ScriptRequest = {
  component: string
  path: string
  argv?: string[]
  stdin?: string
  inputs?: Record<string, string>
  outputs?: string[]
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

type ProbeResult = {
  ok: boolean
  error?: string
  reason?: string
  availableEntries?: { component: string; path: string }[]
  stdout?: string
  stderr?: string
  exitCode?: number | null
  truncated?: boolean
  artifacts?: Record<string, string>
  binaryArtifacts?: Record<string, { bytes: number; sha256: string }>
  extraArtifactCount?: number
  dependencies?: ReturnType<typeof probeDependencies>['lock']
  componentSha256?: string
}

export async function probeScript(
  skills: Skill[], request: ScriptRequest, signal: AbortSignal, encodings?: ActorFiles['encodings'],
): Promise<ProbeResult> {
  signal.throwIfAborted()
  const { component, path, argv = [], stdin = '', inputs = {}, outputs = [] } = request
  const skill = skills.find((item) => item.name === component)
  const availableEntries = skills.flatMap((entry) =>
    ['tool', 'skill'].includes(entry.kind ?? 'skill')
      ? Object.keys(entry.files ?? {}).filter((file) => isPythonHelper(file) &&
          (entry.kind !== 'tool' || entry.entry === file) && !researchSecret([entry.name, file]))
        .map((path) => ({ component: entry.name, path }))
      : [],
  )
  if (!skill || !availableEntries.some((entry) => entry.component === component && entry.path === path))
    return {
      ok: false, reason: 'entry', availableEntries,
      error: availableEntries.length ? '请从 availableEntries 中选择公开的脚本入口。' : '此候选没有可独立试跑的 Python 入口。',
    }
  if (!Array.isArray(argv) || !argv.every(validText) ||
      !validText(stdin) || !inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
      !Array.isArray(outputs) || researchSecret(request) ||
      Object.keys(request).some((k) => !['component', 'path', 'argv', 'stdin', 'inputs', 'outputs'].includes(k))) {
    return { ok: false, error: '请指定已有 skill 的 Python 脚本或 tool 入口及公开文本参数。' }
  }
  const files = outputs.length || Object.keys(inputs).length ? { inputs, outputs, encodings } : undefined
  try {
    if (files) validateFileTask({ inputs, deliverables: outputs, encodings, outputs: {} })
    for (const name of Object.keys(encodings ?? {})) {
      if (Object.hasOwn(inputs, name) && researchSecret(Buffer.from(inputs[name], 'base64').toString('utf8').replaceAll('\0', '')))
        return { ok: false, error: '输入文件含受保护内容，未运行脚本。' }
    }
    validateStoredComponents(skills)
    validateComponent(skill)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '请核对组件依赖、输入及交付路径。' }
  }

  const root = await mkdtemp(join(tmpdir(), 'hg-probe-'))
  try {
    const { lock, mounts } = probeDependencies(root, skill)
    const componentSha256 = componentDigest(skill)
    const entry = '.agents/skills/' + component + '/' + path
    mounts.push(...await stage(root, skills, skill), ...await stageInputFiles(root, files))
    const result: ProbeResult = await analyzeScript(
      { mounts, files }, runner, JSON.stringify({ entry, argv, stdin }), signal,
    )
    const receipt = { componentSha256, dependencies: lock }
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
    return { ok: false, error: '未能核对包文件或完成隔离执行，请检查已声明的依赖、脚本入口和运行环境。' }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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
      '隐私或参考答案不得传入。输出均为不可信的调试线索，检查运行结果不等于底座实际使用或验收通过。',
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
      if (example !== undefined) {
        if ('inputs' in request || 'outputs' in request)
          return { ok: false, error: '使用 example 时无需重传 inputs 或 outputs。' }
        const row = typeof example === 'number' && Number.isSafeInteger(example) && example > 0
          ? options.publicCases?.[example - 1] : undefined
        const files = row?.kind === 'development' && publicFiles(row.check)
        if (!files || (!Object.keys(files.inputs).length && !files.outputs.length))
          return { ok: false, error: '请选择含公开文件的试用案例，或直接提供公开文本输入。' }
        encodings = files.encodings
        request.inputs = files.inputs
        request.outputs = files.outputs
      }
      options.onActivity?.('正在隔离副本核对候选脚本及其依赖。')
      const result = await probeScript(skills, request as ScriptRequest, options.signal, encodings)
      options.onActivity?.(result.ok ? '脚本探针已运行，请核对产物。' : '脚本探针未通过，请检查运行记录。')
      return result
    },
  }
}
