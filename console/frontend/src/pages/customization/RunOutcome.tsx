import type { Run } from '../../../../../customization/contract';
import type { ProjectedOpinion } from '../../../../../customization/src/material-groups';
import { useI18n } from '../../core/preferences';
import { reviewComplete } from './caseLinks';
import { ResearchLinks } from './CustomizationFindings';
import { actionLabels, OpinionLinks } from './FieldReview';
import type { ExecutionAnswers } from './opinionAnswers';
import { deliveryRetry, selectionLabels } from './RunAssessment';
import { runHref } from './service';

type Translate = ReturnType<typeof useI18n>['t'];

function subject(target: ProjectedOpinion['target'], t: Translate) {
  if (!target) return;
  if (target.kind === 'run') return t('This run', '本次运行');
  if (target.kind === 'baseline') return t('Starting version', '起始版');
  const candidate = t('Candidate', '候选版') + (target.candidate ? ' #' + target.candidate : '');
  return target.kind === 'candidate' ? candidate : t('Starting version vs ', '起始版对比') + candidate;
}

// A review of a retained package may also include the run which produced it.
// Its case numbers are meaningful only on the source run's page.
function SignedOpinion({ op, run, executions }: { op: ProjectedOpinion; run?: Run; executions?: ExecutionAnswers }) {
  const { t, language } = useI18n();
  const author = {
    planner: t('Lead agent', '主 Agent'), reviewer: t('Acceptance agent', '验收 Agent'),
    user: t('User', '用户'), service: t('Service', '服务'),
  }[op.author];
  const purpose = {
    selection: t('Version choice', '选版'), batch: t('This batch', '本批任务'), reuse: t('Future use', '后续复用'),
    replacement: t('Replacement', '换版'), permission: t('Permissions', '操作权限'), note: t('Note', '补充意见'),
  }[op.purpose];
  const rows = run?.comparisons;
  const verdict = { pass: t('Passed', '通过'), fail: t('Failed', '未通过'), uncertain: t('Unverified', '未核实') };
  const restricted = op.withheld;
  return <li data-opinion={op.id} className="grid gap-1 border-s-2 border-line ps-3">
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted">
      <strong className="text-sm font-medium text-ink">{author}</strong>
      {purpose}
      {!restricted && subject(op.target, t)}
      {op.at !== undefined && <time>{new Date(op.at).toLocaleString(language)}</time>}
      <code>{op.id}</code>
      {op.audience && <span>{op.audience === 'private' ? t('Only you', '仅本人') : t('Shareable in delivery reports', '可随交付报告共享')}</span>}
      {op.supersededBy && <strong className="text-warn">{t('Corrected by author', '已由原作者更正')} {op.supersededBy}</strong>}
      {op.rebuttedBy?.map(id => <strong key={id} className="text-warn">{t('Rebuttal', '相关反驳')} {id}</strong>)}
    </div>
    {op.withheld && <p className="whitespace-pre-wrap text-xs text-warn">{op.withheld}</p>}
    {!restricted && <>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-medium">
        {op.supersedes && <span>{t('Supersedes', '更正')} <code>{op.supersedes}</code></span>}
        {op.rebuts && <span>{t('Rebuts', '反驳')} <code>{op.rebuts}</code></span>}
        {op.decision && <span>{selectionLabels(t, run)[op.decision]}</span>}
        {op.action && <span>{actionLabels(t)[op.action]}</span>}
        {op.assessment && <span>{{
          meets: t('Meets the stated requirements', '达到所述要求'),
          violates: t('Falls short of the stated requirements', '未达到所述要求'),
          undetermined: t('Undetermined', '无法判定'),
        }[op.assessment]}</span>}
        {op.condition && <span className="whitespace-pre-wrap">{op.condition}</span>}
      </div>
      <p className="whitespace-pre-wrap">{op.text}</p>
      {op.authorNote && <p className="whitespace-pre-wrap text-xs text-muted">{op.authorNote}</p>}
      {op.limitations?.map((note, i) => <p key={i} className="whitespace-pre-wrap text-xs text-warn">{note}</p>)}
      <OpinionLinks links={op.links ?? op.evidenceRefs} rows={rows} executions={executions} />
      {op.notices?.map((note, i) => <p key={i} className="whitespace-pre-wrap text-xs text-warn">{note}</p>)}
      {run && <ResearchLinks run={run} originalRefs={op.originalRefs} />}
      {!!op.measurements?.length && <details className="text-xs text-muted">
        <summary>{t('Cited measurements', '引用的实测')} {op.measurements.length}</summary>
        {op.measurements.map((item, i) => <div key={i} className="flex flex-wrap gap-2">
          {verdict[item.status]}
          <OpinionLinks links={[item]} rows={rows} executions={executions} />
        </div>)}
      </details>}
      {op.counterexamples?.map((item, i) => <div key={i} className="flex flex-wrap gap-2 text-xs text-warn">
        {item.postHoc && <span>{t('Post-answer assessment', '事后补判')}</span>}
        {item.sameCase && <span>{t('Same case', '同题')}</span>}
        {item.status === 'fail' ? t('Failed measurement', '实测未通过') : t('Unresolved evidence', '未定项')}
        {item.at !== undefined && <time>{new Date(item.at).toLocaleString(language)}</time>}
        {item.disputed && <span>{t('Grade disputed', '有判分异议')}</span>}
        {item.changed && <span>{t('Conditions differ', '条件不同')} · {item.changed.join(' / ')}</span>}
        <OpinionLinks links={[item]} rows={rows} executions={executions} />
      </div>)}
    </>}
  </li>;
}

type OpinionView = { run: Run; executions: ExecutionAnswers };

export function RunOutcome({ run, executions }: OpinionView) {
  const { t } = useI18n();
  const released = reviewComplete(run.stage, run.acceptance);
  if (run.question) return <section className="grid gap-1 text-sm">
    <h3 className="font-medium">{run.conversation?.nextRunId ? t('Previous question', '当时的问题') : t('Clarification needed', '需要你确认')}</h3>
    <p className="whitespace-pre-wrap">{run.question}</p>
  </section>;
  if (!released && !deliveryRetry(run)) return null;
  const opinions = released ? run.opinions ?? run.selectionReview?.advice.find(a => a.runId === run.id)?.opinions ?? [] : [];
  const lead = opinions.filter(op => op.author === 'planner');
  const other = opinions.filter(op => op.author !== 'planner');
  const gaps = released ? [...new Set([...(run.assessment?.gaps ?? []), ...(run.limitations ?? [])])] : [];
  const summary = run.conclusion && !opinions.some(op => op.text === run.conclusion) && run.conclusion;
  return <section id="customization-outcome" className="grid gap-2 border-t border-line pt-3 text-sm">
    {!!lead.length && <ul className="grid gap-2">{lead.map(op => <SignedOpinion key={op.id} op={op} run={run} executions={executions} />)}</ul>}
    {summary && <p className="whitespace-pre-wrap">{summary}</p>}
    {run.stoppedWithoutTarget && <strong>{t('Run ended without a selected version', '本次结束时未锁定版本')}</strong>}
    {!summary && !lead.length && !run.stoppedWithoutTarget && released && <strong>
      {run.versionKind === 'bare' ? t('Bare harness tested', '受测对象为裸底座') :
        run.stage === 'unchanged' ? t('Starting version retained', '本次沿用起始版') :
          run.selectedAttempt ? t('Tested revision #', '受测候选版 #') + run.selectedAttempt :
            t('Results for this run', '本次实际结果')}
    </strong>}
    {!!gaps.length && <ul className="grid list-disc gap-1 ps-5 text-warn">
      {gaps.map(item => <li key={item} className="whitespace-pre-wrap">{item}</li>)}
    </ul>}
    {!!other.length && <ul className="grid gap-2">{other.map(op => <SignedOpinion key={op.id} op={op} run={run} executions={executions} />)}</ul>}
    {released && run.deliveryReview && !run.acceptance?.field?.report && !run.stoppedWithoutTarget &&
      <p className="text-warn">{t('Independent delivery review requested. No current report is available.', '已委托交付版独立复核，当前没有可用的复核报告。')}</p>}
  </section>;
}

export function SelectionFacts({ run, review, executions }: OpinionView & { review: NonNullable<Run['selectionReview']> }) {
  const { t } = useI18n();
  return <div className="grid gap-1 text-xs text-muted">
    <span>{t('Project selection', '项目选用')} {review.previous ?? t('None', '无')} → {review.targetId}
      {' · '}{review.harness} {review.harnessVersion}{review.bare && t(' (bare)', '（裸底座）')}</span>
    {review.candidate > 0 && <span>{t('Tested revision', '受测候选')} #{review.candidate}</span>}
    {review.archiveSha256 && <code className="break-all">SHA-256 {review.archiveSha256}</code>}
    {review.technical && <details open={review.technical.entries.some(item => !item.required ||
      item.invocation !== 'pass' || !!item.replay?.failed)}>
      <summary>{t('Installation requirements', '验装条件')} · {review.technical.target.platform} / {review.technical.target.arch}</summary>
      <div className="grid gap-1">
        {Object.entries(review.technical.target).map(([key, value]) => <code key={key} className="break-all">{key} · {value}</code>)}
        <span>{Object.entries(review.technical.checks).map(([key, value]) => key + '=' + value).join(' · ')}</span>
        {!!review.technical.usageUnknown?.length && <span className="text-warn">
          {t('Script usage unspecified', '随包脚本用途未说明')} · {review.technical.usageUnknown.join(', ')}
        </span>}
        {review.technical.entries.map((item, i) => <span key={i}>
          {item.required ? t('Required entry', '必需入口') : t('Other entry', '其他入口')} {item.component}/{item.entry}
          {' · '}{t('Permissions', '权限')} {item.permissions}
          {' · '}{t('Invocation', '调用')} {item.invocation ?? t('Unmeasured', '未测')}
          {' · '}{t('Output', '输出')} {item.tool}
          {!!item.replay?.failed && <span className="text-warn">
            {' · '}{t('Failed calls during replay', '业务复测调用失败')} {item.replay.failed}
          </span>}
        </span>)}
      </div>
    </details>}
    {review.advice.map(({ runId, opinions }) => !!opinions.length && <div key={runId}>
      {runId === run.id ? t("Advice on this selection", "本次选用相关建议") : <a className="text-accent-ink hover:underline" href={runHref(runId)}>{t('View source run', '查看来源运行')} {runId}</a>}
      <ul className="grid gap-1">{opinions.map(op => <SignedOpinion key={op.id} op={op}
        {...(runId === run.id && { run, executions })} />)}</ul>
    </div>)}
    {review.limitations.map((note, index) => <span className="text-warn" key={index}>{note}</span>)}
    {review.targetId !== run.id && <a className="text-accent-ink hover:underline" href={runHref(review.targetId)}>
      {t('View the original installation report', '查看目标版本的验装记录')}
    </a>}
    <span>{t('This changes the default baseline for future compatible requests. Your installation and verification results stay unchanged.',
      '选用将改变后续适用委托的默认对照版本，不会安装文件或改变验证结果。')}</span>
  </div>;
}
