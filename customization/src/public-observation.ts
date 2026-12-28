import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Check, PublicObservation, Run, Skill } from '../contract.ts'
import { digest } from './execution.ts'
import { effectiveFileTask } from './file-contract.ts'
import type { prepareProbe } from './prepare-probe.ts'
import type { Records } from './records.ts'
import {
  isMaterialGroupRevoked,
  isPublicRowAuthorized,
  publicObservationResult,
  publicSubmissionIntact,
} from './public-execution-evidence.ts'
import { matchesObservationSample, publicTrialExecutions, publicTrialSubmission } from './trial-files.ts'
import { buildSampleProvenance } from './sample-operations.ts'
import { CheckIssue } from './trials.ts'
import { startEffect } from './tool-operations.ts'

export type Observe = (row: PublicObservation, skills: Skill[]) => Promise<void>
type Prepared = Exclude<Awaited<ReturnType<typeof prepareProbe>>, { mode: 'delegated' }>

export function publicObserver(run: Run, records: Records, observe: Observe) {
  // Session dispatch is normally serial. Guard an explicit concurrent submission
  // before it can race a running observation or trigger a second paid request.
  const active = new Set<PublicObservation>()
  return async ({ raw: args, preview }: Prepared, candidateNo: number, skills: Skill[]) => {
    if (!preview.observeOnly || preview.kind !== 'development' || preview.source !== 'agent')
      throw new CheckIssue('这里只能登记未评分的公开观察。')
    if (args.candidate !== undefined && args.candidate !== candidateNo)
      throw new CheckIssue('指定的候选版本与本次观察对象不符。')
    const { check } = preview
    if (isMaterialGroupRevoked(run, 'development-inputs', records))
      throw new CheckIssue('研发材料组已被撤权，无法发起新的公开观察。')
    const revision = run.conversation?.revision ?? 1
    const stored = run.publicObservations ?? []
    // The collection paths can be hidden from an everyday prompt, but still
    // determine what is recovered. A purpose change alone must not rerun it.
    const identity = (c: Check) => digest([c.prompt, effectiveFileTask(c.fileTask)])
    const request = identity(check)
    const matches = stored.filter(r => !r.repeatOf && r.candidateNo === candidateNo && r.revision === revision && identity(r.check) === request)
    if (matches.length > 1) throw new CheckIssue('已有多条匹配的观察，请先核对原执行编号。')
    let row = matches[0]
    if (row) {
      if (!matchesObservationSample(row) || !isPublicRowAuthorized(run, row, records))
        throw new CheckIssue('原观察的样本或授权无法核实。')
      const diffs: string[] = []
      if (!isDeepStrictEqual(row.check.trialMaterials, check.trialMaterials)) diffs.push('trialMaterials')
      if (!isDeepStrictEqual(row.check.provenance ?? null, check.provenance ?? null)) diffs.push('provenance')
      if (!isDeepStrictEqual(row.check.conditions ?? null, check.conditions ?? null)) diffs.push('conditions')
      if (!isDeepStrictEqual(row.check.doubts ?? null, check.doubts ?? null)) diffs.push('doubts')
      if (diffs.length) {
        throw new CheckIssue(
          '已有相同输入的公开观察，但以下元信息与原记录不同：' +
            diffs.join('、') +
            '。不会默默忽略差异；如需补充新来源、适用条件或疑点，请换用新输入或改用常规试验。',
          { target: row.caseId ?? request, missing: diffs },
        )
      }
    }
    if (!row) {
      const sample = buildSampleProvenance({
        source: 'agent',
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
        sample,
      }
      // Persist with the first execution event, before dispatch. An interrupted
      // or failed attempt still exposed the input to the development process.
      startEffect()
      ;(run.publicObservations ??= []).push(row)
    }
    if (active.has(row)) throw new CheckIssue('同一观察正在作答，请等待执行完成。')
    startEffect()
    row.caseId ??= row.sample?.id ?? randomUUID()
    active.add(row)
    try {
      const side = candidateNo ? 'candidate' : 'original'
      const prior = row.executionIds?.[side]
      await observe(row, skills)
      const execution = row.executionIds?.[side]
      const ticket = publicTrialExecutions(run).find(t => t.id === execution)
      const saved = ticket && publicTrialSubmission(run, ticket)
      if (!ticket || !saved || row[side] !== saved.submitted || !isPublicRowAuthorized(run, row, records) ||
          !publicSubmissionIntact(run, ticket, saved.submitted, records.environmentRoot))
        throw new CheckIssue('本次未能核实已提交的公开答卷，不能据此判断任务结果。')
      const reused = prior === execution || ticket.status === 'reused' || Boolean(row.reusedExecutions?.[side])
      return publicObservationResult(run, row, ticket, reused, records.environmentRoot)
    } finally { active.delete(row) }
  }
}
