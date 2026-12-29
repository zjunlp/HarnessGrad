import type { Run } from '../../../../../customization/contract';
import { installedSubmissions } from '../../../../../customization/src/delivery-contract';
import type { OpinionMeasurement } from '../../../../../customization/src/material-groups';
import type { useI18n } from '../../core/preferences';
import { deliveryTrialId, publicObservations, type CaseTarget } from './caseLinks';

type ExecutionAnswer = {
  ref: { executionId: string; side: 'original' | 'candidate' };
  label: string;
  target: CaseTarget;
  runId: string;
  candidate: number;
  caseId?: string;
  installation?: OpinionMeasurement['installation'];
};

export type ExecutionAnswers = ReadonlyMap<string, ExecutionAnswer>;

// These submissions have no comparison number. The editor and the signed
// opinion use the same visible receipt, even when a later check reused it.
export function executionAnswers(run: Run, t: ReturnType<typeof useI18n>['t']) {
  const answers = new Map<string, ExecutionAnswer>();
  const version = (n: number) => n ? t('Candidate #', '候选版 #') + n : t('Starting version', '起始版');
  for (const { number, id, row, side, entry, submission } of publicObservations(run)) {
    if (!submission || !entry) continue;
    const label = [t('Observation ', '公开观察 ') + number, row.check.label, row.caseId, version(row.candidateNo),
      row.repeatOf ? t('Repeat ', '复答 ') + row.repeatOf.ordinal : t('First answer', '首答'), entry.id];
    answers.set(entry.id, {
      ref: { executionId: entry.id, side }, target: { id }, label: label.filter(Boolean).join(' · '),
      runId: run.id, candidate: row.candidateNo, caseId: row.caseId,
    });
  }
  if (!run.delivery) return answers;
  const installed = installedSubmissions(run.delivery);
  for (const { scope, trialSubmission, id: executionId } of run.executionHistory ?? []) {
    if (scope !== 'installation' || trialSubmission !== 'verified') continue;
    const submission = installed.get(executionId);
    if (!submission?.candidate || !submission.row.candidate) continue;
    const { attempt, sample, candidate, row, link } = submission;
    const label = [t('Reinstall #', '重装 #') + attempt, t('Sample ', '样例 ') + sample, row.check.label,
      row.caseId, version(candidate), link && t('Answer ', '作答 ') + link.repetition, executionId];
    answers.set(executionId, {
      ref: { executionId, side: 'candidate' }, label: label.filter(Boolean).join(' · '),
      target: { id: deliveryTrialId(attempt, sample), tab: 'delivery' }, runId: run.id,
      candidate, caseId: row.caseId, installation: { attempt, sample },
    });
  }
  return answers;
}
