import { useState } from 'react';
import { Copyable } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import type { Answer, Comparison, Run, Skill, TaskReview, Verdict } from '../../../../../customization/contract';
import { comparisonOutcome } from '../../../../../customization/src/contrast-contract';
import { requiresIndependentCase } from '../../../../../customization/src/evaluation-contract';
import { evidenceScope } from './acceptanceView';
import { components, deliveryConfigs, usageLabel } from './componentTypes';
import { caseId, reviewComplete, visibleCases } from './caseLinks';
import { CustomizationAcceptance } from './CustomizationAcceptance';
import { finished } from './service';
import { FileContents } from './CustomizationFiles';
import { caseAnswer } from './caseDiff';
import { CaseDifferences } from './CaseDifferences';

type Translate = ReturnType<typeof useI18n>['t'];

function caseKind(row: Comparison, t: Translate, number: number, policy: Run['policy'], coverage: Run['coverage']) {
  const scope = evidenceScope(row, number, coverage);
  if (number > 1 && row.kind === 'development') return t('Additional trial', '补充试用');
  if (row.kind === 'validation' && scope === 'replay') return t('Replayed validation', '验证复测');
  if (row.kind === 'validation' && policy === 'specified') return t('Specified check', '指定验收');
  return {
    development: t('Development', '开发试用'),
    validation: scope === 'independent' ? t('Independent validation', '独立验证') : t('Validation case', '验收用例'),
    regression: t('Regression check', '历史复测'),
    ablation: t('Component test', '组件对照'),
  }[row.kind];
}

function verdictLabel(status: Verdict['status'], t: Translate) {
  return {
    pass: t('Pass', '通过'),
    fail: t('Fail', '未通过'),
    uncertain: t('Uncertain', '待确认'),
  }[status];
}

function ReviewNote({ review, showCoverage }: { review: TaskReview; showCoverage: boolean }) {
  const { t } = useI18n();
  const label = {
    accept: t('Case review passed', '审题通过'),
    revise: t('Case needs revision', '审题要求修改'),
    overlap: t('Not counted as independent', '未计入独立验证'),
    clarify: t('Clarification requested', '审题待澄清'),
  }[review.status];
  return <details className="customization-review text-xs" data-status={review.status} open={review.status !== 'accept'}>
    <summary>{label}</summary>
    <p className="mt-1 text-sm/6 whitespace-pre-wrap text-muted">{review.reason}</p>
    {showCoverage && !!review.covers?.length && <>
      <p className="mt-2 font-medium">{t('Conditions checked by this task', '本题实际检查的条件')}</p>
      <ul className="mt-1 grid list-disc gap-1 ps-5">
        {review.covers.map((item, index) => <li key={index} className="whitespace-pre-wrap">
          {item}
          {review.novelCoverage?.includes(item) && <span className="ms-2 text-muted">{t('New scenario', '新场景')}</span>}
        </li>)}
      </ul>
      {review.novelCoverage?.length === 0 && <p className="mt-1 text-muted">
        {t('The reviewer identified no new scenarios.', '审题时未发现新场景。')}
      </p>}
    </>}
  </details>;
}

function checkingOriginal(run: Run) {
  return run.stage === 'unchanged' || (run.stage === 'validating' && !run.skill && !run.skills?.length);
}

function Outcome({ row, active, originalOnly }: { row: Comparison; active: boolean; originalOnly: boolean }) {
  const { t } = useI18n();
  const outcome = comparisonOutcome(row);
  if (row.error) return <span className="text-bad">{t('Error', '执行出错')}</span>;
  if (outcome === 'conflict') return <span>{t('Same answer, conflicting scores', '答案相同，评分不一致')}</span>;
  if (outcome === 'gain') return <span className="text-ok">{t('Improved', '改善')}</span>;
  if (outcome === 'loss') return <span className="text-bad">{t('Regressed', '退步')}</span>;
  if (outcome === 'bothPass') return <span>{t('Both pass', '均通过')}</span>;
  if (outcome === 'bothFail') return <span className="text-bad">{t('Both fail', '均未通过')}</span>;
  if (active && (!row.original || (!row.candidate && !originalOnly))) return <span>{t('Pending', '等待结果')}</span>;
  if (!row.original && !row.candidate) return <span>{t('Not run', '未测')}</span>;
  if (!row.candidate && row.originalVerdict) return <span>{t('Baseline', '对照')} {verdictLabel(row.originalVerdict.status, t)}</span>;
  return <span>{t('Unverified', '未判定')}</span>;
}

function Execution({ answer, skills }: { answer: Answer; skills?: Skill[] }) {
  const { t } = useI18n();
  const commands = answer.commands ?? [];
  const failed = commands.filter(command => command.exitCode !== null && command.exitCode !== 0);
  return <div className="mt-3 grid gap-1 text-xs text-muted">
    {answer.skillReads?.length ? answer.skillReads.map((name, i) => <span key={i} data-component-used={name}>
      {usageLabel(skills?.find(item => item.name === name), t)} <code>{name}</code>
    </span>)
      : answer.skillRead === true ? <span>{t('Component use confirmed', '已确认使用组件')}</span>
      : answer.skillRead === false && !answer.executions?.length && <span>{t('No confirmed component use', '未确认使用组件')}</span>}
    {answer.executions?.map(({ kind, component, entry, status }, i) => <div key={i}
      data-execution={kind} data-status={status} className="flex min-w-0 flex-wrap items-baseline gap-1.5">
      <span>{kind === 'mcp' ? t('MCP tool', 'MCP 工具') : kind === 'node' ? t('Node.js script', 'Node.js 脚本')
        : t('Python script', 'Python 脚本')}</span>
      <code className="break-all text-ink">{component}/{entry}</code>
      <span className={status === 'succeeded' ? 'text-ok' : status === 'failed' ? 'text-bad' : undefined}>
        {status === 'succeeded' ? t('Succeeded', '执行成功') : status === 'failed' ? t('Failed', '执行失败') : t('No result', '结果未知')}
      </span>
    </div>)}
    {commands.length > 0 && <details>
      <summary className="w-fit hover:text-accent-ink">
        {t('Commands', '执行命令')} {commands.length}
        {!!failed.length && <span className="ms-2 text-bad">{t('Failed', '失败')} {failed.length}</span>}
      </summary>
      <ol className="mt-2 grid gap-2 rounded-lg bg-inset p-2">
        {commands.map(({ command, exitCode }, index) => <li key={index} className="flex flex-wrap items-baseline gap-2">
          <code className="min-w-0 flex-[1_1_12rem] whitespace-pre-wrap text-ink">{command}</code>
          <span className={exitCode ? 'text-bad' : undefined}>
            {exitCode === null ? t('No exit code', '无退出码') : t('Exit', '退出码') + ' ' + exitCode}
          </span>
        </li>)}
      </ol>
    </details>}
  </div>;
}

export function AnswerBody({ answer, verdict, id, skills, original = false }: {
  answer: Answer; verdict?: Verdict; id?: string; skills?: Skill[]; original?: boolean;
}) {
  const { t, language } = useI18n();
  return <>
    <div className="text-sm/6 whitespace-pre-wrap" id={id}>{answer.output}</div>
    <FileContents files={answer.artifacts} encodings={answer.artifactEncodings} label={t('Actual output files', '实际交付文件')} actual />
    {!!answer.extraArtifactCount && <p className="mt-2 text-xs text-warn">
      {t(`${answer.extraArtifactCount} additional files`, `另有 ${answer.extraArtifactCount} 个未要求的文件`)}
    </p>}
    {verdict && <div className="mt-3 flex items-baseline gap-2 border-t border-line pt-3">
      <span className={'badge shrink-0 ' + ({ pass: 'badge--ok', fail: 'badge--bad', uncertain: 'badge--warn' })[verdict.status]}>
        {verdictLabel(verdict.status, t)}
      </span>
      <p className="whitespace-pre-wrap text-muted">{verdict.reason}</p>
    </div>}
    <div className="flex flex-wrap items-start justify-between gap-x-2">
      <Execution answer={answer} skills={skills} />
      <span className="mt-2 ms-auto text-xs text-muted tabular-nums">
        <Copyable value={answer.output} label={original ? t('Copy original answer', '复制原版回答') : t('Copy candidate answer', '复制候选回答')}>
          {(answer.durationMs / 1000).toLocaleString(language, { maximumFractionDigits: 1 })}{t('s', ' 秒')}
        </Copyable>
      </span>
    </div>
  </>;
}

export function Pair({ run, row, skills, archived = false, delivery = false, revisions }: {
  run: Run; row?: Comparison; skills?: Skill[]; archived?: boolean; delivery?: boolean;
  revisions?: { before: string; after: string; beforeSkills?: Skill[] };
}) {
  const { t } = useI18n();
  if (row?.kind === 'validation' && !reviewComplete(run.stage)) return null;
  const ablation = row?.kind === 'ablation' || Boolean(run.omitSkill || run.variant);
  const prompt = row ? row.check.prompt : run.trial;
  const files = row ? row.check.fileTask : run.fileTask;
  const expected = files ? undefined : row ? row.check.expected : run.expected;
  const exact = row ? row.check.match === 'exact' : run.exact;
  const active = !archived && !finished(run.stage);
  const original = caseAnswer(row ? row.original : run.original, files);
  const candidate = caseAnswer(row ? row.candidate : run.candidate, files);
  const before = run.variant ? t('Before adjustment', '调整前') : ablation ? t('Full combination', '完整组合') : run.baselineId
    ? t('Baseline', '对照版') + ' #' + run.baselineId.slice(0, 7) : t('Before customization', '定制前');
  const originalOnly = !revisions && !candidate && (archived && !!original || !archived && checkingOriginal(run));
  const candidateOnly = delivery && !original;
  const after = delivery ? t('Reinstalled version', '重装后') : run.variant ? t('After adjustment', '调整后') : ablation
    ? t('Without', '移除') + ' ' + (run.omitSkill || t('one component', '一个组件'))
      + (run.pruneUnusedTools ? t(' and unused tools or services', ' 及不再被引用的工具或服务') : '')
    : archived || run.stage === 'unchanged' ? t('Candidate', '候选版本') : t('After customization', '定制后');
  const labels = [
    revisions?.before ?? (originalOnly && !run.baselineId ? t('Original answer', '原版回答') : before),
    revisions?.after ?? after,
  ];
  const answers = [original, candidate];
  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="text-sm font-semibold">{originalOnly || candidateOnly ? t('Input', '输入') : t('Shared input', '同一条输入')}</h3>
      {row && <span className="text-xs text-muted">{{
        user: t('Supplied by you', '用户提供'),
        agent: t('Model-generated criteria', '判据由模型拟定'),
        history: t('From project history', '来自项目历史'),
      }[row.source]}</span>}
      {row?.check.purpose && <span className="text-xs text-muted">{row.check.purpose}</span>}
      {row?.review && !(run.policy === 'specified' && exact && row.source === 'user' && row.review.status === 'accept') &&
        <ReviewNote review={row.review} showCoverage={row.kind === 'validation' && row.source !== 'history'} />}
    </div>
    <div className={expected ? 'customization-check' : undefined}>
      <div className="max-h-52 overflow-auto border-s-2 border-[var(--accent-line)] ps-3 text-sm/6 whitespace-pre-wrap" id={archived ? undefined : 'customization-input'}>
        {prompt}
      </div>
      {expected && <div className="rounded-lg border border-line bg-inset px-3 py-2">
        <h4 className="mb-1 text-xs font-medium text-muted">{exact ? t('Expected output (exact match)', '期望输出（精确匹配）')
          : t('Evaluation criteria', '判定标准')}</h4>
        <div className="max-h-44 overflow-auto text-sm/6 whitespace-pre-wrap" id={archived ? undefined : 'customization-expected-result'}>{expected}</div>
      </div>}
    </div>
    {files && <div className={Object.keys(files.inputs).length ? 'customization-file-columns' : undefined}>
      <FileContents files={files.inputs} encodings={files.encodings} label={t('Input files', '输入文件')} />
      <FileContents files={files.outputs} encodings={files.encodings} evaluators={files.evaluators} label={t('Expected output files', '预期交付文件')} />
    </div>}
    {row?.error && <p role="alert" className="error">{row.error}</p>}
    <CaseDifferences files={files} expected={exact ? expected : undefined}
      sources={answers.flatMap((answer, i) => answer ? [{ label: labels[i], answer }] : [])} />
    <div className={originalOnly || candidateOnly ? undefined : 'customization-comparison'}>
      {answers.map((answer, index) => {
        if (index ? originalOnly : candidateOnly) return null;
        const verdict = index ? row?.candidateVerdict : row?.originalVerdict;
        return <article key={index} data-verdict={verdict?.status} className={'card customization-output ' + (index ? 'customization-output--candidate' : '')}>
          <h3 className="mb-3 border-b border-line pb-3 text-base font-semibold">{labels[index]}</h3>
          {answer ? <AnswerBody id={archived ? undefined : index ? 'customization-candidate' : 'customization-original'} answer={answer} original={!index}
            verdict={verdict} skills={index ? skills : revisions?.beforeSkills} />
            : <p className="py-6 text-center text-sm text-muted" role="status">
              {revisions ? t('No matching public answer for this revision.', '本版缺少匹配的公开试用回答。')
                : run.stage === 'paused' ? t('Paused', '已暂停')
                : active && !row?.error ? t('Waiting for an answer…', '等待回答…') : t('No answer recorded.', '没有收到回答。')}
            </p>}
        </article>;
      })}
    </div>
  </div>;
}

export function RevisionCases({ run, rows, skills }: { run: Run; rows: Comparison[]; skills: Skill[] }) {
  const { t } = useI18n();
  const trials = rows.filter(row => row.kind === 'development');
  if (!trials.length) return null;
  return <div id="customization-revision-cases" className="grid min-w-0 gap-2">
    <h3 className="font-semibold">{t('Public trials for this revision', '本版公开试用')}</h3>
    <SavedCases run={run} rows={trials} skills={skills} />
  </div>;
}

function SavedCases({ run, rows, skills, round }: { run: Run; rows: Comparison[]; skills?: Skill[]; round?: number }) {
  const { t } = useI18n();
  const coverage = round ? run.rounds?.[round - 1]?.coverage : run.coverage;
  return <>{visibleCases(run.stage, rows).map(({ row, number }) => <details key={number}
      id={round ? caseId(number, round) : undefined} className="customization-revision-case">
      <summary>
        <span>{round && number + '. '}{caseKind(row, t, number, run.policy, coverage)}</span>
        <strong className="min-w-0 font-medium text-ink">{row.check.label || row.check.prompt}</strong>
        <span className="ms-auto shrink-0">
          <Outcome row={row} active={false} originalOnly={!row.candidate} />
        </span>
      </summary>
      <Pair run={run} row={row} skills={skills} archived />
    </details>)}</>;
}

export function ReviewRounds({ run, standalone = false }: { run: Run; standalone?: boolean }) {
  const { t, language } = useI18n();
  if (!run.rounds?.length) return null;
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'medium', hour12: false });
  return <details id="customization-rounds" className="customization-goal-details text-sm" open={standalone}>
    <summary className="text-accent-ink">{t('Review and revision history', '复核与返修记录')} {run.rounds.length}</summary>
    <ol className="mt-3 grid min-w-0 gap-4">
      {run.rounds.map(({ at, feedback, candidate, comparisons, acceptance }, index) => <li key={index} data-round={index + 1}
        className="grid min-w-0 gap-2 border-s-2 border-[var(--accent-line)] ps-3">
        <div className="flex flex-wrap items-center gap-3">
          <strong>{t(`Review ${index + 1}`, `第 ${index + 1} 轮复核`)}</strong>
          <span>{candidate === 0 ? t('Baseline', '对照版本') : t(`Revision ${candidate}`, `候选第 ${candidate} 版`)}</span>
          <time className="text-xs text-muted">{time.format(at)}</time>
        </div>
        {feedback && <p className="whitespace-pre-wrap text-muted">{feedback}</p>}
        {acceptance && <CustomizationAcceptance run={run} space={acceptance} round={index + 1} />}
        <SavedCases run={run} rows={comparisons} round={index + 1} skills={run.attempts?.[candidate - 1]?.skills} />
      </li>)}
    </ol>
  </details>;
}

export function DeliveryChecks({ run, standalone = false }: { run: Run; standalone?: boolean }) {
  const { t } = useI18n();
  if (!run.delivery) return null;
  const checks = { install: t('Install', '安装'), smoke: t('Test run', '实测'), remove: t('Remove', '卸载') };
  const { trial, smoke } = run.delivery;
  const trials = visibleCases(run.stage, run.delivery.trials?.length ? run.delivery.trials : trial ? [trial] : [])
    .map(item => item.row);
  const configs = deliveryConfigs(run);
  const failed = Object.values(run.delivery).includes('fail') || trials.some(row => row.error || row.candidateVerdict?.status === 'fail');
  return <details id="customization-delivery" className="customization-goal-details text-sm" open={standalone}>
    <summary className={failed ? 'text-bad' : 'text-accent-ink'}>
      {failed ? t('Delivery check failed', '交付检查未通过') : t('Delivery checks', '交付检查')}
    </summary>
    <div className="mt-3 flex flex-wrap items-center gap-3">
      {(['install', 'smoke', 'remove'] as const).map(name => {
        const status = run.delivery?.[name];
        return <span key={name} data-check={name} data-status={status} className="inline-flex items-center gap-2">
          {checks[name]}
          <span className={'badge ' + (status === 'pass' ? 'badge--ok' : status === 'fail' ? 'badge--bad' : '')}>
            {status ? verdictLabel(status, t) : t('Not tested', '未测')}
          </span>
        </span>;
      })}
    </div>
    {!!configs.length && <p className="mt-3 text-muted">
      {t('Configuration at ZIP root', 'ZIP 根目录配置')} <code>{configs.join(t(', ', '、'))}</code>
    </p>}
    {!!trials.length && <div className="mt-3 grid min-w-0 gap-2">
      <p className="text-xs text-muted">
        {t('These public trials check the reinstalled package. They add no new independent evidence.',
          '这里只复跑公开试用，检查重装后能否复现结果，不计为新增独立验证。')}
      </p>
      {trials.map((row, index) => {
        const status = row.error || (smoke === 'fail' && !row.candidateVerdict && index === trials.length - 1)
          ? 'fail' : row.candidateVerdict?.status;
        return <details key={index} className="customization-revision-case" data-delivery-trial={index + 1}
          data-status={status} open={status === 'fail' || trials.length === 1}>
          <summary>
            <span>{t('Replay', '复测')} {index + 1}</span>
            <strong className="min-w-0 font-medium text-ink">{row.check.label || row.check.prompt}</strong>
            <span className={'ms-auto shrink-0 ' + (status === 'fail' ? 'text-bad' : status === 'pass' ? 'text-ok' : 'text-muted')}>
              {status ? verdictLabel(status, t) : t('Pending', '等待结果')}
            </span>
          </summary>
          <Pair run={run} row={row} skills={components(run)} archived delivery />
        </details>;
      })}
    </div>}
  </details>;
}

export default function CustomizationCases({ run }: { run: Run }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState('');
  const cases = visibleCases(run.stage, run.comparisons);
  const rows = cases.map(item => item.row);
  // Inserting a public trial before validation must not change the visible case.
  // A replay can legitimately use the same prompt as another case.
  const counts = { development: 0, validation: 0, regression: 0, ablation: 0 };
  const keys = rows.map(item => item.kind + '-' + counts[item.kind]++);
  const explicit = keys.indexOf(selected);
  const attention = run.stage === 'ready' ? rows.findIndex(item => item.error ||
    item.candidateVerdict?.status !== 'pass' || (item.review && item.review.status !== 'accept')) : -1;
  const current = explicit >= 0 ? explicit : Math.max(0, attention);
  const row = rows[current];
  const active = !finished(run.stage);
  if (!row && (run.comparisons?.length || !run.trial || run.stage === 'waiting' && !run.original && !run.candidate)) return null;
  const improvements = rows.filter(item => comparisonOutcome(item) === 'gain').length;
  const regressions = rows.filter(item => comparisonOutcome(item) === 'loss').length;
  return <section className="grid min-w-0 gap-3" id="customization-cases" aria-labelledby="customization-cases-heading">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="text-base font-semibold" id="customization-cases-heading">
        {rows.length ? t('Case results', '用例结果') : t('Answer comparison', '回答对比')}
      </h2>
      {!!improvements && <span className="text-ok">{t('Improved', '改善')} {improvements}</span>}
      {!!regressions && <span className="text-bad">{t('Regressed', '退步')} {regressions}</span>}
      {reviewComplete(run.stage) && (!run.policy || run.policy === 'independent') &&
        run.coverage?.some(requiresIndependentCase) && !run.coverage.some(item => item.independent.length) &&
        <span className="text-xs text-muted">{t('No independent case', '暂无独立用例')}</span>}
    </div>
    <div className={rows.length ? 'customization-case-grid' : undefined}>
      {!!rows.length && <div className="grid min-w-0 content-start gap-2" role="group" aria-label={t('Select a case', '选择用例')}>
        {cases.map(({ row: item, number }, index) => <button key={keys[index]} type="button" id={caseId(number)} data-kind={item.kind}
          className="customization-case" aria-pressed={current === index} onClick={() => setSelected(keys[index])}>
          <span className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted">
            {number}. {caseKind(item, t, number, run.policy, run.coverage)}
            <Outcome row={item} active={active} originalOnly={checkingOriginal(run)} />
          </span>
          <span className="line-clamp-2 text-sm font-medium">{item.check.label || item.check.prompt}</span>
        </button>)}
      </div>}
      <Pair key={keys[current]} run={run} row={row} skills={components(run)} />
    </div>
  </section>;
}
