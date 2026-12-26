import type { Answer, Comparison, Run, Skill, Verdict } from '../contract.ts'
import { componentDigest } from './components.ts'
import type { DeliveryProbeBinding, DeliveryReport } from './delivery-contract.ts'
import { deliveryReport, deliveryTargets } from './delivery-report.ts'
import { version } from './evaluation/bindings.ts'
import { evaluateAnswers, type GradingContext } from './evaluation/engine.ts'
import { fileChecks } from './evaluation/plan.ts'
import { digest } from './execution.ts'
import { gradeFiles, publicFiles, type ActorFiles } from './file-task.ts'
import type { Runtime } from './config.ts'
import { protectedVector, type InstallProbe } from './delivery-probe.ts'
import { replayFiles, syntheticProbe, testComponent, type ProbeRequest as Request } from './delivery-component.ts'
import type { AgentTool } from './session-tools.ts'
import { exampleIndex } from './public-cases.ts'
import { comparisonCaseId } from './opinions.ts'

type Context = Pick<GradingContext, 'model' | 'signal'> & { actorKey?: string; runtime?: Runtime }
export type BoundScript = DeliveryProbeBinding & {
  source: 'public'
  files: ActorFiles
  verifyArtifacts: (answer: Omit<Answer, 'durationMs'>) => Promise<Verdict['status']>
}

// The author selects an existing public case. Never accept an author-supplied
// oracle, a previous answer or a file inventory alone as an output check.
function reference(row: Comparison, ctx: Context) {
  const { check, review, grading, reassessment } = row
  if (row.kind !== 'development' || row.observeOnly || row.error || (review && review.status !== 'accept') ||
      !(row.source === 'user' || row.source === 'agent' || row.source === 'reviewer') ||
      (reassessment && (reassessment.outcome !== 'confirmed' || reassessment.pendingGrade || reassessment.pendingRuling)) ||
      ['reviewing', 'approved', 'unresolved'].includes(row.revisions?.at(-1)?.status ?? '') ||
      !check.fileTask || grading?.status !== 'validated' || grading.version !== version(row, ctx)) return
  const files = publicFiles(check)!
  const rules = [...(check.scoring?.criteria ?? []), ...fileChecks(check, check.scoring)]
    .filter(rule => rule.path || rule.requiredFiles?.length)
  if (!files.outputs.length || files.outputs.some(path => !rules.some(rule => rule.path === path)) ||
      rules.some(rule => rule.kind === 'model' || rule.trace)) return
  // The local CLI fixture's "done" message is not a submitted task reply.
  // Evaluate only artifacts, separately from the full task smoke test.
  delete files.reply
  delete files.actorView
  delete files.service
  delete files.browser
  const verifyArtifacts: BoundScript['verifyArtifacts'] = async answer => {
    if (grading.version !== version(row, ctx)) return 'uncertain'
    const { artifacts, extraArtifactCount = 0 } = answer
    if (!artifacts || extraArtifactCount !== 0 || Object.keys(artifacts).length !== files.outputs.length ||
        files.outputs.some(path => !Object.hasOwn(artifacts, path))) return 'fail'
    if (!check.scoring)
      return gradeFiles({ fileTask: { ...check.fileTask!, reply: 'optional' } }, answer).status
    // Use the locked deterministic methods, without a model, previous
    // execution ID, previous answer, or a new task observation.
    const offline = {
      model: ctx.model, signal: ctx.signal,
      grade: async (): Promise<never> => { throw new Error('脚本探针不使用模型评分。') },
    }
    const [verdict] = await evaluateAnswers({
      kind: 'development', source: row.source, check, review, grading,
      candidate: { ...answer, durationMs: 0, output: '' },
    }, ['candidate'], offline, rules.map(rule => rule.id))
    if (verdict.findings?.some(result => result.status === 'fail')) return 'fail'
    return verdict.findings?.length === rules.length && verdict.findings.every(result => result.status === 'pass')
      ? 'pass' : 'uncertain'
  }
  return { files, verifyArtifacts }
}

// Accept literal paths from the public file contract and options documented
// by the component. Arbitrary free text could forward a reference as argv.
function allowedArgs(args: string[], files: ActorFiles, skill: Skill, entry: string) {
  const paths = new Set(['.', ...Object.keys(files.inputs), ...files.outputs])
  const literals = new Set((skill.markdown + '\n' + skill.files![entry]).match(/[\p{L}\p{M}\p{N}_.\/@%+:-]+/gu))
  return args.every(arg => typeof arg === 'string' && /^[\p{L}\p{M}\p{N}_.\/@%+=:-]+$/u.test(arg) &&
    arg.split('=').every(part => paths.has(part) || (literals.has(part) && !part.includes('/'))))
}

function bindingDigest(run: Run, components: string[], request: Request, row?: Comparison) {
  const caseId = row ? comparisonCaseId(row) : undefined
  return digest({
    run: run.id, harness: run.harness ?? 'codex', version: run.harnessVersion, components, request,
    source: row?.source, grading: row?.grading?.version, publicCase: row?.publicCase,
    ...(caseId && { caseId }),
  })
}

function script(run: Run, request: Request, skills: Skill[], report: DeliveryReport, row: Comparison, ctx: Context) {
  const { component, entry, argv } = request
  const skill = skills.find(skill => skill.name === component)
  if (!skill || !report.entries.some(e => e.component === component && e.entry === entry && e.kind !== 'mcp')) return
  const test = reference(row, ctx)
  if (!test || !replayFiles(run, row, request, test.files) || !Array.isArray(argv) || !allowedArgs(argv, test.files, skill, entry)) return
  const decoded = Object.entries(test.files.inputs).flatMap(([name, value]) =>
    test.files.encodings?.[name] === 'base64' ? [Buffer.from(value, 'base64').toString('utf8').replaceAll('\0', '')] : [])
  const exposed = [argv, test.files, decoded]
  if (protectedVector(exposed, ctx.model.apiKey, ctx.actorKey ?? ctx.runtime?.actor.apiKey)) return
  return test
}

function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function mapping(value: unknown): value is Record<string, string> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every(v => typeof v === 'string')
}

const fixtureSchema = {
  type: 'object',
  description: '仅用合成公开数据，不复制答案。脚本填 inputs、outputs（路径到文件文本），MCP 填 tool、arguments 和 expectedText。预期只交给核对端。',
  additionalProperties: false,
  properties: {
    inputs: { type: 'object', additionalProperties: { type: 'string' } },
    outputs: { type: 'object', additionalProperties: { type: 'string' } },
    encodings: { type: 'object', additionalProperties: { enum: ['base64'] } },
    evaluators: { type: 'object', additionalProperties: { type: 'object' } },
    tool: { type: 'string' }, arguments: { type: 'object' }, expectedText: { type: 'string' },
  },
}

// Advertise only callable paths, with the same argument names as the tool.
// No case contents or stored test vectors are returned to the planner.
export function deliveryOptions(run: Run, candidate: number, skills: Skill[]) {
  const bindings = run.deliveryProbes?.filter(b => b.candidate === candidate) ?? []
  const { entries } = deliveryTargets(skills, bindings)
  if (!entries.length) return {}
  const checks = entries.map(({ component, entry: path, kind, required }) => {
    const registered = bindings.some(b => b.component === component && b.entry === path)
    return { candidate, component, path, kind, required: required || registered, registered }
  })
  return { deliveryChecks: { tool: 'bind_delivery_probe', entries: checks } }
}

export function bindDeliveryProbeTool(run: Run, cases: readonly Comparison[], ctx: Context): AgentTool {
  const number = { type: 'integer', minimum: 1 }
  const text = { type: 'string', minLength: 1 }
  return {
    name: 'bind_delivery_probe',
    description: '独立试验脚本或 MCP，并可登记重装复验。候选结果 deliveryChecks 中提供 candidate、component 和 path。私有样本、凭据、历史答案禁止作为输入。' +
      '选 example 复用公开文件判据，或用 fixture 自拟单测。仅检验组件，不证明业务表现。新登记取代同版本同入口的安排。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['candidate', 'component', 'path'],
      properties: {
        candidate: number, component: text,
        path: { ...text, description: '组件内脚本或 MCP 入口，如 scripts/main.py。' },
        example: { ...number, description: '有确定性文件判据的公开案例编号。与 fixture 二选一。' },
        getFiles: { type: 'object', additionalProperties: text,
          description: '混合任务须显式指定。将已记录的公开 GET 响应作为只读输入文件，如 {"input.json":"/data"}。{} 表示只需原输入文件。无实时服务。' },
        executionId: { ...text, description: '可指定提供 GET 响应的公开执行编号。默认优先使用本候选的公开试用，再查起始版本。' },
        argv: { type: 'array', items: text, description: '脚本参数，不含解释器和脚本名。使用输入或输出文件名、. 或组件内的简单字面参数。' },
        fixture: fixtureSchema,
        mode: { enum: ['test', 'bind', 'test_and_bind'], type: 'string',
          description: 'test 仅试验，bind 仅登记已有纯文件例，test_and_bind 试验通过才登记。混合、合成默认先试再登记。' },
      },
    },
    async execute({ candidate, component, path, example, argv = [], fixture, mode, getFiles, executionId, ...extra }) {
      ctx.signal.throwIfAborted()
      if (!index(candidate) || typeof component !== 'string' || typeof path !== 'string' ||
          !Array.isArray(argv) || argv.some(arg => typeof arg !== 'string') || Object.keys(extra).length ||
          (getFiles !== undefined && !mapping(getFiles)) ||
          (executionId !== undefined && (typeof executionId !== 'string' || !executionId || !getFiles)) ||
          (fixture !== undefined ? example !== undefined || getFiles !== undefined : !index(example)))
        return { ok: false, error: '请指定候选、组件、入口和可选参数，选择公开试用编号 example 或合成 fixture。' }
      const skills = run.attempts?.[candidate - 1]?.skills
      if (!skills) return { ok: false, error: '请核对候选编号。' }
      const request: Request = { candidate, component, entry: path, argv: [...argv] }
      const report = deliveryReport(run.harness ?? 'codex', run.harnessVersion, skills, [request])
      const hashes = skills.map(componentDigest)
      let probe: InstallProbe
      if (fixture !== undefined) {
        request.fixture = structuredClone(fixture) as Request['fixture']
        const vector = syntheticProbe(request, report, ctx.model.apiKey, ctx.actorKey ?? ctx.runtime?.actor.apiKey)
        const skill = skills.find(s => s.name === component)
        if (!skill || !vector || ('entry' in vector &&
          !allowedArgs(argv, { inputs: vector.inputs, outputs: Object.keys(vector.outputs) }, skill, path)))
          return { ok: false, error: '请核对公开合成样例、组件入口和参数。脚本提供 inputs、outputs 文件文本映射，MCP 提供 tool、arguments 和 expectedText。' }
        probe = { ...vector, source: 'agent', sha256: bindingDigest(run, hashes, request) }
      } else {
        if (!index(example)) return { ok: false, error: '请核对公开试用编号。' }
        request.example = example
        const row = cases[exampleIndex(cases, example)]
        if (!row || row.kind !== 'development')
          return { ok: false, error: '请核对公开试用编号。' }
        if (getFiles === undefined && (row.check.fileTask?.service || row.check.fileTask?.environment))
          return { ok: false, error: '请传 getFiles 指明已查到的 GET 响应与输入文件的对应关系，仅用已有输入文件时传 {}。也可选纯文件案例或合成 fixture。完整任务的重装复测单独进行。' }
        if (getFiles !== undefined) request.getFiles = { ...getFiles }
        if (executionId !== undefined) request.executionId = executionId
        const bound = script(run, request, skills, report, row, ctx)
        if (!bound) return { ok: false, error: '请核对公开参数、脚本入口和全部输出的确定性判据。getFiles 只接受同一次公开执行中唯一成功且可公开的 GET 响应，不能覆盖原文件。可改用合成 fixture。' }
        probe = { ...request, ...bound, source: 'public', sha256: bindingDigest(run, hashes, request, row) }
      }
      const immediate = fixture !== undefined || getFiles !== undefined
      mode ??= immediate ? 'test_and_bind' : 'bind'
      if (mode !== 'test' && mode !== 'test_and_bind' && (mode !== 'bind' || immediate))
        return { ok: false, error: '请选择 test 或 test_and_bind。仅纯文件公开参考可跳过试验直接 bind。' }
      const check = mode === 'bind' ? undefined : await testComponent(skills, probe, report, ctx.runtime, ctx.signal)
      const ok = !check || check.status === 'pass'
      const bound = ok && mode !== 'test'
      if (bound) {
        const others = run.deliveryProbes?.filter(b => b.candidate !== candidate || b.component !== component || b.entry !== path)
        run.deliveryProbes = [...(others ?? []), { ...request, sha256: probe.sha256! }]
      }
      return { ok, bound, candidate, component, path, example, source: probe.source, executionId: probe.executionId,
        check, sha256: probe.sha256, ...(check && !ok && { error: check.detail }) }
    },
  }
}

// Selection may omit unmeasured examples and append private checks. Resolve
// only against the retained public cases by stable case identity/content, never a shifted index.
export function deliveryProbes(run: Run, report: DeliveryReport, ctx: Context) {
  const probes: BoundScript[] = []
  if (!run.skills || !run.deliveryProbes?.length) return probes
  const components = run.skills.map(componentDigest)
  const devRows = run.comparisons?.filter((row) => row.kind === 'development') ?? []
  for (const { sha256, ...request } of run.deliveryProbes) {
    if (request.candidate !== run.selectedAttempt || request.fixture !== undefined) continue
    const rows = devRows.filter((row) => bindingDigest(run, components, request, row) === sha256)
    if (rows.length !== 1) continue
    const [row] = rows
    const test = script(run, request, run.skills, report, row, ctx)
    if (test) probes.push({ ...request, argv: [...request.argv], sha256, source: 'public', ...test })
  }
  return probes
}

export function deliveryInstallProbes(run: Run, report: DeliveryReport, ctx: Context) {
  const probes: InstallProbe[] = deliveryProbes(run, report, ctx)
  if (!run.skills || !run.deliveryProbes?.length) return probes
  const components = run.skills.map(componentDigest)
  for (const { sha256, ...request } of run.deliveryProbes) {
    if (request.candidate !== run.selectedAttempt || !request.fixture ||
        bindingDigest(run, components, request) !== sha256) continue
    const vector = syntheticProbe(request, report, ctx.model.apiKey, ctx.actorKey)
    if (vector) probes.push({ ...vector, source: 'agent', sha256 })
  }
  return probes
}
