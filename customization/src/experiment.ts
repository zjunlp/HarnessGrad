import { coordinate } from './coordinator.ts'
import { trials } from './trials.ts'
import type { runSession } from './planner.ts'
import type { createTask, reviewTask } from './task-review.ts'
import type { Run, Activity, Answer, Comparison, Skill, Verdict } from '../contract.ts'
import { gradeFiles, publicFiles } from './file-task.ts'
import { caseKey, stopClock, terminal, type Records } from './records.ts'
import type { Runtime } from './config.ts'
import { validateBundle } from './bundle-files.ts'
import { deliverBundle, type Reinstall } from './delivery.ts'
import { NeedsClarification, type designChecks, type grade } from './checks.ts'
import type { designTool } from './designer.ts'
import type { runActor } from './actor.ts'
import { components, resultSummary } from './decision.ts'

export type Engines = {
  designChecks: typeof designChecks
  grade: typeof grade
  designTool: typeof designTool
  session: typeof runSession
  createTask: typeof createTask
  reviewTask: typeof reviewTask
  answer: typeof runActor
  verify: Reinstall
  piAnswer?: typeof runActor
  piVerify?: Reinstall
}

function safeError(error: unknown, runtime: Runtime) {
  if (
    error instanceof Error &&
    /[\u4e00-\u9fff]/.test(error.message) &&
    !('code' in error) &&
    !error.message.includes('\n') &&
    ![runtime.planner.apiKey, runtime.actor.apiKey].some((key) => key && error.message.includes(key))
  )
    return error.message
  return '该步骤未完成，请检查模型和运行环境后重试'
}

export async function runExperiment(
  run: Run,
  previous: Run | undefined,
  runtime: Runtime,
  engines: Engines,
  records: Records,
  signal: AbortSignal,
) {
  const pi = run.harness === 'pi'
  const harnessBin = runtime.binaries?.[run.harness ?? 'codex'].get(run.harnessVersion)
  const answerWith = pi ? engines.piAnswer : engines.answer
  const verifyWith = pi ? engines.piVerify : engines.verify
  const label = pi ? 'Pi' : 'Codex'
  let closed = false
  const log = (role: Activity['role'], text: string, zip?: Uint8Array) => {
    if (closed || (signal.aborted && !terminal(run.stage))) return
    run.updatedAt = Date.now()
    if (terminal(run.stage)) {
      closed = true
      stopClock(run, run.updatedAt)
      run.resumable = run.stage === 'paused' || run.stage === 'failed'
    }
    run.activities.push({ at: run.updatedAt, role, text })
    records.put(run, zip)
  }
  const progress = (role: Activity['role']) => (text: string) => {
    if (!terminal(run.stage) && !signal.aborted) log(role, text)
  }
  const request = {
    model: runtime.planner,
    signal,
    onUsage: ({ input, output }: { input: number; output: number }) => {
      const usage = (run.usage ??= { calls: 0, input: 0, output: 0 })
      usage.calls++
      usage.input += input
      usage.output += output
    },
  }
  const prior = components(previous)
  const baseline = run.omitSkill ? prior : []
  const ask = async (c: Comparison, side: 'original' | 'candidate', skills: Skill[]) => {
    signal.throwIfAborted()
    const start = Date.now()
    // The answering process only sees the public task, never the expected answer or project notes.
    if (c[side]) return c[side]
    delete c.error
    if (!answerWith) throw new Error('答题底座尚未安装')
    const answer = await answerWith({
      files: publicFiles(c.check),
      model: runtime.actor,
      prompt: c.check.prompt,
      skills,
      harnessBin,
      signal,
      onActivity: progress(side),
    })
    signal.throwIfAborted()
    if (!c.check.fileTask && !answer.output.trim()) throw new Error('没有收到完整答复')
    const result: Answer = { ...answer, durationMs: Date.now() - start }
    c[side] = result
    if (c === run.comparisons?.[0]) run[side] = result
    log(side, '已收到「' + c.check.label + '」的回答')
    return result
  }
  const evaluate = async (c: Comparison, sides: ('candidate' | 'original')[]) => {
    signal.throwIfAborted()
    sides = sides.filter((side) => !c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'])
    if (!sides.length) return
    log(
      'reviewer',
      c.check.fileTask
        ? '核对交付文件的路径和内容'
        : c.check.match === 'exact'
          ? '按预先给出的答案逐字核对'
          : '独立评审正在核对「' + c.check.label + '」的匿名回答',
    )
    const grades = c.check.fileTask
      ? sides.map((side) => gradeFiles(c.check, c[side]!))
      : await engines.grade({
          ...request,
          check: c.check,
          outputs: sides.map((side) => c[side]!.output),
        })
    signal.throwIfAborted()
    for (const [i, side] of sides.entries()) {
      const verdict = grades[i]
      if (!verdict) throw new Error('未收到完整的检查结果')
      c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = verdict
    }
    log('reviewer', '已核对「' + c.check.label + '」')
  }
  const compare = async (c: Comparison, skills: Skill[]) => {
    const results = await Promise.allSettled([ask(c, 'original', baseline), ask(c, 'candidate', skills)])
    signal.throwIfAborted()
    const errors = results.flatMap((r, i) =>
      r.status === 'rejected' ? [(i ? '定制版' : '原版') + '试用失败。' + safeError(r.reason, runtime)] : [],
    )
    if (errors.length) {
      c.error = errors.join(' ')
      throw new Error(c.error)
    }
    await evaluate(c, ['original', 'candidate'])
  }
  const assign = (skills: Skill[]) => {
    validateBundle(skills)
    run.skills = skills
    run.skill = skills[0]
  }
  try {
    signal.throwIfAborted()
    if (!verifyWith || !answerWith) throw new Error('答题底座不可用')
    run.stage = 'planning'
    const tasks = trials(run, previous, records, engines, request, (text) => log('reviewer', text))
    const original = async (c: Comparison) => {
      await ask(c, 'original', [])
      await evaluate(c, ['original'])
    }
    const candidate = async (c: Comparison, skills: Skill[]) => {
      const result = await ask(c, 'candidate', skills)
      if (!c.check.fileTask && c.original?.output === result.output) c.candidateVerdict = c.originalVerdict
      else await evaluate(c, ['candidate'])
    }
    // A direct replay has no author and cannot silently change the combination.
    if (run.phase !== 'evaluation' && run.phase !== 'packaging') {
      if (run.reuseSkill) {
        assign(prior.filter((s) => s.name !== run.omitSkill))
        const reason = run.omitSkill
          ? '对照完整组合和移除 ' + run.omitSkill + ' 后的表现'
          : '沿用上次的插件，使用本次输入重新对照'
        log('service', reason)
        if (run.omitSkill) {
          if (!previous?.comparisons?.length) throw new Error('没有可复测的案例')
          run.comparisons = previous.comparisons.map(({ check, kind, review }, i) => ({
            kind: i === 0 ? 'ablation' : kind,
            check,
            review,
            source: 'history',
          }))
        } else {
          const first = run.comparisons?.[0] ?? (await tasks.trial())
          run.comparisons = [first]
          run.comparisons = [first, ...(await tasks.validation([first.check, ...tasks.history]))]
        }
        run.stage = 'comparing'
        run.attempts!.push({
          reason,
          changes: run.omitSkill ? ['移除 ' + run.omitSkill] : [],
          skills: run.skills!,
        })
        run.selectedAttempt = 1
        run.phase = 'evaluation'
        log('service', '已锁定对照组合及案例')
      } else {
        log('planner', '主 Agent 正在分析需求并选择下一步')
        run.comparisons = await coordinate({
          run,
          previous,
          engines,
          request,
          records,
          codexBin: runtime.binaries?.codex.values().next().value,
          tasks,
          original,
          candidate,
          log: (text) => log('planner', text),
          deadline: runtime.timeoutMs ? (run.resumedAt ?? run.createdAt) + runtime.timeoutMs : undefined,
        })
      }
    }
    signal.throwIfAborted()
    if (!run.comparisons?.length) throw new Error('未找到本次锁定的验收案例')
    delete run.reservedChecks
    if (!run.omitSkill) {
      const prompts = new Set(run.comparisons.map((c) => caseKey(c.check.prompt, c.check.fileTask)))
      for (const check of tasks.history) {
        if (prompts.has(caseKey(check.prompt, check.fileTask))) continue
        run.comparisons.push({ kind: 'regression', source: 'history', check })
      }
    }
    run.stage = 'validating'
    run.phase = 'evaluation'
    log('service', '已锁定方案，独立核对剩余案例')
    for (const c of run.comparisons) {
      if (c.originalVerdict && (!run.skills || c.candidateVerdict)) continue
      log(
        'reviewer',
        (c.kind === 'regression' ? '复测之前的试用案例' : '执行独立核对') + '，结果不交给编写插件的 Agent',
      )
      if (run.skills) await compare(c, run.skills)
      else await original(c)
    }
    if (run.reuseSkill && run.attempts?.[0]) {
      const dev = run.comparisons[0]
      Object.assign(run.attempts[0], { answer: dev.candidate, verdict: dev.candidateVerdict })
    }
    if (!run.skills) {
      const passed = run.comparisons.every((c) => c.originalVerdict?.status === 'pass')
      const disputed = run.comparisons.some(
        (c) => c.review && c.review.status !== 'accept' && c.review.status !== 'overlap',
      )
      const ok =
        passed &&
        !disputed &&
        run.comparisons.some(
          (c) => c.kind === 'validation' && c.source !== 'history' && c.review?.status !== 'overlap',
        )
      run.decision = ok ? 'keep' : 'review'
      run.conclusion = disputed
        ? '已按指定输入试用原版，请核对验题意见。'
        : ok
          ? '原版通过本次检查，建议保留原版。'
          : passed
            ? '原版通过已有任务，仍需用新任务确认。'
            : '本轮未改动原版，仍有未满足的要求。请查看实际结果。'
      run.stage = 'unchanged'
      log('service', run.conclusion)
      return
    }
    const summary = resultSummary(run.comparisons)
    run.limitations = summary.limitations
    run.stage = 'packaging'
    run.phase = 'packaging'
    log('service', '从 ZIP 重装全部组件，核对 ' + label + ' 版本和启用位置')
    const archive = await deliverBundle(run.skills!, run.harnessVersion, signal, verifyWith, {
      harness: run.harness,
      ...summary,
      harnessBin,
    })
    signal.throwIfAborted()
    run.decision = summary.decision
    run.conclusion = summary.conclusion
    run.stage = 'ready'
    run.downloadUrl = '/api/preview/runs/' + run.id + '/download'
    run.restored = true
    log('service', '重装检查通过，已保存本次对照与交付包', archive)
  } catch (error) {
    if (!signal.aborted && error instanceof NeedsClarification) {
      run.stage = 'waiting'
      run.question = error.message
      run.decision = 'clarify'
      log('planner', run.question)
      return
    }
    const timedOut = signal.aborted && signal.reason?.name === 'TimeoutError'
    const paused = signal.aborted && signal.reason?.name === 'PauseError'
    run.stage = paused ? 'paused' : signal.aborted && !timedOut ? 'cancelled' : 'failed'
    if (timedOut) run.error = '已达到本次定制的总时限，已保留完成的步骤。'
    if (!signal.aborted) run.error = safeError(error, runtime)
    delete run.downloadUrl
    delete run.restored
    delete run.decision
    delete run.conclusion
    log(
      'service',
      paused ? '已暂停，继续时接着处理未完成的步骤' : run.error || '本次定制已停止，已保留完成的步骤',
    )
  }
}
