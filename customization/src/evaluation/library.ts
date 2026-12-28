import { isDeepStrictEqual } from 'node:util'
import type { Answer, Check } from '../../contract.ts'
import type { AcceptanceSpace } from '../acceptance-contract.ts'
import type {
  AcceptanceResourcesState,
  EvaluationFile,
  EvaluationMethod,
  EvaluationTest,
} from '../acceptance-resources-contract.ts'
import { analysisTool } from '../analysis-tool.ts'
import { digest } from '../execution.ts'
import { validateFileTask } from '../file-task.ts'
import { cleanText, publicText } from '../knowledge-filter.ts'
import { SubmissionIssue } from '../planner.ts'
import { researchSecret } from '../research-privacy.ts'
import { CheckIssue } from '../trials.ts'
import { readControls, validateControls } from './plan.ts'
import { runScript } from './script.ts'
import type { Control, Criterion, ScoringPlan } from './types.ts'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function files(value: unknown): value is Record<string, string> {
  return (
    object(value) &&
    Object.values(value).every(
      (v) => typeof v === 'string' && v.isWellFormed() && !v.includes('\0') && (!v.trim() || publicText(v)),
    )
  )
}

function seal(state: AcceptanceResourcesState, method: EvaluationMethod) {
  const { projectId, runId, spaceId } = state
  return digest({ projectId, runId, spaceId, method: { ...method, seal: undefined } })
}

export function usableMethod(state: AcceptanceResourcesState, method: EvaluationMethod) {
  return (
    cleanText(method) &&
    !researchSecret(method) &&
    (!method.kind || (!!method.script && method.seal === seal(state, method)))
  )
}

// Resolve only in the private draft parser. The executable plan and its
// independent reviewer receive a snapshot, never a live library pointer.
export function resolveEvaluationScripts(space: AcceptanceSpace, raw: unknown) {
  if (object(raw) && Object.hasOwn(raw, 'scriptRefs'))
    throw new SubmissionIssue('scriptRefs 由系统保存，请在 scripts 中按 id 和 version 引用。')
  if (!object(raw) || !object(raw.scripts)) return raw
  const state = space.resources
  const refs: NonNullable<ScoringPlan['scriptRefs']> = Object.create(null)
  const entries = Object.entries(raw.scripts).map(([name, ref]) => {
    if (!object(ref)) return [name, ref]
    const method = state?.methods.find((m) => m.id === ref.id && m.version === ref.version)
    if (
      !state ||
      state.spaceId !== space.id ||
      method?.kind !== 'grader' ||
      !usableMethod(state, method) ||
      Object.keys(ref).some((k) => k !== 'id' && k !== 'version')
    )
      throw new SubmissionIssue('请用本轮已保存的 grader 方法的 id 和 version 引用评分脚本。')
    refs[name] = { spaceId: space.id, id: method.id, version: method.version }
    return [name, method.script]
  })
  return { ...raw, scripts: Object.fromEntries(entries), ...(Object.keys(refs).length && { scriptRefs: refs }) }
}

// The sandbox receives only the selected synthetic/task input and source.
// Neither the expected outputs nor any actor, user holdout or peer program
// is mounted. Check the exact returned mapping on the host.
const invoke = `
import json
job = json.loads(reference)
scope = {"__name__":"__reference__"}
exec(compile(job["code"], "<reference>", "exec"), scope)
outputs = scope["solve"](job["task"])
if not isinstance(outputs, dict) or not all(isinstance(k, str) and isinstance(v, str) for k,v in outputs.items()):
    raise ValueError()
print(json.dumps({"outputs":outputs}, ensure_ascii=False))
`

export async function referenceOutputs(
  code: string,
  task: { prompt: string; inputs: Record<string, string> },
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const sandbox = analysisTool({
    systemPython: true,
    strictOutput: true,
    signal,
    reference: JSON.stringify({ code, task }),
    onActivity() {},
  })
  const result = await sandbox.execute({ code: invoke })
  signal.throwIfAborted()
  if (!object(result) || result.ok !== true || typeof result.stdout !== 'string') return
  try {
    const data: unknown = JSON.parse(result.stdout)
    if (
      !object(data) ||
      Object.keys(data).length !== 1 ||
      researchSecret(data) ||
      !files(data.outputs) ||
      !Object.keys(data.outputs).length
    )
      return
    validateFileTask({ inputs: task.inputs, outputs: data.outputs })
    return data.outputs
  } catch {
    return
  }
}

function rules(ids: string[]): Criterion[] {
  return ids.map((id) => ({ kind: 'python', id, requirement: id, script: 'method' }))
}

export async function probeGrader(
  method: EvaluationMethod,
  check: Check,
  answer: Answer,
  signal: AbortSignal,
  declared?: unknown,
) {
  const ids = declared ?? (method.tests?.length ? Object.keys(method.tests[0].expected) : undefined)
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && id.trim() && !Object.hasOwn(Object.prototype, id)))
    throw new SubmissionIssue('请用 criteria 指定本次复算脚本的判项编号。')
  const criteria = rules(ids)
  const findings = await runScript({ criteria, code: method.script!, check, answer, signal })
  return findings.map((finding) => ({ id: finding.id!, outcome: finding.outcome ?? finding.status }))
}

// Seal the exact source even when the reviewer has chosen no self-tests.
export async function validateProgram(
  state: AcceptanceResourcesState,
  method: EvaluationMethod,
  tests: unknown,
  signal: AbortSignal,
) {
  if (!method.script || (tests !== undefined && !Array.isArray(tests)))
    throw new SubmissionIssue('请提供完整脚本，若提供检查用例须为数组。')
  signal.throwIfAborted()
  if (!tests?.length) {
    method.seal = seal(state, method)
    return
  }
  const samples: EvaluationTest[] = []
  for (const value of tests) {
    if (!object(value)) throw new SubmissionIssue('检查用例须为对象。')
    const { prompt, inputs = {}, ...test } = value
    if (typeof prompt !== 'string' || !publicText(prompt) || !files(inputs))
      throw new SubmissionIssue('每个用例请提供合成 prompt 和可选的 inputs 文本映射。')
    if (method.kind === 'reference') {
      if (Object.keys(test).length !== 1 || !files(test.expected) || !Object.keys(test.expected).length)
        throw new SubmissionIssue('请用 expected 提供独立算出的文件名与完整文本。')
      samples.push({ prompt, inputs, expected: test.expected })
    } else {
      const [sample] = readControls([test])
      if (
        sample.values ||
        sample.executions || sample.serviceCalls ||
        Object.keys(sample.expected).some((id) => id === '@delivery' || id.startsWith('@file:'))
      )
        throw new SubmissionIssue('脚本自测请只提供模拟交付及脚本判项的预期状态。')
      samples.push({ prompt, inputs, ...sample })
    }
  }
  method.tests = structuredClone(samples)
  const ids = Object.keys(samples[0].expected)
  if (!samples.every((s) => isDeepStrictEqual(Object.keys(s.expected).sort(), [...ids].sort())))
    throw new SubmissionIssue('同一方法的检查用例须声明相同的判项或文件名。')
  if (method.kind === 'grader') validateControls(rules(ids), samples as Control[])
  for (const [i, sample] of samples.entries()) {
    const { prompt, inputs, expected } = sample
    const issue = '第 ' + (i + 1) + ' 个方法检查用例未通过。请核对脚本、预期和隔离环境。'
    if (method.kind === 'reference') {
      const actual = await referenceOutputs(method.script, { prompt, inputs }, signal)
      if (!isDeepStrictEqual(actual, expected)) throw new SubmissionIssue(issue)
    } else {
      const { output = '', artifacts } = sample as Control
      const check: Check = {
        label: 'test',
        purpose: 'test',
        match: 'rubric',
        prompt,
        expected: '',
        fileTask: { inputs, outputs: {}, deliverables: Object.keys(artifacts ?? {}) },
      }
      const answer = { output, artifacts, skillRead: null, durationMs: 0 }
      const actual = await probeGrader(method, check, answer, signal)
      if (actual.some(({ id, outcome }) => expected[id] !== outcome)) throw new SubmissionIssue(issue)
    }
  }
  method.seal = seal(state, method)
}

export function referenceReceipt(state: AcceptanceResourcesState, file: EvaluationFile) {
  const app = state.applications.find((a) => a.reference?.receipt === file.referenceId)
  const receipt = app?.reference
  const method = state.methods.find((m) => m.id === app?.id && m.version === app?.version)
  if (
    !receipt ||
    app?.result !== 'completed' ||
    method?.kind !== 'reference' ||
    !usableMethod(state, method) ||
    !receipt.outputFiles.includes(file.id)
  )
    return
  const files = receipt.outputFiles.map((id) => state.files.find((f) => f.id === id))
  if (
    files.every((f) => f?.referenceId === receipt.receipt) &&
    digest({ seal: method.seal, inputDigest: receipt.inputDigest, files }) === receipt.outputDigest
  )
    return receipt
}

export function checkReferenceFiles(
  space: AcceptanceSpace,
  ids: unknown,
  prompt: string,
  inputs: Record<string, string>,
) {
  const state = space.resources
  if (!state || !Array.isArray(ids)) return
  for (const id of ids) {
    const file = state.files.find((f) => f.id === id)
    if (!file?.referenceId) continue
    const receipt = referenceReceipt(state, file)
    if (
      !receipt ||
      receipt.inputDigest !== digest({ prompt, inputs }) ||
      !isDeepStrictEqual([...ids].sort(), [...receipt.outputFiles].sort())
    )
      throw new CheckIssue('请按本题的题面和输入重新运行参考实现，并提交同一次生成的整组 outputFiles。')
  }
}
