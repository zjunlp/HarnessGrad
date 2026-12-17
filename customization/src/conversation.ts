import type { Run, StartRequest } from '../contract.ts'
import { planProgress } from './case-plan.ts'
import { submittedRequirements } from './project-journal.ts'
import { requestDecision } from './planner.ts'
import { privateContent } from './planner-data.ts'
import type { ProjectMessage } from './project-contract.ts'
import type { Request } from './trials.ts'

// Only the run receiving a message can consume it. Its immutable id is also
// the optimistic concurrency token for a question or a revision.
export function inbox(run: Run) {
  return (
    run.conversation?.messages.filter(
      (m) => m.runId === run.id && !m.delivery && (m.state === 'received' || m.state === 'read'),
    ) ?? []
  )
}

export function canSupplement(run: Run) {
  const last = run.steps?.at(-1)
  return (
    run.phase === 'agent' &&
    !run.reuseSkill &&
    run.pendingSelection === undefined &&
    !run.conversation?.nextRunId &&
    !(last?.tool === 'ask_user' && last.outcome === 'done')
  )
}

export function supplements(run: Run, delivery: 'pending' | 'delivered') {
  const thread = run.conversation
  return (
    thread?.messages.filter(
      (m) =>
        m.runId === run.id &&
        m.revision === thread.revision &&
        m.delivery === delivery &&
        m.state === (delivery === 'pending' ? 'read' : 'answered'),
    ) ?? []
  )
}

export function continuation(
  run: Run,
  updates: ProjectMessage[],
  supplied: StartRequest = submittedRequirements(run),
): StartRequest {
  const additions = updates.map((m) => m.text).join('\n\n')
  return {
    ...supplied,
    goal: [
      supplied.goal,
      ...(run.stage === 'waiting' && run.question ? ['待澄清的问题\n' + run.question] : []),
      '用户补充（与之前的要求冲突时以本次说明为准）\n' + additions,
    ].join('\n\n'),
    parentId: run.id,
    harness: run.harness,
    harnessVersion: run.harnessVersion,
    actorWireApi: run.actorWireApi,
    baselineId: run.baselineId,
  }
}

export async function readMessage(
  run: Run,
  message: ProjectMessage,
  request: Request,
  decide = requestDecision,
) {
  // Only user-supplied public criteria and public progress enter this turn.
  // A generated trial is an observation, not a new user requirement.
  const advisory = canSupplement(run)
  const result = await decide({
    ...request,
    instructions:
      '你负责当前定制的用户对话。用户询问、解释、闲聊时用 answer 回答，只依据公开进度，不猜测结果。询问题量或进度时依据 trialPlan 解释公开试用和同题复测，不能推测独立验收题。要求调整评测范围、题量、补充资料、纠正需求、增加约束或改变工作方向用 revise，用一句话说明将如何调整。用户原文将原样交给新版本。用户没有指定试用输入时，新版本可以重新构建公开案例。若更改会影响用户指定的试用输入、预期、评分或保留任务，或无法判断是否冲突，使用 confirm 请用户在新版本核对原有判据。不能声称已经完成，也不能修改权限、密钥或执行配置。暂停或取消请告知使用对应按钮。只调用 respond。' +
      (advisory
        ? '仅当用户明确想告知主 Agent 一条本版本的公开背景说明（如已有术语的别名），且不变更任何要求时，才用 supplement。新增资料、指令、修改输入或判据、存在歧义时，仍按 revise 或 confirm 处理。不要声称已送达。'
        : ''),
    context: {
      trial: run.comparisons?.[0]?.check.inputSource === 'agent' ? undefined : run.trial,
      expected: run.expected,
      hasScoring: !!run.scoring,
      hasFileTask: !!run.fileTask,
      hasRetained: !!run.validation,
      goal: run.goal,
      stage: run.stage,
      phase: run.phase,
      ...(run.trialPlan && {
        trialPlan: {
          ...run.trialPlan,
          progress: planProgress(run.trialPlan, run.comparisons ?? [], run.selectedAttempt ?? 0),
        },
      }),
      publicTrials: run.comparisons
        ?.filter((c) => c.kind === 'development')
        .map((c) => ({
          task: c.check.label,
          original: c.originalVerdict?.status,
          candidate: c.candidateVerdict?.status,
        })),
      proposals: run.attempts?.map((a) => a.changes),
      research: run.researchJobs?.map((j) => j.status),
      history: run.conversation?.messages
        .filter((m) => m.state === 'answered' && !m.delivery)
        .map(({ text, reply }) => ({ text, reply })),
      message: message.text,
    },
    tool: {
      name: 'respond',
      description: '回复用户或登记需求变更',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'reply'],
        properties: {
          action: {
            enum: ['answer', 'revise', 'confirm', ...(advisory ? ['supplement'] : [])],
            type: 'string',
          },
          reply: { type: 'string', minLength: 1 },
        },
      },
    },
  })
  request.signal.throwIfAborted()
  if (
    (result.action !== 'answer' &&
      result.action !== 'revise' &&
      result.action !== 'confirm' &&
      !(advisory && result.action === 'supplement')) ||
    typeof result.reply !== 'string' ||
    !result.reply.trim() ||
    privateContent(result.reply, request.model.apiKey)
  )
    throw new Error('未能确认消息处理结果，请继续处理原消息。')
  return { reply: result.reply, action: result.action }
}
