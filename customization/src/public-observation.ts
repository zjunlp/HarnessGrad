import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Check, FileTask, PublicObservation, Run, Skill } from '../contract.ts'
import { checkBrowserMode } from './checks.ts'
import { binary } from './evidence-overlap.ts'
import { digest } from './execution.ts'
import { checkProbeInput } from './field/probes-privacy.ts'
import { deliveryPaths } from './file-contract.ts'
import { submittedFiles } from './file-probes.ts'
import { validateFileTask } from './file-task.ts'
import { privateContent, securitySecret } from './planner-data.ts'
import { publicCase } from './public-cases.ts'
import type { Records } from './records.ts'
import { researchSecret } from './research-privacy.ts'
import { FileValidationError } from './file-validation.ts'
import { SubmissionIssue } from './planner.ts'
import { readServiceInput, ServiceValidationError } from './service-contract.ts'
import {
  isMaterialGroupRevoked,
  isPublicRowAuthorized,
  publicObservationResult,
  publicSubmissionIntact,
} from './public-execution-evidence.ts'
import { publicTrialExecutions, publicTrialSubmission } from './trial-files.ts'
import { buildSampleProvenance } from './sample-operations.ts'
import { CheckIssue, parseDirectProvenance, parseDirectStringArray } from './trials.ts'
import { scenarioCheck } from './usage-scenarios.ts'

export type Observe = (row: PublicObservation, skills: Skill[]) => Promise<void>
const keys = new Set([
  'observeOnly',
  'candidate',
  'prompt',
  'purpose',
  'inputs',
  'deliverables',
  'reply',
  'service',
  'planId',
  'provenance',
  'conditions',
  'doubts',
])

// Build only the actor contract. Never copy references, evaluator code, checks,
// attachments, a service state or a registered environment from a scored task.
function observationInput(run: Run, args: Record<string, unknown>, browser: boolean): Check {
  const { prompt, purpose = '查看实际作答', reply, inputs, deliverables } = args
  if (Object.keys(args).some(k => !keys.has(k)) || args.observeOnly !== true)
    throw new CheckIssue('只观察时仅指定版本、可选计划组和实际输入，不提供判据或审查编号。')
  if (typeof prompt !== 'string' || !prompt.trim() || !prompt.isWellFormed() ||
      typeof purpose !== 'string' || !purpose.trim())
    throw new CheckIssue('请提供完整的公开日常请求 prompt。')
  const base = run.fileTask
  if (binary(base))
    throw new CheckIssue('只观察支持普通文本、UTF-8 文件、本地模拟服务及已登记环境。二进制文件请按原试用方式核对。')
  const browserRequired = !!base?.service?.browser ||
    !!run.comparisons?.some(row => publicCase(row) && row.check.fileTask?.service?.browser)
  if ((base?.service || browserRequired) && args.service === undefined)
    throw new CheckIssue('请完整提供本次本地模拟 service，不会沿用旧状态。')
  if (inputs === undefined && base && Object.keys(base.inputs).length)
    throw new CheckIssue('请填写本次 inputs，无附件填 {}。不会自动使用首例材料。')
  if ((reply !== undefined && reply !== 'optional' && reply !== 'required' && reply !== 'forbidden') ||
      (deliverables !== undefined && (!Array.isArray(deliverables) || deliverables.some(p => typeof p !== 'string'))))
    throw new CheckIssue('请核对交付路径和正文要求。')
  const attachments = inputs === undefined ? {} : submittedFiles(inputs, Object.keys(inputs ?? {}))
  const paths = deliverables ?? (base ? deliveryPaths(base) : [])
  let fileTask: FileTask | undefined
  if (Object.keys(attachments).length || paths.length || args.service !== undefined) {
    try {
      const service = args.service === undefined ? undefined : readServiceInput(args.service)
      checkBrowserMode(service, browserRequired, browser)
      fileTask = {
        inputs: attachments, deliverables: [...paths], outputs: {},
        reply: reply ?? (deliverables === undefined ? base?.reply : undefined),
        ...(base?.actorView === 'daily' && { actorView: 'daily' }),
        ...(service && { service }),
      }
      validateFileTask(fileTask)
    } catch (error) {
      if (!(error instanceof FileValidationError || error instanceof ServiceValidationError || error instanceof SubmissionIssue))
        throw error
      throw new CheckIssue('请核对 UTF-8 输入、文件路径或模拟服务，服务中不得提供 expect。')
    }
  } else if (reply === 'forbidden') throw new CheckIssue('禁止提交正文时请指定交付文件。')
  const provenance = parseDirectProvenance(args.provenance)
  const conditions = parseDirectStringArray(args.conditions, 'conditions')
  const doubts = parseDirectStringArray(args.doubts, 'doubts')
  return scenarioCheck(run, {
    label: '公开观察（未评分）',
    prompt,
    purpose,
    match: 'rubric',
    expected: '',
    ...(fileTask && { fileTask }),
    ...(provenance && { provenance }),
    ...(conditions?.length && { conditions: [...new Set(conditions)] }),
    ...(doubts?.length && { doubts: [...new Set(doubts)] }),
  })
}

export function publicObserver(run: Run, records: Records, apiKey: string, browser: boolean, observe: Observe) {
  // Session dispatch is normally serial. Guard an explicit concurrent submission
  // before it can race a running observation or trigger a second paid request.
  const active = new Set<PublicObservation>()
  return async (args: Record<string, unknown>, candidateNo: number, skills: Skill[]) => {
    if (privateContent(args, apiKey) || securitySecret(args, apiKey) || researchSecret(args)) throw new CheckIssue('请只使用可公开的输入。')
    const check = observationInput(run, args, browser)
    checkProbeInput(run, check, { role: 'author' })
    if (isMaterialGroupRevoked(run, 'development-inputs'))
      throw new CheckIssue('研发材料组已被撤权，无法发起新的公开观察。')
    const revision = run.conversation?.revision ?? 1
    const stored = run.publicObservations ??= []
    // The collection paths can be hidden from an everyday prompt, but still
    // determine what is recovered. A purpose change alone must not rerun it.
    const identity = (c: Check) => digest([c.prompt, c.fileTask])
    const request = identity(check)
    let row = stored.find(r => r.candidateNo === candidateNo && r.revision === revision && identity(r.check) === request)
    if (row) {
      row.caseId = row.caseId ?? row.sample?.id ?? randomUUID()
      const diffs: string[] = []
      if (!isDeepStrictEqual(row.check.provenance ?? null, check.provenance ?? null)) diffs.push('provenance')
      if (!isDeepStrictEqual(row.check.conditions ?? null, check.conditions ?? null)) diffs.push('conditions')
      if (!isDeepStrictEqual(row.check.doubts ?? null, check.doubts ?? null)) diffs.push('doubts')
      if (diffs.length) {
        throw new CheckIssue(
          '已有相同输入的公开观察，但以下元信息与原记录不同：' +
            diffs.join('、') +
            '。不会默默忽略差异；如需补充新来源、适用条件或疑点，请换用新输入或改用常规试验。',
        )
      }
    }
    if (!row) {
      let planId: string | undefined
      if (args.planId !== undefined) {
        if (typeof args.planId !== 'string' || !run.trialPlan?.items.some((i) => i.id === args.planId)) {
          throw new CheckIssue('planId 须指向当前公开试用计划中的有效组编号。')
        }
        planId = args.planId
      }
      const sample = buildSampleProvenance({
        source: 'agent',
        planId,
        planVersion: planId ? run.trialPlan?.version : undefined,
        scored: false,
      })
      row = {
        caseId: sample.id,
        kind: 'development',
        source: 'agent',
        observeOnly: true,
        candidateNo,
        revision,
        check,
        ...(planId && { planId }),
        sample,
      }
      // Persist with the first execution event, before dispatch. An interrupted
      // or failed attempt still exposed the input to the development process.
      stored.push(row)
    }
    if (active.has(row)) throw new CheckIssue('同一观察正在作答，请等待执行完成。')
    active.add(row)
    try {
      const side = candidateNo ? 'candidate' : 'original'
      const prior = row.executionIds?.[side]
      await observe(row, skills)
      const execution = row.executionIds?.[side]
      const ticket = publicTrialExecutions(run).find(t => t.id === execution)
      const saved = ticket && publicTrialSubmission(run, ticket)
      if (!ticket || !saved || !isPublicRowAuthorized(run, row) ||
          !publicSubmissionIntact(run, ticket, saved.submitted, records.environmentRoot))
        throw new CheckIssue('本次未能核实已提交的公开答卷，不能据此判断任务结果。')
      const reused = prior === execution || ticket.status === 'reused' || Boolean(row.reusedExecutions?.[side])
      return publicObservationResult(run, row, ticket, reused, records.environmentRoot)
    } finally { active.delete(row) }
  }
}
