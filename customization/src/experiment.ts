import { currentActivity, observe, withActivity, type Progress } from './activity.ts'
import { componentChanges } from './contrast.ts'
import { replayReport } from './contrast-repeats.ts'
import { preparation, verifyAcceptance } from './acceptance.ts'
import { assessCoverage } from './evidence.ts'
import { coordinate } from './coordinator.ts'
import { trials } from './trials.ts'
import type { runSession } from './planner.ts'
import type { createTask, reviewTask } from './task-review.ts'
import type { Run, Activity, Answer, Comparison, Skill, Verdict } from '../contract.ts'
import { gradeFiles, publicFiles } from './file-task.ts'
import { caseKey, stopClock, terminal, type Records } from './records.ts'
import type { Runtime } from './config.ts'
import { deliverBundle, type Reinstall } from './delivery.ts'
import { publicResult } from './diagnosis.ts'
import { NeedsClarification, type designChecks, type grade } from './checks.ts'
import type { designTool } from './designer.ts'
import type { runActor } from './actor.ts'
import { requestRevision } from './review-round.ts'
import { withoutComponent, validateComponents } from './components.ts'
import { components, originalSummary, resultSummary } from './decision.ts'

export type Engines = {
  discoveryTransport?: typeof import('./discovery-http.ts').discoveryTransport
  planEvidence?: typeof import('./evidence.ts').planEvidence
  designChecks: typeof designChecks
  grade: typeof grade
  designTool: typeof designTool
  session: typeof runSession
  acceptanceSession?: typeof runSession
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

// The actor still runs for each combination. Reuse only the text judgment,
// leaving duration, component use and execution evidence on the new answer.
function publicVerdict(run: Run, row: Comparison, output: string) {
  if (row.kind !== 'development' || row.check.fileTask || row.error) return
  if (!row.check.expected.trim() || !output.trim()) return
  const index = run.comparisons?.indexOf(row) ?? -1
  if (index < 0) return
  let result: { candidate: number; verdict: Verdict } | undefined
  for (const [i, attempt] of (run.attempts ?? []).entries()) {
    const prior = publicResult(attempt, row, index)
    if (!prior || prior.error || prior.candidate?.output !== output) continue
    const verdict = prior.candidateVerdict
    if ((verdict?.status !== 'pass' && verdict?.status !== 'fail') || !verdict.reason?.trim()) continue
    // Conflicting legacy records require a fresh review.
    if (result && result.verdict.status !== verdict.status) return
    result ??= { candidate: i + 1, verdict }
  }
  return result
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
  const log = (
    role: Activity['role'],
    text: string,
    { zip, model, trace }: { zip?: Uint8Array; model?: Activity['model']; trace?: Activity['trace'] } = {},
  ) => {
    if (closed || (signal.aborted && !terminal(run.stage))) return
    run.updatedAt = Date.now()
    if (terminal(run.stage)) {
      closed = true
      stopClock(run, run.updatedAt)
      run.resumable = run.stage === 'paused' || run.stage === 'failed'
    }
    run.activities.push({
      at: run.updatedAt,
      role,
      text,
      ...(model && { model }),
      trace: {
        stage: run.stage,
        round: (run.rounds?.length ?? 0) + 1,
        ...(run.phase === 'packaging' && { work: 'delivery' }),
        ...currentActivity(),
        ...trace,
      },
    })
    records.put(run, zip)
  }
  const progress =
    (role: Activity['role']): Progress =>
    (text, trace) => {
      if (!terminal(run.stage) && !signal.aborted) log(role, text, { trace })
    }
  const request = {
    model: runtime.planner,
    signal,
    onUsage: ({ input, output }: { input: number; output: number }) => {
      const usage = (run.usage ??= { calls: 0, input: 0, output: 0 })
      const work = currentActivity()?.work ?? 'planner'
      const totals = (run.usageByWork ??= {})
      const part = (totals[work] ??= { calls: 0, input: 0, output: 0 })
      for (const item of [usage, part]) {
        item.calls++
        item.input += input
        item.output += output
      }
    },
  }
  const prior = components(previous)
  const contrast = !!(run.variant || run.omitSkill)
  const baseline = contrast ? prior : components(run.baselineId ? records.get(run.baselineId) : undefined)
  const target = (c: Comparison) => {
    // The coordinator may copy a public comparison, keeping its check.
    const index = run.comparisons?.findIndex((row) => row === c || row.check === c.check) ?? -1
    return {
      ...(index >= 0 && { caseNo: index + 1 }),
      candidate: run.selectedAttempt ?? 0,
    }
  }
  const ask = async (c: Comparison, side: 'original' | 'candidate', skills: Skill[]) => {
    signal.throwIfAborted()
    const start = Date.now()
    // The answering process only sees the public task, never the expected answer or project notes.
    if (c[side]) {
      log(side, '继续使用已保存的答卷', { trace: { work: 'answer', ...target(c), state: 'resumed' } })
      return c[side]
    }
    delete c.error
    if (!answerWith) throw new Error('答题底座尚未安装')
    return observe(
      progress(side),
      { work: 'answer', ...target(c) },
      c.kind === 'validation' ? '执行独立验收用例' : '执行用例',
      async () => {
        const span = currentActivity()!
        const answer = await answerWith({
          files: publicFiles(c.check),
          model: runtime.actor,
          prompt: c.check.prompt,
          skills,
          harnessBin,
          signal,
          onActivity: (text, request) =>
            progress(side)(text, {
              ...span,
              ...(request?.operationId && { parentId: span.operationId }),
              ...request,
            }),
        })
        signal.throwIfAborted()
        if (!c.check.fileTask && !answer.output.trim()) throw new Error('没有收到完整答复')
        const result: Answer = { ...answer, durationMs: Date.now() - start }
        c[side] = result
        if (c === run.comparisons?.[0]) run[side] = result
        log(side, c.kind === 'validation' ? '已收到验收任务的回答' : '已收到「' + c.check.label + '」的回答')
        return result
      },
    )
  }
  const evaluate = async (c: Comparison, sides: ('candidate' | 'original')[]) => {
    signal.throwIfAborted()
    sides = sides.filter((side) => !c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'])
    if (!sides.length) return
    if (run.policy === 'trial' && !c.check.expected && !c.check.fileTask) {
      for (const side of sides)
        c[side === 'candidate' ? 'candidateVerdict' : 'originalVerdict'] = {
          status: 'uncertain',
          reason: '未提供判据，仅展示实际输出。',
        }
      log('reviewer', '仅展示实际输出，跳过评分')
      return
    }
    await observe(
      progress('reviewer'),
      { work: 'grading', ...target(c) },
      c.check.fileTask
        ? '核对交付文件的路径和内容'
        : c.check.match === 'exact'
          ? '按预先给出的答案逐字核对'
          : c.kind === 'validation'
            ? '独立评审正在核对匿名答卷'
            : '独立评审正在核对「' + c.check.label + '」的匿名回答',
      async () => {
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
        log('reviewer', c.kind === 'validation' ? '已核对验收答卷' : '已核对「' + c.check.label + '」')
      },
    )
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
    validateComponents(skills, run.harness)
    run.skills = skills
    run.skill = skills[0]
  }
  try {
    signal.throwIfAborted()
    if (!verifyWith || !answerWith) throw new Error('答题底座不可用')
    if (run.baselineId && !baseline.length) throw new Error('起始版本已不可用')
    if (baseline.length) validateComponents(baseline, run.harness)
    for (const job of run.researchJobs ?? [])
      if (job.status === 'running') {
        job.status = 'cancelled'
        job.endedAt = Date.now()
      }
    run.stage = 'planning'
    const tasks = trials(run, previous, records, engines, request, progress('reviewer'))
    const original = async (c: Comparison) => {
      await ask(c, 'original', baseline)
      await evaluate(c, ['original'])
    }
    const candidate = async (c: Comparison, skills: Skill[]) => {
      const result = await ask(c, 'candidate', skills)
      if (!c.check.fileTask && c.original?.output === result.output) {
        c.candidateVerdict = c.originalVerdict
        log('reviewer', '与起始版答卷相同，沿用核对结果。', {
          trace: { ...target(c), work: 'grading', reusedFrom: 0 },
        })
        return
      }
      const prior = publicVerdict(run, c, result.output)
      if (!prior) return evaluate(c, ['candidate'])
      c.candidateVerdict = { ...prior.verdict }
      log('reviewer', '同一公开案例的回答与候选 ' + prior.candidate + ' 完全一致，沿用该次核对结果。', {
        trace: { ...target(c), work: 'grading', reusedFrom: prior.candidate },
      })
    }
    const deadline = run.deadlineAt
    const acceptance =
      !contrast && (run.policy ?? 'independent') === 'independent' && engines.acceptanceSession
        ? {
            run,
            session: engines.acceptanceSession,
            readOriginal: (catalogId: string) => records.savedComponent(run.id, catalogId),
            deadline,
            request,
            baseline,
            codexBin: runtime.binaries?.codex.values().next().value,
            log: progress('reviewer'),
          }
        : undefined
    for (;;) {
      // A direct replay has no author and cannot silently change the combination.
      if (run.phase !== 'evaluation' && run.phase !== 'packaging') {
        if (run.reuseSkill) {
          if (run.variant && !run.skills?.length) throw new Error('缺少已锁定的组件版本')
          assign(
            run.skills ??
              (run.omitSkill
                ? withoutComponent(prior, run.omitSkill, run.harness, run.pruneUnusedTools)
                : prior),
          )
          const reason = contrast
            ? '使用相同的底座和案例对照组件调整前后的表现'
            : '沿用上次的插件，使用本次输入重新对照'
          log('service', reason)
          if (contrast) {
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
            if (acceptance && run.validation) await preparation(acceptance).beforeChecks()
            run.comparisons = [first, ...(await tasks.validation([first.check, ...tasks.history]))]
          }
          run.stage = 'comparing'
          run.attempts!.push({
            reason,
            changes: componentChanges(prior, run.skills!).map(
              (change) => (change.action === 'remove' ? '移除 ' : '替换 ') + change.name,
            ),
            skills: run.skills!,
          })
          run.selectedAttempt = 1
          run.phase = 'evaluation'
          log('service', '已锁定对照组合及案例')
        } else {
          log('planner', '主 Agent 正在分析需求并选择下一步')
          const helper = acceptance ? preparation(acceptance) : undefined
          try {
            run.comparisons = await withActivity({ work: 'planner' }, () =>
              coordinate({
                acceptanceTools: helper?.tools,
                beforeChecks: helper?.beforeChecks,
                run,
                previous,
                engines,
                request,
                records,
                codexBin: runtime.binaries?.codex.values().next().value,
                tasks,
                original,
                candidate,
                log: (text, model) => log('planner', text, { model }),
                deadline,
              }),
            )
          } finally {
            await helper?.close()
          }
        }
      }
      signal.throwIfAborted()
      if (!run.comparisons?.length) throw new Error('未找到本次锁定的验收案例')
      delete run.reservedChecks
      if (!contrast) {
        const prompts = new Set(run.comparisons.map((c) => caseKey(c.check.prompt, c.check.fileTask)))
        for (const check of tasks.history) {
          if (prompts.has(caseKey(check.prompt, check.fileTask))) continue
          run.comparisons.push({ kind: 'regression', source: 'history', check })
        }
      }
      if (run.phase === 'packaging') break
      run.stage = 'validating'
      run.phase = 'evaluation'
      log('service', run.policy === 'trial' ? '已锁定试用结果' : '已锁定方案，核对剩余案例')
      for (const c of run.comparisons) {
        if (c.originalVerdict && (!run.skills || c.candidateVerdict)) continue
        log(
          'reviewer',
          (c.kind === 'regression' ? '复测之前的试用案例' : '执行独立核对') + '，结果不交给编写插件的 Agent',
        )
        if (run.skills) await compare(c, run.skills)
        else await original(c)
      }
      if (acceptance) {
        await verifyAcceptance(acceptance, {
          checkIndependent: tasks.checkIndependent,
          execute: (c) => (run.skills ? compare(c, run.skills) : original(c)),
        })
        signal.throwIfAborted()
      }
      if (!requestRevision(run)) break
      log('planner', run.rounds!.at(-1)!.feedback + '主 Agent 正在结合公开案例重新判断。')
    }
    if (run.reuseSkill && run.attempts?.[0]) {
      if (contrast)
        run.contrasts = [{ candidate: 1, report: replayReport(run, prior, records.replayHistory(run)) }]
      const dev = run.comparisons[0]
      Object.assign(run.attempts[0], { answer: dev.candidate, verdict: dev.candidateVerdict })
    }
    if (!acceptance) run.coverage = assessCoverage(run)
    if (!run.skills) {
      const summary = originalSummary(run.comparisons, run.policy, run.coverage)
      run.decision = summary.decision
      run.limitations = summary.limitations
      run.conclusion = summary.conclusion
      run.stage = 'unchanged'
      log('service', run.conclusion)
      return
    }
    const summary = resultSummary(run.comparisons, run.policy, run.coverage)
    run.limitations = summary.limitations
    run.stage = 'packaging'
    run.phase = 'packaging'
    const samples = run.comparisons.filter(
      (c) => (c.kind === 'development' || c.kind === 'ablation') && c.candidateVerdict?.status === 'pass',
    )
    const delivery = (run.delivery ??= {})
    // An interrupted check may have an answer already. Never reuse a failed check.
    if (delivery.smoke === 'fail' || delivery.smoke === 'uncertain') delete delivery.trial
    delete delivery.install
    delete delivery.remove
    delete delivery.smoke
    const archive = await observe(
      progress('service'),
      { work: 'delivery', candidate: run.selectedAttempt },
      '从 ZIP 重装全部组件，核对 ' + label + ' 版本和启用位置',
      () =>
        deliverBundle(run.skills!, run.harnessVersion, signal, verifyWith, {
          harness: run.harness,
          policy: run.policy,
          smoke: samples.length
            ? async (restored) => {
                const trials = (delivery.trials ??= delivery.trial ? [delivery.trial] : [])
                for (const [i, sample] of samples.entries()) {
                  if (trials[i]?.candidateVerdict?.status === 'pass') continue
                  if (trials[i]?.candidateVerdict) trials.splice(i)
                  const trial = (trials[i] ??= {
                    kind: 'development',
                    source: sample.source,
                    check: sample.check,
                  })
                  delivery.trial = trials[0]
                  log(
                    'service',
                    '重装后复测试用案例 ' + (i + 1) + '/' + samples.length + '「' + sample.check.label + '」',
                  )
                  await ask(trial, 'candidate', restored)
                  await evaluate(trial, ['candidate'])
                  if (trial.candidateVerdict!.status !== 'pass') return trial.candidateVerdict!
                }
                return trials.at(-1)!.candidateVerdict!
              }
            : undefined,
          onCheck(step, status) {
            delivery[step] = status
            const name = { install: '安装识别', smoke: '重装试用', remove: '卸载核对' }[step]
            log('service', name + { pass: '通过', fail: '失败', uncertain: '未确认' }[status])
          },
          ...summary,
          harnessBin,
        }),
    )
    signal.throwIfAborted()
    run.decision = summary.decision
    run.conclusion = summary.conclusion
    run.stage = 'ready'
    run.downloadUrl = '/api/customization/runs/' + run.id + '/download'
    run.restored = true
    log('service', '重装检查通过，已保存本次对照与交付包', { zip: archive })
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
    if (timedOut) {
      const limit =
        run.deadlineAt != null && run.resumedAt != null
          ? ' ' + (run.deadlineAt - run.resumedAt) / 1000 + ' 秒'
          : ''
      run.error = '本次执行已达到服务端设置的' + limit + '时限。已保留进度，继续运行时重新计时。'
    }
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
