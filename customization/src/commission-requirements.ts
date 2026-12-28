import { isDeepStrictEqual } from 'node:util'
import type { EvaluationProtocol, Run } from '../contract.ts'
import { measurementSchema, readMeasurements } from './case-obligations.ts'
import { efficiencySchema, readEfficiency } from './decision-efficiency.ts'
import { requirementMessage } from './conversation.ts'
import { privateContent } from './planner-data.ts'
import { SubmissionIssue, type AgentTool } from './planner.ts'
import { protocolSchema, readRequirements } from './protocol.ts'
import { startEffect } from './tool-operations.ts'

export type Interpretation = {
  version: number
  at: number
  revision: number
  reason?: string
  requirements?: EvaluationProtocol['requirements']
  measurements?: ReturnType<typeof readMeasurements>
  efficiency?: ReturnType<typeof readEfficiency>
}

const requirement = protocolSchema.properties.requirements.items
const text = { type: 'string', minLength: 1 }
const sections = ['requirements', 'measurements', 'efficiency'] as const

// A correction replaces only the named sections of the agent's reading.
// Never change a user task, an executed check or its scoring instructions.
export function recordRequirements(run: Run, key: string, rootRevoked: () => boolean): AgentTool {
  return {
    name: 'record_requirements',
    description: '按需记录或更正对委托的理解。原话优先，注明适用范围、例外和不确定性。仅替换提交的栏目，清空用 []。更正请说明 reason。只影响此后出题和核对，不改变已有任务、评分或用户指定的判据。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        requirements: {
          type: 'array',
          items: { ...requirement, properties: {
            ...requirement.properties,
            messageId: { ...text, description: '引用已送达的补充来信时指定编号，source 填 goal。' },
          } },
        },
        measurements: measurementSchema,
        efficiency: efficiencySchema,
        reason: { ...text, description: '相较上次的更正及其依据。' },
      },
    },
    async execute(args) {
      if (rootRevoked() || run.conversation?.closingCutoffSequence !== undefined)
        throw new SubmissionIssue('当前委托已停止接收要求解释。')
      if (privateContent(args, key)) throw new SubmissionIssue('要求解释不能包含私密凭证。')
      const previous = run.interpretation
      const requirements = args.requirements === undefined ? previous?.requirements :
        readRequirements(args.requirements, run.goal, run.reference, id => requirementMessage(run, id))
      const measurements = args.measurements === undefined ? previous?.measurements : readMeasurements(run, args.measurements)
      const efficiency = args.efficiency === undefined ? previous?.efficiency : readEfficiency(run, args.efficiency)
      const next: Interpretation = {
        version: (previous?.version ?? 0) + 1, at: Date.now(), revision: run.conversation?.revision ?? 1,
        ...(requirements?.length && { requirements }), ...(measurements && { measurements }), ...(efficiency && { efficiency }),
      }
      const changed = sections.filter(field => !isDeepStrictEqual(previous?.[field], next[field]))
      if (!sections.some(field => args[field] !== undefined) || !previous && !changed.length)
        throw new SubmissionIssue('请提交委托解释、数量或效率要求。')
      if (!changed.length) return { interpretation: previous }
      const corrected = changed.some(field => previous?.[field])
      const reason = typeof args.reason === 'string' && args.reason.trim()
      if (!reason && (corrected || args.reason !== undefined)) throw new SubmissionIssue('请用 reason 说明为什么更正理解。')
      if (reason) next.reason = reason
      startEffect()
      if (previous) (run.interpretationHistory ??= []).push(previous)
      run.interpretation = next
      if (run.protocol && (next.requirements || args.requirements !== undefined))
        run.protocol = { ...run.protocol, requirements: next.requirements ?? [], interpretationVersion: next.version }
      return { interpretation: next }
    },
  }
}
