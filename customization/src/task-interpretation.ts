import { hash } from 'node:crypto'
import type { Run } from '../contract.ts'
import type { Finding } from './evaluation/types.ts'
import type { AgentTool } from './session-tools.ts'
import { bindCaseRules, crossCaseInstructions, crossCaseSchema, readCrossCase, ruleApplicationsSchema, type CrossCaseRule } from './case-rules.ts'
import { digest } from './execution.ts'
import { checkOperations } from './evaluation/service.ts'
import { privateContent } from './planner-data.ts'
import { SubmissionIssue } from './planner.ts'
import { serviceInput, serviceGrading } from './service-contract.ts'
import { publicTrialExecutions, publicTrialSubmission, verifiedTrialCheck } from './trial-files.ts'
import { isPublicExecutionAuthorized, publicSubmissionIntact } from './public-execution-evidence.ts'
import type { Records } from './records.ts'
import { deliveryPaths } from './file-contract.ts'

export type InterpretationRevision = {
  version: string; at: number; reason: string; sourceVersion: string
  previous: CrossCaseRule[]; rules: CrossCaseRule[]; postObservation: boolean
}
export type ServiceRecheck = {
  execution: string; input: string; answerDigest: string
  ruleApplications: ReturnType<typeof bindCaseRules>['ruleApplications']; version: string; at: number; reason: string
  interpretation?: string; grading: ReturnType<typeof serviceGrading>; rules: CrossCaseRule[]; scope: 'current_interpretation_operations'; finding: Finding; postObservation: true
}

// Interpretation changes never alter the user's source, pinned cases or scores.
export function reviseInterpretation(run: Run, raw: unknown, reason: unknown, key: string) {
  if (typeof reason !== 'string' || !reason.trim() || privateContent([raw, reason], key))
    throw new SubmissionIssue('请说明公开的解释修订依据，不得包含凭据。')
  const rules = readCrossCase(raw, run.goal, run.reference)
  const previous = run.protocol?.crossCase ?? []
  const sourceVersion = hash('sha256', JSON.stringify([run.goal, run.reference]))
  const version = hash('sha256', JSON.stringify([sourceVersion, rules]))
  const last = run.interpretationRevisions?.at(-1)
  if (last?.version === version) return last
  const revision = { version, sourceVersion, at: Date.now(), reason, previous: structuredClone(previous), rules,
    postObservation: !!(run.comparisons?.length || run.publicObservations?.length) }
  run.protocol = { ...(run.protocol ?? { scenario: 'unknown', basis: 'inferred', information: '待核实', requirements: [] }), crossCase: rules }
  ;(run.interpretationRevisions ??= []).push(revision)
  return revision
}

export function interpretationTools(run: Run, key: string, records?: Records): AgentTool[] {
  return [{
    name: 'revise_task_interpretation',
    description: '修订对既有用户原文的解释，供后续出题使用。保留旧解释、输入与原判，不自动重判或改变既有验收建议；用户改变需求须另开任务版本。' + crossCaseInstructions,
    parameters: { type: 'object', additionalProperties: false, required: ['crossCase', 'reason'], properties: {
      crossCase: crossCaseSchema, reason: { type: 'string', minLength: 1 },
    } },
    async execute(args) {
      const revision = reviseInterpretation(run, args.crossCase, args.reason, key)
      return { revision, historicalScoresUnchanged: true, next: '需要复核既有公开服务执行时，调用 review_service_execution；新解释不自动替代原验收意见。' }
    },
  }, {
    name: 'review_service_execution',
    description: '按当前解释只读复核完整且获授权的公开执行，追加事后检查；不重跑，不覆盖原判，不增加独立样本。不能用重判补出缺失事件。仅解释中的操作要求参与本工具，文件判据须另行复核。',
    parameters: { type: 'object', additionalProperties: false, required: ['execution', 'reason', 'ruleApplications'], properties: {
      execution: { type: 'string' }, reason: { type: 'string', minLength: 1 }, ruleApplications: ruleApplicationsSchema,
    } },
    precondition(args) {
      const { execution, ruleApplications, reason } = args
      if (typeof reason !== 'string' || !reason.trim() || privateContent(args, key)) return ['invalid_reason']
      const ticket = publicTrialExecutions(run).find(e => e.id === execution)
      return [execution, ruleApplications, run.protocol?.crossCase, run.interpretationRevisions?.at(-1)?.version,
        ticket?.status, ticket?.input, ticket?.answerDigest, ticket?.receipt]
    },
    async execute(args) {
      if (typeof args.reason !== 'string' || !args.reason.trim() || privateContent(args, key))
        throw new SubmissionIssue('请说明公开复核理由。')
      const item = publicTrialExecutions(run).find(e => e.id === args.execution)
      const check = item && verifiedTrialCheck(run, item)
      const answer = item && publicTrialSubmission(run, item)?.submitted
      if (!item || !check?.fileTask?.service || !answer || !isPublicExecutionAuthorized(run, item) ||
          !publicSubmissionIntact(run, item, answer, records?.environmentRoot))
        throw new SubmissionIssue('请选择已有完整且可核实的公开服务执行。')
      const rules = run.protocol?.crossCase ?? []
      if (!rules.some(r => r.check.kind === 'operation')) throw new SubmissionIssue('当前解释没有服务操作判据。')
      const bound = bindCaseRules(rules, args.ruleApplications, { prompt: check.prompt, inputs: check.fileTask.inputs,
        paths: deliveryPaths(check.fileTask), service: serviceInput(check.fileTask.service) })
      const service = bound.service!
      const finding = checkOperations(service, answer, true)
      const version = hash('sha256', JSON.stringify([rules, service]))
      const record: ServiceRecheck = { execution: item.id, input: item.input, answerDigest: digest(answer),
        ruleApplications: structuredClone(bound.ruleApplications), version, at: Date.now(), reason: args.reason,
        interpretation: run.interpretationRevisions?.at(-1)?.version, grading: serviceGrading(service), rules: structuredClone(rules), scope: 'current_interpretation_operations', finding, postObservation: true }
      ;(run.serviceRechecks ??= []).push(record)
      return { ...record, historicalScoresUnchanged: true, independentMeasurementAdded: false }
    },
  }]
}
