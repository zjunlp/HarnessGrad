import { componentLicenseIssue } from './component-license.ts'
import { resolveComparisonSource, type AuthorityRecords } from './controls.ts'
import { refused } from './tool-operations.ts'
import type { Answer, Comparison, Run, Skill, Verdict } from '../contract.ts'
import { deployedComponentDigest } from './components.ts'
import type { DeliveryDiagnostics, DeliveryProbeBinding, DeliveryReport } from './delivery-contract.ts'
import { deliveryReport, deliveryTargets } from './delivery-report.ts'
import { version } from './evaluation/bindings.ts'
import { evaluateAnswers, type GradingContext } from './evaluation/engine.ts'
import { fileChecks, needsJudge } from './evaluation/plan.ts'
import { digest } from './execution.ts'
import { fileCoverage, openCollection } from './file-contract.ts'
import { gradeDelivery, gradeFiles, publicFiles, type ActorFiles } from './file-task.ts'
import type { Runtime } from './config.ts'
import { protectedVector, validProbeArgs, type InstallProbe } from './delivery-probe.ts'
import { syntheticProbe, testComponent, type ProbeRequest as Request } from './delivery-component.ts'
import type { AgentTool } from './session-tools.ts'
import { exampleIndex } from './public-cases.ts'
import { comparisonCaseId } from './opinions.ts'

type Context = Pick<GradingContext, 'model' | 'signal'> & {
  actorKey?: string; runtime?: Runtime; records?: AuthorityRecords; trialAccess?: (row: Comparison) => boolean
}
export type BoundScript = DeliveryProbeBinding & {
  source: 'public'
  caseId?: string
  files: ActorFiles
  authorized: () => boolean
  verifyArtifacts: (answer: Omit<Answer, 'durationMs'>) => Promise<Verdict['status']>
}

// The author selects an existing public case. Never accept an author-supplied
// oracle, a previous answer or a file inventory alone as an output check.
function reference(row: Comparison, ctx: Context) {
  const { check, review, grading } = row
  // A failed business answer does not invalidate the locked file contract.
  if (row.kind !== 'development' || row.observeOnly || (review && review.status !== 'accept') ||
      !(row.source === 'user' || row.source === 'agent' || row.source === 'reviewer') ||
      !check.fileTask || grading?.status !== 'validated' || grading.version !== version(row, ctx)) return
  const files = publicFiles(check)!
  // Python graders can read both the reply and all artifacts, even with a
  // declared path. Only built-in file comparisons have a file-only read scope.
  const rules = [...(check.scoring?.criteria ?? []), ...fileChecks(check, check.scoring)]
    .filter(rule => rule.kind === 'python' || rule.path || rule.requiredFiles?.length || rule.contextFiles?.length)
  if (needsJudge(check) || rules.some(rule => !rule.path || !['text', 'bytes', 'csv', 'json'].includes(rule.kind)))
    return refused({ ok: false, error: '独立验装只能复用内置文件判据。涉及 Python 评分、模型评分或联合判据时，请改用独立合成 fixture 检查入口。若需核实业务表现，请在获准后单独进行完整业务实测。' }, 'delivery', ['example'])
  if (!files.outputs.length || files.outputs.some(path => !rules.some(rule => rule.path === path))) return
  // The CLI has no business reply. Keep the effective collection mode even
  // when it came from the daily view rather than an explicit outputMode.
  const fileTask = { ...check.fileTask, reply: 'optional' as const }
  if (openCollection(fileTask)) files.outputMode = 'open'
  delete files.reply
  delete files.actorView
  delete files.service
  delete files.browser
  const verifyArtifacts: BoundScript['verifyArtifacts'] = async answer => {
    if (grading.version !== version(row, ctx)) return 'uncertain'
    if (!check.scoring) return gradeFiles({ fileTask }, answer).status
    const inventory = gradeDelivery(fileTask, answer, fileCoverage(fileTask, rules))
    if (inventory.status === 'fail') return 'fail'
    // Run only the selected file comparisons from the locked plan.
    const offline = {
      model: ctx.model, signal: ctx.signal,
      grade: async (): Promise<never> => { throw new Error('脚本探针不使用模型评分。') },
    }
    const [verdict] = await evaluateAnswers({
      kind: 'development', source: row.source, check, review, grading,
      candidate: { ...answer, durationMs: 0 },
    }, ['candidate'], offline, rules.map(rule => rule.id))
    if (verdict.findings?.some(result => result.status === 'fail')) return 'fail'
    return inventory.status === 'pass' && verdict.findings?.length === rules.length && verdict.findings.every(result => result.status === 'pass')
      ? 'pass' : 'uncertain'
  }
  return { files, verifyArtifacts }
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
  const authorized = () => ctx.trialAccess?.(row) ?? resolveComparisonSource(run, row, ctx.records).usable
  if (!authorized()) return
  const test = reference(row, ctx)
  if (test && 'error' in test) return test
  if (!test || !validProbeArgs(argv, test.files.inputs, test.files.outputs)) return
  const decoded = Object.entries(test.files.inputs).flatMap(([name, value]) =>
    test.files.encodings?.[name] === 'base64' ? [Buffer.from(value, 'base64').toString('utf8').replaceAll('\0', '')] : [])
  const exposed = [argv, test.files, decoded]
  if (protectedVector(exposed, ctx.model.apiKey, ctx.actorKey ?? ctx.runtime?.actor.apiKey)) return
  return { ...test, authorized, caseId: comparisonCaseId(row) }
}

function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

const fixtureSchema = {
  type: 'object',
  description: '仅用合成公开数据，不复制答案。脚本填 inputs、outputs（路径到文件文本），仅核实调用时 outputs 填 {}。MCP 填 tool、arguments，可用 expectedText 核对响应。预期只交给核对端。',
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
export function deliveryOptions(run: Run, candidate: number, skills: Skill[], records?: AuthorityRecords) {
  const bindings = run.deliveryProbes?.filter(b => b.candidate === candidate) ?? []
  const attempt = run.attempts?.[candidate - 1]
  const trials = [...(attempt?.comparisons ?? []), ...(run.publicObservations ?? []).filter(r => r.candidateNo === candidate)]
  const observed = trials.flatMap(row => {
    const calls = row.candidate?.executions
    if (row.kind !== 'development' || !calls?.length || !resolveComparisonSource(run, row, records).usable) return []
    return calls.map(call => ({ ...call, executionId: row.executionIds?.candidate }))
  })
  const { entries, usageUnknown } = deliveryTargets(skills, [...bindings, ...observed], attempt?.requiredEntries)
  if (!entries.length && !usageUnknown && !observed.length && !attempt?.requiredEntries) return {}
  const checks = entries.map(({ component, entry: path, kind, required }) => {
    const binding = bindings.find(b => b.component === component && b.entry === path)
    const fixture = binding?.fixture
    const output = fixture ? ('tool' in fixture ? fixture.expectedText !== undefined : !!Object.keys(fixture.outputs).length) : !!binding
    return { candidate, component, path, kind, required, registered: !!binding,
      ...(required && { missingPlan: binding ? output ? [] : ['output'] : ['invocation', 'output'] }) }
  })
  return { deliveryChecks: { tool: 'bind_delivery_probe', entries: checks, requiredEntries: attempt?.requiredEntries,
    ...(usageUnknown && { usageUnknown }), ...(observed.length && { observed }) } }
}

export function bindDeliveryProbeTool(run: Run, cases: readonly Comparison[], ctx: Context): AgentTool {
  const number = { type: 'integer', minimum: 1 }
  const text = { type: 'string', minLength: 1 }
  return {
    name: 'bind_delivery_probe',
    description: '独立试验脚本或 MCP，并可登记重装复验。候选结果 deliveryChecks 中提供 candidate、component 和 path。私有样本、凭据、历史答案禁止作为输入。' +
      '按交付用法核实 required 入口。仅验证调用时脚本 outputs 填 {}，MCP 省略 expectedText。登记不改变必需性。' +
      'example 仅复用公开案例的内置文件判据。涉及 Python、模型评分或联合判据时，用独立合成 fixture 检查入口。装后业务表现仅以获准的完整业务实测为据。新登记取代同版本同入口的安排。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['candidate', 'component', 'path'],
      properties: {
        candidate: number, component: text,
        path: { ...text, description: '组件内脚本或 MCP 入口，如 scripts/main.py。' },
        example: { ...number, description: '全部输出均可按内置 text、bytes、csv 或 json 比较的公开案例编号。与 fixture 二选一。' },
        argv: { type: 'array', items: text, description: '每项为一个公开参数，可用选项、数值、文本和已声明的输入输出路径。省略解释器和脚本名，禁止 Shell 表达式。' },
        fixture: fixtureSchema,
        mode: { enum: ['test', 'bind', 'test_and_bind'], type: 'string',
          description: 'test 仅试验，bind 仅登记已有纯文件例，test_and_bind 试验通过才登记。合成样例默认先试再登记。' },
      },
    },
    async execute({ candidate, component, path, example, argv = [], fixture, mode, ...extra }) {
      ctx.signal.throwIfAborted()
      if (!index(candidate) || typeof component !== 'string' || typeof path !== 'string' ||
          !Array.isArray(argv) || argv.some(arg => typeof arg !== 'string') || Object.keys(extra).length ||
          (fixture !== undefined ? example !== undefined : !index(example)))
        return refused({ ok: false, error: '请指定候选、组件、入口和可选参数，选择公开试用编号 example 或合成 fixture。' }, 'delivery', ['invocation'])
      const attempt = run.attempts?.[candidate - 1]
      if (attempt?.preparationError) return refused({ ok: false, error: attempt.preparationError }, 'delivery', ['candidate'])
      const skills = attempt?.skills
      if (!skills) return refused({ ok: false, error: '请核对候选编号。' }, 'delivery', ['candidate'])
      const licenseIssue = () => componentLicenseIssue(skills, ctx.records, 'trial', run)
      const blocked = licenseIssue()
      if (blocked) return refused({ ok: false, error: blocked }, 'delivery', ['candidate'])
      const request: Request = { candidate, component, entry: path, argv: [...argv] }
      const report = deliveryReport(run.harness ?? 'codex', run.harnessVersion, skills, [request], attempt.requiredEntries)
      const hashes = skills.map(deployedComponentDigest)
      let probe: InstallProbe
      if (fixture !== undefined) {
        request.fixture = structuredClone(fixture) as Request['fixture']
        const vector = syntheticProbe(request, report, ctx.model.apiKey, ctx.actorKey ?? ctx.runtime?.actor.apiKey)
        if (!vector)
          return refused({ ok: false, error: '请核对公开合成样例、组件入口和参数。脚本提供 inputs、outputs 文件文本映射，MCP 提供 tool、arguments 和可选的 expectedText。' }, 'delivery', ['fixture'])
        probe = { ...vector, source: 'agent', sha256: bindingDigest(run, hashes, request) }
      } else {
        if (!index(example)) return refused({ ok: false, error: '请核对公开试用编号。' }, 'delivery', ['example'])
        request.example = example
        const row = cases[exampleIndex(cases, example)]
        if (!row || row.kind !== 'development')
          return refused({ ok: false, error: '请核对公开试用编号。' }, 'delivery', ['example'])
        const bound = script(run, request, skills, report, row, ctx)
        if (!bound) return refused({ ok: false, error: '请核对公开参数、脚本入口和全部输出的内置文件判据。如需服务数据可改用合成 fixture，完整任务另行实测。' }, 'delivery', ['public binding'])
        if ('error' in bound) return bound
        probe = { ...request, ...bound, source: 'public', sha256: bindingDigest(run, hashes, request, row) }
      }
      const immediate = fixture !== undefined
      mode ??= immediate ? 'test_and_bind' : 'bind'
      if (mode !== 'test' && mode !== 'test_and_bind' && (mode !== 'bind' || immediate))
        return refused({ ok: false, error: '请选择 test 或 test_and_bind。仅纯文件公开参考可跳过试验直接 bind。' }, 'delivery', ['mode'])
      const diagnostics: DeliveryDiagnostics = {}
      const check = mode === 'bind' ? undefined : await testComponent(skills, probe, report, ctx.runtime, ctx.signal, () => {
        ctx.signal.throwIfAborted()
        const denied = licenseIssue()
        if (denied) throw new Error(denied)
      }, attempt.requiredEntries, diagnostics)
      ctx.signal.throwIfAborted()
      if (licenseIssue() || ('authorized' in probe && !probe.authorized()))
        return { ok: false, detailsWithheld: true, error: '组件或样例权限已变化，未返回检查结果。' }
      const ok = !check || check.status === 'pass'
      const bound = ok && mode !== 'test'
      if (bound) {
        const others = run.deliveryProbes?.filter(b => b.candidate !== candidate || b.component !== component || b.entry !== path)
        run.deliveryProbes = [...(others ?? []), { ...request, sha256: probe.sha256! }]
      }
      return { ok, bound, candidate, component, path, example, source: probe.source,
        ...('caseId' in probe && { caseId: probe.caseId }),
        ...deliveryOptions(run, candidate, skills, ctx.records), ...(check && { diagnostics }),
        check, sha256: probe.sha256, ...(check && !ok && { error: check.detail }) }
    },
  }
}

// Selection may omit unmeasured examples or add independent probes. Resolve
// only against the retained public cases by stable case identity/content, never a shifted index.
export function deliveryProbes(run: Run, report: DeliveryReport, ctx: Context) {
  const probes: BoundScript[] = []
  if (!run.skills || !run.deliveryProbes?.length) return probes
  const components = run.skills.map(deployedComponentDigest)
  const devRows = [...(run.comparisons ?? []), ...(run.unmeasuredProbes ?? [])].filter(row => row.kind === 'development')
  for (const { sha256, ...request } of run.deliveryProbes) {
    if (request.candidate !== run.selectedAttempt || request.fixture !== undefined) continue
    const rows = devRows.filter((row) => bindingDigest(run, components, request, row) === sha256)
    if (rows.length !== 1) continue
    const [row] = rows
    const test = script(run, request, run.skills, report, row, ctx)
    if (test && !('error' in test)) probes.push({ ...request, argv: [...request.argv], sha256, source: 'public', ...test })
  }
  return probes
}

export function deliveryInstallProbes(run: Run, report: DeliveryReport, ctx: Context) {
  const probes: InstallProbe[] = deliveryProbes(run, report, ctx)
  if (!run.skills || !run.deliveryProbes?.length) return probes
  const components = run.skills.map(deployedComponentDigest)
  for (const { sha256, ...request } of run.deliveryProbes) {
    if (request.candidate !== run.selectedAttempt || !request.fixture ||
        bindingDigest(run, components, request) !== sha256) continue
    const vector = syntheticProbe(request, report, ctx.model.apiKey, ctx.actorKey)
    if (vector) probes.push({ ...vector, source: 'agent', sha256 })
  }
  return probes
}
