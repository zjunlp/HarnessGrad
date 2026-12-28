import { randomUUID } from 'node:crypto'
import { defineTool, hook, ToolTask, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { withActivity } from './activity.ts'
import { toolAudit, type ToolAudit, type PiResult } from './planner-audit.ts'
import { hideSpill } from './planner-codemode.ts'
import { plannerCompaction } from './planner-compaction.ts'
import { privateContent } from './planner-data.ts'
import { plannerAccess, plannerRole, plannerTools, readOnlyTool, scriptedRead } from './planner-tools.ts'
import { workspaceTools } from './planner-workspace.ts'
import { failures, InvalidArguments, SessionSubmissionError, SubmissionIssue, type PlannerRequest } from './planner.ts'
import { checkToolArguments, dispatchTool, trackToolProgress } from './session-tools.ts'
import { argumentDigest } from './tool-operations.ts'
import { nativeBubblewrap } from './sandbox-launcher.ts'
import { analysisLimits } from './resource-limits.ts'
import { result } from './cooperation-review.ts'
import type { ActivityTrace } from '../contract.ts'

const workspaceLabels = new Map([
  ['work_read', '读取工作区文件'], ['work_write', '保存工作区文件'], ['work_edit', '修改工作区文件'],
  ['work_submit', '提交工作区文件'], ['work_reset', '清空会话工作区'], ['work_shell', '执行隔离终端命令'], ['run_experiment', '提交实验步骤'],
])

export async function durableTools(
  input: ReturnType<typeof plannerAccess>,
  request: PlannerRequest,
  sdk: string,
  single: boolean,
  stop: (error: unknown) => void,
  submit: () => ReturnType<typeof result> | undefined,
  enrich: (text: string) => string,
  companionTools: string[] = [],
) {
  const { signal, model, finish } = input
  const scope = plannerRole(request.tools, request.finish)
  const pi = scope ? await import(sdk) : undefined
  let launcher: string | undefined
  if (scope) try { launcher = nativeBubblewrap() } catch { /* shell refuses an unavailable launcher */ }
  const summary = plannerCompaction(request)
  const progress = single ? () => {} : trackToolProgress()
  const local = scope ? await workspaceTools(pi, { ...analysisLimits(), launcher }, request.tools, async (name, args, experiment, id) => {
    const reply = await dispatchTool(input, { kind: 'tool', id, name, args, experiment })
    progress(reply)
    const value = JSON.parse(reply.output)
    if (experiment?.action === 'begin' && value.error && value.batchId)
      progress({ ...reply, blocker: 'batch/' + value.batchId + '/' + value.state + '/' + value.nextStep })
    if (!experiment || (experiment.action === 'step' && !value.expired)) {
      const returned = experiment ? value.value : value
      summary.completed(name, returned)
      for (const tool of loadout.next(name, returned)) enabledByStep.add(tool)
    }
    return value
  }, model.apiKey) : []
  const tools = [...request.tools, ...local]
  if (tools.length !== new Set(tools.map(t => t.name)).size) throw new Error('工作区工具冲突。')
  const loadout = plannerTools(pi, tools, request.finish, input.skills())
  // Pi also dispatches the collaboration extension's tools in the root conversation.
  const registered = [...loadout.registered, ...companionTools]
  const active = new Set([...loadout.declared, ...companionTools])
  if (input.checkpoint) for (const name of loadout.next('resume', { resumeDetails: true })) active.add(name)
  const author = finish === 'finish'
  const work = author ? 'planner' : 'acceptance'
  const role = author ? 'planner' : 'reviewer'
  const scripted = new Set<string>()
  const dispatched = new Set<string>()
  const started = new Map<string, number>()
  const enabledByStep = new Set<string>()
  const flights = new Set<Promise<unknown>>()
  function audit(message: ToolAudit) {
    const trace: ActivityTrace = {
      operationId: randomUUID(), work, tool: message.name, toolFailure: message.failure, durationMs: message.durationMs,
      state: !message.failure ? 'completed' : message.failure === 'execution' ? 'failed' : 'rejected',
      loadedTools: message.loadedTools,
    }
    const reject = input.onToolRejection
    const hint = message.failure === 'unknown_tool' ? '未执行，当前会话没有该工具。' : message.hint
    if (hint && reject) withActivity(trace, () => reject(hint))
    else input.onWorkspaceActivity?.(role, hint ?? (message.name === 'tool_search'
      ? 'tool_search 检索会话工具，加载 ' + (message.loadedTools?.length ?? 0) + ' 项'
      : '完成 codemode 隔离脚本'), trace)
  }

  async function workspace(operation: typeof local[number], args: Record<string, unknown>, id: string) {
    const operationId = randomUUID()
    const start = Date.now()
    const tool = operation.name
    const label = workspaceLabels.get(tool)!
    input.onWorkspaceActivity?.(role, label, { operationId, state: 'started', work, tool })
    let state: 'rejected' | 'completed' | 'receiving' = 'rejected'
    let failed = false
    try {
      const value = await operation.execute(args, signal, id)
      const safe = privateContent(value, model.apiKey) ? { error: '请移除受保护的字段或内容。' } : value
      if (safe.state === 'waiting' && !safe.error) state = 'receiving'
      else if (!safe.error && (safe.exitCode === undefined || safe.exitCode === 0)) state = 'completed'
      return { output: JSON.stringify(safe), isError: state === 'rejected', done: false }
    } catch (error) {
      failed = true
      throw error
    } finally {
      if (!failed || !signal.aborted) {
        try {
          input.onWorkspaceActivity?.(role, state === 'receiving' ? '实验批次等待后台作业，后续步骤尚未执行' : label,
            { operationId, state, work, tool, durationMs: Math.max(0, Date.now() - start) })
        } catch (error) {
          stop(error)
          throw error
        }
      }
    }
  }

  const actions = tools.map(t => {
    const { name } = t
    const operation = local.find(item => item.name === name)
    const callable = loadout.scriptable.includes(name)
    return defineTool({
      name, description: loadout.description(name, t.description), parameters: t.parameters,
      replay: 'unsafe', deferred: active.has(name) ? undefined : true,
      executionMode: readOnlyTool(name) ? 'parallel' : 'sequential',
      callers: callable ? ['model', 'tools'] : ['model'],
      ...(callable && { structuredOutputSchema: {} }),
      async execute(raw, api) {
        const id = api.callId
        dispatched.add(id)
        if (signal.aborted || input.isDone()) return { ...result('当前操作已结束。', true), control: { terminate: true } }
        const args = raw as Record<string, unknown>
        try {
          const issue = checkToolArguments(args, model.apiKey)
          if (issue) {
            const hint = name + ' ' + issue.hint
            audit({ kind: 'audit', name, failure: issue.sensitive ? 'blocked' : 'invalid_arguments', hint })
            if (issue.sensitive) throw new Error(issue.hint)
            if (single) stop(new InvalidArguments(hint))
            else {
              const signature = argumentDigest(args)
              if (rejected.get(name) === signature) stop(new SessionSubmissionError('repeated'))
              rejected.set(name, signature)
            }
            return result(hint, true)
          }
          if (name === finish) {
            const pending = submit()
            if (pending) {
              if (pending.isError) audit({ kind: 'audit', name, failure: 'blocked', hint: pending.output[0].text })
              return pending
            }
          }
          const pending = operation ? workspace(operation, args, id) :
            dispatchTool(input, { kind: 'tool', id, name, args, scripted: scripted.has(id) })
          flights.add(pending)
          void pending.then(() => flights.delete(pending), () => flights.delete(pending))
          let interrupt: (() => void) | undefined
          const aborted = new Promise<never>((_, reject) => {
            interrupt = () => reject(signal.reason)
            if (signal.aborted) interrupt()
            else signal.addEventListener('abort', interrupt, { once: true })
          })
          const reply = await Promise.race([pending, aborted]).finally(() => signal.removeEventListener('abort', interrupt!))
          progress(reply)
          if (reply.done) return { ...result('已提交。'), control: { terminate: true } }
          const output = enrich(reply.output)
          const value = JSON.parse(output)
          summary.completed(name, value)
          if ('blocked' in reply && reply.blocked) audit({ kind: 'audit', name, failure: 'blocked', hint: value.error })
          const next = loadout.next(name, value)
          if (operation) {
            next.push(...enabledByStep)
            enabledByStep.clear()
          }
          const addTools = [...new Set(next)].filter(n => !active.has(n))
          return { ...result(output, reply.isError),
            ...(callable && !reply.isError && { structuredOutput: value }),
            ...(addTools.length && { control: { addTools } }) }
        } catch (error) {
          stop(error)
          return result('操作已中断。', true)
        }
      },
    })
  })

  const rejected = new Map<string, string>()
  let directOnly = false
  const hooks = hook(ToolTask, {
    beforeTool(call, api) {
      try {
        if (api.conversationId !== ROOT_CONVERSATION_ID) return
        if (call.parent) {
          if (!scriptedRead(call.name, call.arguments)) return { block: '脚本仅可调用本角色的只读工具。' }
          scripted.add(call.id)
        }
        started.set(call.id, Date.now())
      } catch (error) {
        stop(error)
        throw error
      }
    },
    afterTool(call, reply, api) {
      try {
        if (api.conversationId !== ROOT_CONVERSATION_ID) return
        const start = started.get(call.id)
        started.delete(call.id)
        const handled = dispatched.delete(call.id)
        scripted.delete(call.id)
        if (call.parent) return
        const companion = start !== undefined && companionTools.includes(call.name)
        if (companion && !reply.isError) {
          const text = reply.output?.find(part => part.type === 'text')?.text
          let details: unknown
          if (text) try { details = JSON.parse(text) } catch { /* plain text result */ }
          summary.completed(call.name, details)
          directOnly = false
          return
        }
        if (start !== undefined && !registered.includes(call.name)) return
        const item: PiResult = {
          toolName: call.name, isError: !!reply.isError, durationMs: start === undefined ? undefined : Date.now() - start,
          content: (reply.output ?? []).filter(part => part.type === 'text').map(part => ({ ...part })),
          details: reply.details as PiResult['details'],
        }
        const invalid = reply.diagnostics?.find(d => d.code === 'invalid_arguments')
        if (invalid) item.content = [{ type: 'text', text: invalid.message }]
        const receipt = !handled && toolAudit(item, tools, registered, active, false)
        if (single && item.isError) {
          stop(receipt && receipt.failure === 'invalid_arguments'
            ? new InvalidArguments(failures.schema + receipt.hint) : new SubmissionIssue(failures.submission))
          return
        }
        for (const name of reply.control?.addTools ?? []) active.add(name)
        if (item.isError) {
          input.onMetrics?.({ corrections: 1 })
          if (handled) return
          const signature = argumentDigest(call.arguments)
          if (rejected.get(call.name) === signature) {
            if (call.name === 'codemode' && !directOnly && receipt && receipt.hint) {
              directOnly = true
              receipt.hint += '相同脚本重复失败，下一步请直接调用工具。取得结果后可再用 codemode。'
            } else stop(new SessionSubmissionError('repeated'))
          }
          rejected.set(call.name, signature)
        } else {
          rejected.delete(call.name)
          directOnly = false
        }
        if (!receipt) return
        audit(receipt)
        // Only the invoked review tool can vouch for a safe domain error.
        // Validation diagnostics and raw exceptions still get a generic hint.
        if (companion && (reply.details as { reviewError?: boolean } | undefined)?.reviewError === true) return
        if (receipt.hint) return { ...reply, diagnostics: [], ...result(receipt.hint, true) }
        if (call.name === 'codemode') {
          hideSpill(item)
          return { ...reply, output: item.content.map(({ text }) => ({ type: 'text' as const, text })) }
        }
      } catch (error) {
        stop(error)
        throw error
      }
    },
  })
  function truncated(name: string) {
    const message = toolAudit({ toolName: name, isError: true, content: [] }, tools, registered, active, true)
    if (message) {
      try {
        audit(message)
      } catch (error) {
        stop(error)
        throw error
      }
    }
  }
  return { actions, loadout, hooks, summary, flights, truncated, directOnly: () => directOnly }
}
