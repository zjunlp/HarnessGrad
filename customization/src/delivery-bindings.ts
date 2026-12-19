import type { Answer, Comparison, Run, Skill, Verdict } from '../contract.ts'
import { componentDigest } from './components.ts'
import type { DeliveryProbeBinding, DeliveryReport } from './delivery-contract.ts'
import { deliveryReport } from './delivery-report.ts'
import { version } from './evaluation/bindings.ts'
import { evaluateAnswers, type GradingContext } from './evaluation/engine.ts'
import { fileChecks } from './evaluation/plan.ts'
import { digest } from './execution.ts'
import { gradeFiles, publicFiles, type ActorFiles } from './file-task.ts'
import { privateContent } from './planner-data.ts'
import { researchSecret } from './research-privacy.ts'
import type { AgentTool } from './session-tools.ts'

type Context = Pick<GradingContext, 'model' | 'signal'> & { actorKey?: string }
type Request = Omit<DeliveryProbeBinding, 'sha256'>
export type BoundScript = DeliveryProbeBinding & {
  files: ActorFiles
  verifyArtifacts: (answer: Omit<Answer, 'durationMs'>) => Promise<Verdict['status']>
}

// The author selects an existing public case. Never accept an author-supplied
// oracle, a previous answer or a file inventory alone as an output check.
function reference(row: Comparison, ctx: Context) {
  const { check, review, grading, reassessment } = row
  if (row.kind !== 'development' || row.error || (review && review.status !== 'accept') ||
      !(row.source === 'user' || (row.source === 'agent' && review?.status === 'accept')) ||
      (reassessment && (reassessment.outcome !== 'confirmed' || reassessment.pendingGrade || reassessment.pendingRuling)) ||
      ['reviewing', 'approved', 'unresolved'].includes(row.revisions?.at(-1)?.status ?? '') ||
      !check.fileTask || check.fileTask.service || check.fileTask.environment || grading?.status !== 'validated' || grading.version !== version(row, ctx)) return
  const files = publicFiles(check)!
  const rules = [...(check.scoring?.criteria ?? []), ...fileChecks(check, check.scoring)]
    .filter(rule => rule.path || rule.requiredFiles?.length)
  if (!files.outputs.length || files.outputs.some(path => !rules.some(rule => rule.path === path)) ||
      rules.some(rule => rule.kind === 'model')) return
  // The local CLI fixture's "done" message is not a submitted task reply.
  // Evaluate only artifacts, separately from the full task smoke test.
  delete files.reply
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
  const paths = new Set([...Object.keys(files.inputs), ...files.outputs])
  const literals = new Set((skill.markdown + '\n' + skill.files![entry]).match(/[\p{L}\p{M}\p{N}_.\/@%+:-]+/gu))
  return args.every(arg => typeof arg === 'string' && /^[\p{L}\p{M}\p{N}_.\/@%+=:-]+$/u.test(arg) &&
    arg.split('=').every(part => paths.has(part) || (literals.has(part) && !part.includes('/'))))
}

function bindingDigest(run: Run, components: string[], request: Request, row: Comparison) {
  return digest({
    run: run.id, harness: run.harness ?? 'codex', version: run.harnessVersion, components, request,
    source: row.source, grading: row.grading?.version,
  })
}

function script(request: Request, skills: Skill[], report: DeliveryReport, row: Comparison, ctx: Context) {
  const { component, entry, argv } = request
  const skill = skills.find(skill => skill.name === component)
  if (!skill || !report.entries.some(e => e.component === component && e.entry === entry && e.kind !== 'mcp')) return
  const test = reference(row, ctx)
  if (!test || !Array.isArray(argv) || !allowedArgs(argv, test.files, skill, entry)) return
  const decoded = Object.entries(test.files.inputs).flatMap(([name, value]) =>
    test.files.encodings?.[name] === 'base64' ? [Buffer.from(value, 'base64').toString('utf8').replaceAll('\0', '')] : [])
  const exposed = [argv, test.files, decoded]
  if (researchSecret(exposed) || privateContent(exposed, ctx.model.apiKey) || privateContent(exposed, ctx.actorKey)) return
  return test
}

function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function bindDeliveryProbeTool(run: Run, cases: readonly Comparison[], ctx: Context): AgentTool {
  const number = { type: 'integer', minimum: 1 }
  const text = { type: 'string', minLength: 1 }
  return {
    name: 'bind_delivery_probe',
    description: '仅适用于有完整文件判据且无需交互服务或任务环境的公开试用。为候选的 Python 或 Node 脚本登记独立检查。重装后用真实底座调用并核对产物。' +
      '同一版本同一入口再次登记会替换之前的安排。此操作不执行脚本，也不计为通过。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['candidate', 'component', 'path', 'example'],
      properties: {
        candidate: number, component: text,
        path: { ...text, description: '组件内已登记的脚本入口，如 scripts/main.py。' },
        example: { ...number, description: '公开文件案例编号，从 1 开始。' },
        argv: { type: 'array', items: text, description: '仅限案例文件名和组件内已有的简单字面选项。不含解释器、脚本名、答案或秘密。' },
      },
    },
    async execute({ candidate, component, path, example, argv = [], ...extra }) {
      ctx.signal.throwIfAborted()
      if (!index(candidate) || !index(example) || typeof component !== 'string' || typeof path !== 'string' ||
          !Array.isArray(argv) || Object.keys(extra).length)
        return { ok: false, error: '请仅指定保存的候选、组件、脚本入口、公开试用编号和可选参数。' }
      const skills = run.attempts?.[candidate - 1]?.skills
      const row = cases[example - 1]
      if (!skills || !row) return { ok: false, error: '请核对候选和公开试用编号。' }
      if (row.kind === 'development' && !row.seal && !row.sealed && (row.check.fileTask?.service || row.check.fileTask?.environment))
        return { ok: false, error: '此案例依赖交互服务或任务环境。单独测试脚本时无法使用这些能力，请选纯文件案例。完整任务的重装复测单独进行。' }
      const request = { candidate, component, entry: path, example, argv: [...argv] }
      const report = deliveryReport(run.harness ?? 'codex', run.harnessVersion, skills)
      const bound = script(request, skills, report, row, ctx)
      if (!bound) return { ok: false, error: '请核对入口和公开参数，选择所有交付文件均有有效确定性判据的公开试用。' }
      const others = run.deliveryProbes?.filter(b => b.candidate !== candidate || b.component !== component || b.entry !== path)
      const sha256 = bindingDigest(run, skills.map(componentDigest), request, row)
      run.deliveryProbes = [...(others ?? []), { ...request, sha256 }]
      return { ok: true, candidate, example, component, path }
    },
  }
}

// Selection may omit unmeasured examples and append private checks. Resolve
// only against the retained public cases by content, never a shifted index.
export function deliveryProbes(run: Run, report: DeliveryReport, ctx: Context) {
  const probes: BoundScript[] = []
  if (!run.skills || !run.deliveryProbes?.length) return probes
  const components = run.skills.map(componentDigest)
  for (const { sha256, ...request } of run.deliveryProbes) {
    if (request.candidate !== run.selectedAttempt) continue
    const row = run.comparisons?.find(row => row.kind === 'development' &&
      bindingDigest(run, components, request, row) === sha256)
    if (!row) continue
    const test = script(request, run.skills, report, row, ctx)
    if (test) probes.push({ ...request, argv: [...request.argv], sha256, ...test })
  }
  return probes
}
