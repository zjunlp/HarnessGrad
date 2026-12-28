import { serviceTrace } from './service.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Answer, Check } from '../../contract.ts'
import { analysisTool } from '../analysis-tool.ts'
import { artifactEncoding, deliveryInventory, openCollection, submittedPaths } from '../file-contract.ts'
import { researchSecret } from '../research-privacy.ts'
import type { Criterion, Finding } from './types.ts'

type ScriptInput = {
  code: string
  check: Check
  answer: Answer
  criteria: Criterion[]
  signal: AbortSignal
}

// Only this bootstrap and a projected JSON payload enter the existing isolated
// interpreter. The evaluator receives no runtime, user credentials or peer answer.
const invoke = `
import base64, json, sys
from types import MappingProxyType, ModuleType

def decode(files):
    return {path: base64.b64decode(content, validate=True) if binary else content
            for path, (content, binary) in files.items()}

class Evaluator(ModuleType):
    def __setattr__(self, name, value):
        raise TypeError("Read-only evaluator")
    def __delattr__(self, name):
        raise TypeError("Read-only evaluator")

def load(name, source):
    # A synthetic name keeps standard library imports unambiguous and supports
    # decorators such as dataclass that look up their module in sys.modules.
    module = Evaluator("evaluators." + name)
    sys.modules[module.__name__] = module
    exec(compile(source, "<" + module.__name__ + ">", "exec"), module.__dict__)
    return module

job = json.loads(reference)
task, answer = job['task'], job['answer']
task['inputs'] = decode(task['inputs'])
answer['artifacts'] = decode(answer['artifacts'])
modules = {k: load(k, v) for k, v in sorted(job['modules'].items())}
scope = {'__name__': '__grader__', 'evaluators': MappingProxyType(modules)}
exec(compile(job['code'], '<grader>', 'exec'), scope)
results = scope['grade'](task, answer, job['params'])
if not isinstance(results, dict) or not all(isinstance(k, str) for k in results):
    raise ValueError('Expected a dictionary by criterion ID')
print(json.dumps({'findings': results}, allow_nan=False, ensure_ascii=False))
`

function payload({ check, answer, code }: ScriptInput, group: Criterion[]) {
  const { fileTask } = check
  const inputs = Object.entries(fileTask?.inputs ?? {}).map(([path, value]) => [
    path,
    [value, fileTask?.encodings?.[path] === 'base64'],
  ])
  const artifacts: [string, [string, boolean]][] = []
  for (const path of fileTask ? submittedPaths(fileTask, answer) : []) {
    const encoding = artifactEncoding(fileTask, answer, path)
    artifacts.push([path, [answer.artifacts![path], encoding === 'base64']])
  }
  const extraArtifactCount = (answer.extraArtifactCount ?? 0) + Object.keys(answer.artifacts ?? {}).length - artifacts.length
  return {
    code,
    modules: group[0].modules ?? {},
    params: group[0].params ?? {},
    task: {
      prompt: check.prompt,
      inputs: Object.fromEntries(inputs),
      criteria: group.map((c) => c.id),
    },
    answer: {
      output: answer.output,
      artifacts: Object.fromEntries(artifacts),
      extraArtifactCount,
      ...(group[0].serviceTrace && { service: serviceTrace(fileTask?.service, answer) }),
      ...(group[0].trace && {
        executions: (answer.executions ?? []).map(({ kind, status }) => ({ kind, status })),
      }),
    },
  }
}

function identity({ id, requirement, path }: Criterion) {
  return { id, requirement, ...(path && { path }), kind: 'python' as const }
}

function error(c: Criterion, reason: string): Finding {
  return { ...identity(c), outcome: 'error', status: 'uncertain', reason }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.isWellFormed() && !value.includes('\0')
}

function readFinding(criterion: Criterion, row: unknown): Finding {
  if (!record(row) || Object.keys(row).some((k) => !['status', 'reason', 'evidence', 'value'].includes(k)))
    return error(criterion, '评分脚本未按约定返回该项的字段。')
  const { status: outcome, reason, evidence, value } = row
  if (
    (outcome !== 'pass' &&
      outcome !== 'fail' &&
      outcome !== 'uncertain' &&
      outcome !== 'clarify' &&
      outcome !== 'not_applicable' &&
      outcome !== 'error') ||
    !text(reason) ||
    !text(evidence)
  )
    return error(criterion, '评分脚本缺少有效的判定、理由或证据。')
  const status = outcome === 'pass' || outcome === 'fail' ? outcome : 'uncertain'
  const metric = criterion.metric
  if (metric && status !== 'uncertain') {
    if (typeof value !== 'number' || !Number.isFinite(value))
      return error(criterion, '评分脚本未返回约定的有限数值。')
  } else if (value !== undefined) {
    return error(criterion, '评分脚本给出了未约定或未测得的数值。')
  }
  return {
    ...identity(criterion),
    status,
    outcome,
    reason,
    observation: evidence,
    ...(metric && typeof value === 'number' && { metric: { ...metric, value } }),
  }
}

async function execute(input: ScriptInput, criteria: Criterion[]): Promise<Finding[]> {
  const { signal } = input
  const failed = (reason: string) => criteria.map((c) => error(c, reason))
  signal.throwIfAborted()
  try {
    const job = payload(input, criteria)
    if (criteria[0].serviceTrace && !job.answer.service) return failed('评分脚本缺少已核对的服务记录，样例需填写 serviceCalls。')
    if (researchSecret(job)) return failed('评分脚本或输入含受保护内容，未执行。')
    const sandbox = analysisTool({
      signal,
      systemPython: true,
      strictOutput: true,
      reference: JSON.stringify(job, (_, value) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError()
        return value
      }),
      onActivity: () => {},
    })
    const report = await sandbox.execute({ code: invoke })
    signal.throwIfAborted()
    if (!record(report) || report.ok !== true || typeof report.stdout !== 'string')
      // Never propagate tracebacks, script output, or fragments of the answer.
      return failed(record(report) && text(report.error) ? report.error : '隔离评分脚本执行失败。')
    // A command-line evaluator might print its own JSON and exit successfully
    // before the adapter has returned. Require the bootstrap's result envelope.
    const response: unknown = JSON.parse(report.stdout)
    const rows = record(response) && Object.keys(response).length === 1 && response.findings
    if (!record(rows) || researchSecret(rows)) return failed('评分脚本返回了无效或受保护的内容。')
    const ids = new Set(criteria.map((c) => c.id))
    if (Object.keys(rows).some((key) => !ids.has(key))) return failed('评分脚本返回了未约定的判项。')
    return criteria.map((c) => readFinding(c, rows[c.id]))
  } catch {
    signal.throwIfAborted()
    return failed('未能完成隔离评分，请检查运行环境、脚本与返回格式。')
  }
}

// A diagnostic must present the same ordered criterion IDs as the real
// grader, without running other invocations that share the source code.
export function sameScriptGroup(first: Criterion, c: Criterion) {
  return first.script === c.script &&
    !!first.trace === !!c.trace &&
    !!first.serviceTrace === !!c.serviceTrace &&
    isDeepStrictEqual(first.modules ?? {}, c.modules ?? {}) &&
    isDeepStrictEqual(first.params ?? {}, c.params ?? {})
}

export async function runScript(input: ScriptInput): Promise<Finding[]> {
  const { criteria, signal } = input
  signal.throwIfAborted()
  if (new Set(criteria.map((c) => c.id)).size !== criteria.length)
    return criteria.map((c) => error(c, '评分脚本的判项编号重复。'))
  // A trace-enabled rule must never widen a sibling's view of the answer.
  const groups: Criterion[][] = []
  for (const c of criteria) {
    const group = groups.find(([first]) => sameScriptGroup(first, c))
    if (group) group.push(c)
    else groups.push([c])
  }
  const results = new Map<string, Finding>()
  const files = input.check.fileTask
  const inventory = files && deliveryInventory(files, input.answer)
  if (inventory?.extra === null)
    return criteria.map(c => error(c, '缺少有效的文件采集记录，无法核对脚本输入。'))
  for (const group of groups) {
    for (const c of group) {
      const missing = inventory?.missing.filter(path => c.path === path || c.requiredFiles?.includes(path))
      if (missing?.length) results.set(c.id, {
        ...identity(c), status: 'uncertain', reason: files && openCollection(files)
          ? '无法按核对路径定位脚本所需的文件，未核实本项。'
          : '缺少脚本核对所需的交付文件，未核实本项。',
        observation: missing.join('、'),
      })
    }
    // A shared script sees its complete ordered group, but cannot claim a
    // result for a sibling whose declared inputs were absent.
    if (group.every(c => results.has(c.id))) continue
    for (const item of await execute(input, group))
      if (!results.has(item.id!)) results.set(item.id!, item)
  }
  return criteria.map((c) => results.get(c.id)!)
}
