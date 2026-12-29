import type { Run } from '../../contract.ts'
import type { AcceptanceSpace, Runner } from '../acceptance-contract.ts'
import type { EvaluationDiagnostic, EvaluationMethod } from '../acceptance-resources-contract.ts'
import { sameCheck } from '../evidence-overlap.ts'
import { digest } from '../execution.ts'
import { SubmissionIssue } from '../planner.ts'
import { verifySubmission } from '../sealed-submission.ts'
import { CheckIssue } from '../trials.ts'
import { controlProgress } from './control-progress.ts'
import { currentGrading, diagnosticControls, type GradingContext } from './engine.ts'
import { probeGrader } from './library.ts'
import { readControls } from './plan.ts'
import { supplementalControls } from './file-contrasts.ts'
import type { Control } from './types.ts'

type Args = Record<string, unknown>
type Options = {
  run: Run
  space: AcceptanceSpace
  ctx: GradingContext
  gradingFor?: Runner['gradingFor']
  environmentRoot?: string
  owned: () => boolean
  unsafe: (data: unknown) => boolean
  log: (text: string) => void
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.isWellFormed()
}

function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function diagnostics({ run, space, ctx: fallback, gradingFor, owned, unsafe, log, environmentRoot }: Options) {
  const state = space.resources!
  // A method may be prepared before a candidate is selected.
  // No query against an existing answer is available during that phase.
  function selected(comparison: unknown, version: unknown, repeat?: unknown) {
    if (!index(comparison) || !text(version)) throw new CheckIssue('请指定对照编号和评分版本。')
    if (repeat !== undefined && !index(repeat)) throw new CheckIssue('请指定从 1 开始的复答序号。')
    const parent = run.comparisons?.[comparison - 1]
    const target = () => (repeat ? parent?.repetitions?.[repeat - 1] : parent)
    const row = target()
    const ctx = row && gradingFor ? { ...gradingFor(row), signal: fallback.signal } : fallback
    const side = space.candidate ? 'candidate' : 'original'
    const verdict = side === 'candidate' ? row?.candidateVerdict : row?.originalVerdict
    const verify = () => {
      ctx.signal.throwIfAborted()
      if (
        !owned() ||
        space.status !== 'running' ||
        (run.selectedAttempt !== undefined && space.candidate !== run.selectedAttempt) ||
        !parent ||
        parent !== run.comparisons?.[comparison - 1] ||
        parent.error ||
        !row ||
        row !== target() ||
        row.error ||
        (repeat &&
          (!sameCheck(parent, row) ||
            !currentGrading(parent, ctx) ||
            row.kind !== parent.kind ||
            row.executionIds?.[side] === parent.executionIds?.[side])) ||
        row.grading?.version !== version ||
        verdict?.version !== version ||
        verdict !== (side === 'candidate' ? row.candidateVerdict : row.originalVerdict) ||
        !currentGrading(row, ctx) ||
        verdict.binding?.integrity !== 'verified' ||
        !verdict.binding.executionId ||
        !row[side] ||
        unsafe([row.check, row[side].output, row[side].artifacts])
      )
        throw new CheckIssue('请先核实锁定版本、计划、答卷回执和争议状态。')
      const ticket = ctx.receipts?.find((e) => e.id === verdict.binding?.executionId)
      if (ticket?.receipt || ticket?.dependencies) {
        if (!environmentRoot) throw new CheckIssue('留存答卷的证据目录不可用。')
        try {
          verifySubmission(environmentRoot, run.projectId ?? run.id, ticket, row[side])
        } catch {
          throw new CheckIssue('留存答卷与执行证据不符。')
        }
      }
    }
    verify()
    return { comparison, version, repeat, row: row!, answer: row![side]!, binding: verdict!.binding!, verify, ctx }
  }

  async function replay(method: EvaluationMethod, args: Args) {
    const { comparison, version, repeat, row, answer, binding, verify, ctx } = selected(
      args.comparison,
      args.gradingVersion,
      args.repeat,
    )
    const outcomes = await probeGrader(method, row.check, answer, ctx.signal, args.criteria)
    verify()
    const result = outcomes.some((m) => m.outcome === 'error') ? 'error' : 'completed'
    const replay = {
      comparison,
      version,
      ...(repeat && { repeat }),
      executionId: binding.executionId!,
      answerDigest: binding.answerSha256,
      outcomes,
    }
    state.applications.push({ id: method.id, version: method.version, at: Date.now(), result, replay })
    log('已记录封存答卷的诊断结果，原判不变。')
    return { result, diagnosticOnly: true, outcomes: structuredClone(outcomes) }
  }

  async function controls(args: Args) {
    const { comparison, version, row, binding, verify, ctx } = selected(args.comparison, args.version)
    const { derivation } = args
    if (derivation !== undefined && !text(derivation)) throw new CheckIssue('请说明对照的具体依据。')
    let tests: Control[]
    let link = {}
    if ([args.changes, args.positive, args.negative, args.criterion].some(v => v !== undefined)) {
      const result = supplementalControls(row.check, args)
      tests = result.controls
      link = result.pair
    } else {
      tests = readControls(args.tests)
      if (!tests.length) throw new SubmissionIssue('请提交至少一份模拟交付。')
    }
    const request = { comparison, version, tests, ...link, ...(derivation && { derivation }) }
    // Preserve both materialized samples for verification. When an edit was
    // submitted, return only the observations, without echoing both files.
    const report = ({ tests, ...diagnostic }: EvaluationDiagnostic) => structuredClone({
      ...diagnostic, ...(args.changes === undefined && { tests }), diagnosticOnly: true,
    })
    const saved = state.diagnostics?.find(
      ({ at, status, checks, ...prior }) => status !== 'error' && digest(prior) === digest(request),
    )
    if (saved) return report(saved)
    const progress = controlProgress(state, {
      run: run.id, space: space.id, candidate: space.candidate, comparison, version, binding,
    }, verify, log)
    const checks = await diagnosticControls(row, tests, ctx, progress)
    verify()
    const missing = checks.some((c) => Object.keys(c.expected).some((id) => !Object.hasOwn(c.actual, id)))
    const diagnostic: EvaluationDiagnostic = {
      ...request,
      at: Date.now(),
      checks,
      status: missing ? 'error' : checks.some((c) => !c.passed) ? 'invalid' : 'validated',
    }
    if (unsafe(diagnostic)) throw new CheckIssue('评分检查结果含受保护内容。')
    ;(state.diagnostics ??= []).push(structuredClone(diagnostic))
    if (diagnostic.status === 'validated') progress.clear()
    log('已记录锁定评分方法的补充检查，原判不变。')
    return report(diagnostic)
  }
  return { replay, controls }
}
