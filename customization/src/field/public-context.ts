import type { Context } from '../acceptance.ts'
import type { AcceptanceSpace } from '../acceptance-contract.ts'
import { componentInventory } from '../acceptance/requirements/index.ts'
import { deployedComponentDigest } from '../components.ts'
import { diagnosticObservations } from '../diagnostic-observations.ts'
import { digest } from '../execution.ts'
import { privateContent } from '../planner-data.ts'
import { isPublicRowAuthorized, matchesObservationAttempt, publicExecutionEvidence } from '../public-execution-evidence.ts'
import { researchSecret } from '../research-privacy.ts'
import { caseResearch, observationAssessmentsFor, publicResearch } from '../public-research.ts'
import { verifySubmission } from '../sealed-submission.ts'
import { publicTrialAnswer } from '../task-environment-context.ts'
import { publicTrialExecutions, publicTrialSubmission } from '../trial-files.ts'
import { CheckIssue } from '../trials.ts'
import { observedTools } from './observed-tools.ts'

// The author need not nominate a diagnostic for review. Include all public
// observations for the two locked versions, but never append them to the
// reviewer's evidence, judgments, repair requests, or comparison pairs.
export function developmentContext(ctx: Context, space: AcceptanceSpace) {
  const { run, environmentRoot, request, baseline } = ctx
  const rows = (run.publicObservations ?? []).flatMap((row, index) => {
    if (row.kind !== 'development' || !row.observeOnly ||
        row.revision !== (run.conversation?.revision ?? 1) ||
        (row.candidateNo !== 0 && row.candidateNo !== space.candidate)) return []
    const side = row.candidateNo ? 'candidate' as const : 'original' as const
    return [{ observation: index + 1, side, row }]
  })
  if (!rows.length) return
  function diagnostics() {
    if (!environmentRoot) return []
    const versions = componentInventory(run, space, baseline)
    return diagnosticObservations(run, ctx.records, {
      candidate: space.candidate, space, environmentRoot, baseline: versions.baseline,
    }).filter(item => item.observation && (item.side === 'original' ? versions.baseline : versions.selected))
  }
  function list() {
    const visible = rows.filter(item => isPublicRowAuthorized(run, item.row, ctx.records))
    return {
      diagnosticOnly: true,
      entries: visible.map(({ observation, side, row }) => ({
        observation, side, recorded: !!row.executionIds?.[side],
      })),
      read: '用 acceptance_state 的 publicObservation 指定 observation 核对主 Agent 试过的输入、答复和 audit 交互日志（含覆盖、拒绝与缺口）。' +
        '观察和任何事后补判仅用于发现问题，不得作为正式答卷引用。必要时独立补测。',
    }
  }
  function read(id: unknown) {
    const item = rows.find(({ observation }) => observation === id)
    const invalid = () => new CheckIssue('未找到可核实的当前版本公开观察。')
    if (!item || !environmentRoot || !isPublicRowAuthorized(run, item.row, ctx.records)) throw invalid()
    const { row, observation, side } = item
    const versions = componentInventory(run, space, baseline)
    const skills = side === 'original' ? versions.baseline : versions.selected
    const ticket = publicTrialExecutions(run).find(t => t.id === row.executionIds?.[side])
    if (!skills || !ticket || ticket.side !== side || ticket.components !== digest(skills.map(deployedComponentDigest)) ||
        run.publicObservations?.[observation - 1] !== row || row.revision !== (run.conversation?.revision ?? 1) ||
        row.candidateNo !== (side === 'original' ? 0 : space.candidate)) throw invalid()
    const { provenance, conditions, doubts } = row.check
    const context = {
      provenance, conditions, doubts,
      ...caseResearch(publicResearch(run, ctx.records), { check: row.check }),
    }
    // An interrupted worker may have sealed an answer before a verified
    // same-run recovery. Consult the bound submission before the attempt log.
    const saved = publicTrialSubmission(run, ticket)
    if (!saved && matchesObservationAttempt(run, row, ticket)) {
      const facts = {
        ...context,
        observation, side, execution: ticket.id, diagnosticOnly: true, graded: false,
        status: ticket.status, submission: 'not_submitted',
        input: { task: row.check.prompt, inputs: row.check.fileTask?.inputs },
        ...publicExecutionEvidence(run, ticket, undefined, environmentRoot),
      }
      if (privateContent(facts, request.model.apiKey) || researchSecret(facts))
        throw new CheckIssue('该观察含受保护内容，不能调阅。')
      ctx.log('独立验收调阅了公开观察 ' + observation + ' 的未完成尝试，仅供诊断。')
      return facts
    }
    if (!ticket.receipt) throw invalid()
    const answer = publicTrialAnswer(row, side)
    if (!saved || !answer || !row[side] || row[side] !== saved.submitted) throw invalid()
    try {
      verifySubmission(environmentRoot, run.projectId ?? run.id, ticket, saved.submitted)
    } catch {
      throw invalid()
    }
    const facts = {
      ...context,
      observation, side, execution: ticket.id, diagnosticOnly: true, graded: false, status: ticket.status,
      input: { ...saved.context, inputs: row.check.fileTask?.inputs },
      repeatOf: row.repeatOf, assessments: observationAssessmentsFor(run, ticket.id, ctx.records, space),
      answer: {
        output: answer.output, artifacts: answer.artifacts, collection: answer.collection,
        durationMs: answer.durationMs, timeSource: ticket.reusedFrom || ticket.status === 'reused' ? 'reused' : 'measured',
      },
      observedTools: observedTools(ticket, saved.submitted, skills, run.harness ?? 'codex'),
      ...publicExecutionEvidence(run, ticket, saved.submitted, environmentRoot),
    }
    if (privateContent(facts, request.model.apiKey) || researchSecret(facts))
      throw new CheckIssue('该观察含受保护内容，不能调阅。')
    ctx.log('独立验收调阅了公开观察 ' + observation + '，仅供诊断。')
    return facts
  }
  return { list, read, diagnostics }
}
