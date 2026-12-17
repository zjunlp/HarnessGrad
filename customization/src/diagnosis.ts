import { isDeepStrictEqual } from 'node:util'
import { deliveryPaths } from './file-contract.ts'
import { comparisonOutcome } from './contrast-contract.ts'
import { effectiveStatus } from './assessment-score.ts'
import { sameCheck } from './evidence-overlap.ts'
import type { Attempt, Comparison } from '../contract.ts'
import type {
  DiagnosticProbe,
  ImplementationReview,
  ImprovementHypothesis,
  ProbeContrast,
  TrialDiagnosis,
} from './diagnosis-contract.ts'
import { CheckIssue } from './trials.ts'

const phrase = { type: 'string', minLength: 1 }
const number = { type: 'integer', minimum: 1 }

export const hypothesisSchema = {
  type: 'object',
  additionalProperties: false,
  description:
    '用已观察的公开案例支撑改动假设，candidate 指依据的版本，0 为起始版本，默认当前版本。不要把推测当事实。',
  required: ['examples', 'cause', 'prediction'],
  properties: {
    candidate: { type: 'integer', minimum: 0 },
    examples: {
      type: 'array',
      items: number,
      minItems: 1,
      uniqueItems: true,
      description: '支撑假设的公开案例编号，从 1 开始。',
    },
    cause: { ...phrase, description: '观察到的问题可能由什么引起。' },
    prediction: { ...phrase, description: '此次改动预计在哪种输入上改变什么结果，怎样可以证伪。' },
  },
}
export const contrastSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['expected', 'alternative'],
  properties: {
    expected: { ...phrase, description: '用户要求依据的做法。' },
    alternative: { ...phrase, description: '看似合理、但会在该输入条件下得到不同结果的做法。' },
  },
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CheckIssue('请检查诊断参数。')
  return value as Record<string, unknown>
}
export function description(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new CheckIssue('请用非空文字说明需要核对的内容。')
  return value.trim()
}
function positive(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new CheckIssue('请使用从 1 开始的有效编号。')
  return value
}
export function contrast(value: unknown): ProbeContrast {
  const item = record(value)
  const { expected, alternative } = item
  if (
    typeof expected !== 'string' ||
    !expected.trim() ||
    typeof alternative !== 'string' ||
    !alternative.trim()
  )
    throw new CheckIssue('请用非空文字说明两种做法。')
  if (expected === alternative) throw new CheckIssue('两种做法相同，请指出会影响结果的区别。')
  return { expected, alternative }
}

// Compare only public rows in their original order. A validation row on an
// interrupted run can never become a diagnosis or a reviewer input.
export function publicResult(attempt: Attempt, row: Comparison, index: number) {
  const actual = attempt.comparisons?.[index]
  if (row.kind === 'development' && actual?.kind === 'development' && !actual.error && sameCheck(actual, row))
    return actual
}

export function hypothesis(
  value: unknown,
  selected: number,
  attempts: Attempt[],
  rows: Comparison[],
): ImprovementHypothesis | undefined {
  if (value === undefined) return
  const input = record(value)
  const candidate =
    input.candidate === undefined ? selected : input.candidate === 0 ? 0 : positive(input.candidate)
  const version = attempts[candidate - 1]
  if (candidate && !version) throw new CheckIssue('假设必须依据已试用的版本。')
  if (!Array.isArray(input.examples) || !input.examples.length)
    throw new CheckIssue('请指出支撑假设的公开案例编号。')
  const examples = input.examples.map(positive)
  for (const example of examples) {
    const row = rows[example - 1]
    if (
      !row ||
      row.kind !== 'development' ||
      !(candidate ? publicResult(version, row, example - 1)?.candidate : row.original)
    )
      throw new CheckIssue('该版本没有这项公开试用结果，请先核对案例编号并实际试用。')
  }
  return {
    candidate,
    examples: [...new Set(examples)],
    cause: description(input.cause),
    prediction: description(input.prediction),
  }
}

export function diagnosticProbe(
  args: Record<string, unknown>,
  selected: number,
  example: number,
  reviews: ImplementationReview[],
): DiagnosticProbe {
  const base = { candidate: selected, example }
  if (args.review !== undefined || args.finding !== undefined) {
    const review = positive(args.review),
      finding = positive(args.finding)
    const item = reviews.find((r) => r.id === review)?.findings[finding - 1]
    if (!item) throw new CheckIssue('未找到指定的审查记录或反例。')
    if (args.contrast !== undefined && !isDeepStrictEqual(contrast(args.contrast), item.contrast))
      throw new CheckIssue(
        '与审查记录的预测不同。沿用时只传 review 和 finding，另提预测时只传 purpose 和 contrast。',
      )
    return {
      ...base,
      review,
      finding,
      purpose: args.purpose === undefined ? item.purpose : description(args.purpose),
      contrast: item.contrast,
    }
  }
  return {
    ...base,
    purpose: description(args.purpose),
    ...(args.contrast !== undefined && { contrast: contrast(args.contrast) }),
  }
}

// Facts from the runner and grader only. For example, a nonzero exit code
// does not imply that the final answer failed or that the command caused it.
export function diagnose(rows: Comparison[], attempt?: Attempt): TrialDiagnosis[] {
  const results: TrialDiagnosis[] = []
  rows.forEach((row, i) => {
    if (row.kind !== 'development') return
    const candidate = attempt && publicResult(attempt, row, i)
    const answer = attempt ? candidate?.candidate : row.original
    const verdict = attempt ? candidate?.candidateVerdict : row.originalVerdict
    if (!answer || !verdict) return
    const observations: string[] = []
    const pair = candidate
      ? { ...row, candidate: answer, candidateVerdict: verdict, error: candidate.error ?? row.error }
      : row
    const outcome = candidate && comparisonOutcome(pair)
    let result: TrialDiagnosis['result'] =
      effectiveStatus(pair, attempt ? 'candidate' : 'original') ?? 'uncertain'
    if (!row.check.expected && !row.check.scoring && !Object.keys(row.check.fileTask?.outputs ?? {}).length)
      result = 'ungraded'
    else if (outcome === 'conflict') {
      result = 'uncertain'
      observations.push('评分依据相同却得到了不同的判定，需核对评分。')
    } else if (outcome === 'loss') result = 'regression'
    else if (outcome === 'gain') result = 'gain'
    if (row.review && row.review.status !== 'accept') observations.push('案例验题存在疑问，先核对依据。')
    if (answer.skillRead === false) observations.push('未确认组件加载或调用，可先核对触发条件。')
    if (answer.skillReads?.length) observations.push('记录到加载、读取或调用 ' + answer.skillReads.join('、'))
    for (const call of answer.executions ?? []) {
      if (call.status !== 'succeeded')
        observations.push(
          call.component + '/' + call.entry + (call.status === 'failed' ? ' 调用失败' : ' 调用结果未知'),
        )
    }
    for (const command of answer.commands ?? []) {
      if (command.exitCode !== 0)
        observations.push(
          command.command + (command.exitCode === null ? ' 未取得退出码' : ' 退出码 ' + command.exitCode),
        )
    }
    if (row.check.fileTask) {
      const missing = deliveryPaths(row.check.fileTask).filter(
        (path) => !Object.hasOwn(answer.artifacts ?? {}, path),
      )
      if (missing.length) observations.push('缺少交付文件 ' + missing.join('、'))
      if (answer.extraArtifactCount) observations.push('额外交付 ' + answer.extraArtifactCount + ' 个文件')
    }
    if (
      attempt &&
      row.original &&
      answer.output === row.original.output &&
      isDeepStrictEqual(answer.artifacts, row.original.artifacts) &&
      answer.extraArtifactCount === row.original.extraArtifactCount
    )
      observations.push('与起始版本的公开输出相同。')
    results.push({ example: i + 1, result, observations })
  })
  return results
}
