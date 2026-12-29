import { useEffect, useMemo, useRef, useState } from 'react';
import type { Run } from '../../../../../customization/contract';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { components, componentLabel } from './componentTypes';
import { Pair } from './CustomizationCases';
import { startingVersionOnly } from './caseLinks';
import { comparableTrial, sameTrial } from './contrastView';
import { selectedRevision } from './CustomizationSkills';
import { runHref } from './service';
import {
  behaviorDiff, evidenceOutcome, cellStatus, changedFiles, referenceRevision, versionGrid, versionPair, versionUsage,
  type CellStatus, type Trial, type Version,
} from './versions';
import './versions.css';

type Props = { run: Run; onOpen: (revision?: number) => void; onCase: (number: number) => void };
type Translate = ReturnType<typeof useI18n>['t'];

function name(run: Run, revision: number, t: Translate) {
  if (revision) return t('Revision ' + revision, '第 ' + revision + ' 版');
  if (run.variant) return t('Full set', '完整组合');
  return run.baselineId ? t('Baseline', '对照版') : t('Original', '原版');
}

function current(run: Run) {
  const count = run.attempts?.length ?? 0;
  const focus = run.selectedAttempt ?? run.editingAttempt;
  return !run.stoppedWithoutTarget && !startingVersionOnly(run) && focus && run.attempts?.[focus - 1] ? focus : count;
}

function statusLabels(t: Translate): Record<CellStatus, string> {
  return {
    gain: t('Improved', '改善'), loss: t('Regressed', '退步'), pass: t('Pass', '通过'),
    fail: t('Fail', '未通过'), conflict: t('Grade conflict', '评分冲突'), unresolved: t('Unresolved', '未判定'),
    error: t('Error', '出错'), missing: t('Not tested', '未测'), reused: t('Reused answer', '复用答卷'),
  };
}

function assessed(run: Run, revision: number) {
  return revision === 0 ? startingVersionOnly(run) : selectedRevision(run) === revision && !run.reuseSkill;
}

function statuses(trials: Trial[], from: Version, to: Version) {
  // The original always shows its recorded verdict, even when comparing two subsequent revisions.
  const reference = to.revision ? from : to;
  return trials.map(({ row }, i) => cellStatus(row, reference.results[i], to.results[i]));
}

function useVersionGrid(run: Run) {
  return useMemo(() => versionGrid(run), [run]);
}

export function VersionSummary({ run, onOpen, onCase }: Props) {
  const { t } = useI18n();
  const revision = current(run);
  const { trials, versions } = useVersionGrid(run);
  if (!revision) return null;
  const attempt = versions[revision].attempt!;
  const labels = statusLabels(t);
  const results = statuses(trials, versions[0], versions[revision]);
  const passed = results.filter(value => value === 'gain' || value === 'pass').length;
  const measured = passed + results.filter(value => value === 'loss' || value === 'fail').length;
  const reused = results.filter(value => value === 'reused').length;
  const issue = results.findIndex(value => ['loss', 'fail', 'conflict', 'error'].includes(value));
  const focus = issue >= 0 ? issue : results.indexOf('gain');
  return <section id="customization-version-summary" className="grid min-w-0 gap-1.5 text-sm">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <button type="button" className="font-medium text-accent-ink hover:underline" aria-haspopup="dialog"
        onClick={() => onOpen(revision)}>{assessed(run, revision) ? t('Selected for evaluation', '选定受测版本')
          : startingVersionOnly(run) || run.stoppedWithoutTarget ? t('Last candidate', '末次候选') : t('Candidate', '候选')}
        {' '}{name(run, revision, t)} / {versions.length - 1}</button>
      <span className="text-xs text-muted">{t('Components', '组件')} {attempt.skills.length}</span>
      {measured > 0 && <span className="text-xs text-muted">{t('Public trials passed', '公开试用通过')} {passed}/{measured}</span>}
      {!!reused && <span className="text-xs text-muted">{t('Reused answers', '复用答卷')} {reused}</span>}
      {trials.length > measured + reused && <span className="text-xs text-muted">
        {t('Unresolved or untested', '未判定或未测')} {trials.length - measured - reused}
      </span>}
      {focus >= 0 && !run.stoppedWithoutTarget && !startingVersionOnly(run) && revision === run.selectedAttempt &&
        <button type="button" className="version-jump text-xs hover:underline" data-result={results[focus]}
        onClick={() => onCase(trials[focus].number)}>{labels[results[focus]]} · {t('Case', '用例')} {trials[focus].number} ↗</button>}
    </div>
    {attempt.preparationError && <p className="text-warn">{attempt.preparationError}</p>}
    <p className="line-clamp-2 text-muted">{attempt.changes.join(t(', ', '、')) || attempt.reason}</p>
  </section>;
}

function Matrix({ run, onOpen, onCase, trials, versions, from, to, selected, inspect }: Props & {
  trials: Trial[]; versions: Version[]; from: Version; to: Version; selected?: number;
  inspect: (left: number, right: number, number: number) => void;
}) {
  const { t } = useI18n();
  const labels = statusLabels(t);
  return <div className="version-grid" role="region" tabIndex={0} aria-label={t('Public trial matrix', '公开试用矩阵')}>
    <table className="w-full text-start text-sm">
      <thead><tr>
        <th scope="col">{t('Revision', '版本')}</th>
        {trials.map(({ row, number }) => <th scope="col" key={number}>
          <button type="button" onClick={() => onCase(number)} className="text-accent-ink hover:underline">
            <span className="line-clamp-2">{number}. {row.check.label || row.check.prompt}</span>
          </button>
        </th>)}
      </tr></thead>
      <tbody>{versions.map(version => {
        const revision = version.revision;
        const title = name(run, revision, t);
        return <tr key={revision} data-version={revision} data-reference={version === from} data-target={version === to}>
          <th scope="row">
            {revision ? <button type="button" onClick={() => onOpen(revision)} aria-haspopup="dialog"
              className="text-accent-ink hover:underline">{title}</button> : title}
            {assessed(run, revision) && <span className="ms-2 text-xs text-muted">
              {revision ? t('Selected for evaluation', '选定受测版本') : t('Assessed', '已评测')}
            </span>}
            {version === from && <span className="ms-2 text-xs text-muted">{t('Reference', '参照')}</span>}
            {version.attempt && <span className="line-clamp-2 text-xs font-normal text-muted">
              {version.attempt.changes.join(t(', ', '、')) || version.attempt.reason}
            </span>}
          </th>
          {statuses(trials, from, version).map((status, i) => {
            const { number } = trials[i];
            const target = version.revision && version !== from ? revision : to.revision;
            return <td key={number}>
              <button type="button" className="version-cell" data-result={status}
                aria-label={title + ' · ' + t('Case ', '用例 ') + number + ' · ' + labels[status]}
                aria-pressed={selected === number && (version === to || version === from)}
                onClick={() => inspect(revision ? from.revision : 0, target, number)}>
                {labels[status]}
              </button>
            </td>;
          })}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

function Usage({ version }: { version: Version }) {
  const { t } = useI18n();
  const { entries, answered } = versionUsage(version);
  if (!entries.length) return null;
  return <section className="grid min-w-0 gap-2">
    <h4 className="font-medium">{t('Component use in public trials', '公开试用中的组件使用')}</h4>
    <ul className="grid gap-1.5 text-xs text-muted">
      {entries.map(({ skill, reads, executions }) => <li key={skill.name}
        className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line pt-2">
        <strong className="font-mono font-medium text-ink">{skill.name}</strong>
        <span>{componentLabel(skill.kind, t)}</span>
        {skill.plugin && <span>{skill.plugin.name} {skill.plugin.version}</span>}
        {!!reads && <span>{skill.kind === 'instruction' ? t('Loaded', '已加载') : t('Read', '已读取')}
          {' '}{reads}/{answered} {t('answers', '份回答')}</span>}
        {Object.entries(executions).map(([kind, { succeeded, failed, unknown }]) => <span key={kind}
          className="inline-flex flex-wrap items-baseline gap-x-2">
          <span>{kind === 'mcp' ? t('MCP calls', 'MCP 调用') : t('Script runs', '脚本执行')}</span>
          {!!succeeded && <span className="text-ok">{t('Succeeded', '成功')} × {succeeded}</span>}
          {!!failed && <span className="text-bad">{t('Failed', '失败')} × {failed}</span>}
          {!!unknown && <span>{t('Unknown', '未知')} × {unknown}</span>}
        </span>)}
        {!reads && !executions.script && !executions.mcp && <span>
          {answered ? t('No usage observed', '未观察到使用') : t('No answers recorded', '暂无回答')}
        </span>}
      </li>)}
    </ul>
  </section>;
}

function RevisionNotes({ run, version, onOpen, onCase, trials }: Props & { version: Version; trials: Trial[] }) {
  const { t } = useI18n();
  const { revision, attempt } = version;
  if (!attempt) return null;
  const hypothesis = attempt.hypothesis;
  const choice = run.steps?.slice().reverse().find(step =>
    step.tool === 'finish' && step.outcome === 'done' && step.candidate === revision)?.detail;
  return <section className="grid min-w-0 gap-3 text-sm">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h3 className="font-semibold">{name(run, revision, t)}</h3>
      <button type="button" className="btn btn--sm ms-auto" aria-haspopup="dialog" onClick={() => onOpen(revision)}>
        {t('Changes and files', '改动与文件')}
      </button>
    </div>
    <dl className="version-notes">
      {attempt.lineage && <>
        <dt>{t('Edited from', '修改起点')}</dt><dd>{name(run, attempt.lineage.base, t)}</dd>
        <dt>{t('Component sources', '组件来源')}</dt>
        <dd>{attempt.lineage.components.map(item => <p key={item.name}><code>{item.name}</code>{' '}
          {item.from == null ? t('Added', '新增') : name(run, item.from, t) +
            (item.digest === item.sourceDigest ? t(' (unchanged)', '（沿用）') : t(' (edited)', '（修改）'))}</p>)}
          {attempt.lineage.removed.map(item => <p key={item}><code>{item}</code> {t('Removed', '已移除')}</p>)}</dd>
      </>}
      {!!attempt.lessons?.length && <><dt>{t('Agent assessment', 'Agent 实验判断')}</dt><dd>
        {attempt.lessons.map((entry, i) => <div key={i} className="mb-1">
          <strong>{{ supported: t('Supported', '支持预测'), refuted: t('Refuted', '反驳预测'),
            inconclusive: t('Inconclusive', '证据不足') }[entry.conclusion]}</strong>{' '}
          {t('Cases', '用例')} {entry.evidence.map(item => item.example).join(', ')}
          <p>{entry.lesson}</p><p className="text-muted">{t('Applies when', '适用条件')} {entry.conditions}</p>
        </div>)}
      </dd></>}
      {hypothesis && <>
        <dt>{t('Based on', '改动依据')}</dt><dd className="flex flex-wrap gap-x-3 gap-y-1">
          {name(run, hypothesis.candidate, t)}
          {hypothesis.examples.map(example => {
            const trial = trials.find(item => item.example === example);
            if (!trial || trial.row.kind !== 'development') return null;
            // A recorded citation names a specific slot in the prior revision.
            // Do not retarget it through the matrix's legacy matching fallback.
            const prior = run.attempts?.[hypothesis.candidate - 1]?.comparisons?.[example - 1];
            if (hypothesis.candidate ? !prior?.candidate || !comparableTrial(prior) || !sameTrial(prior, trial.row)
              : !trial.row.original) return null;
            const { number } = trial;
            return <button type="button" key={example}
              className="text-accent-ink hover:underline" onClick={() => onCase(number)}>
              {t('Case ', '用例 ')}{number} ↗
            </button>;
          })}
        </dd>
        <dt>{t('Possible cause', '可能原因')}</dt><dd>{hypothesis.cause}</dd>
        <dt>{t('Prediction', '预期效果')}</dt><dd>{hypothesis.prediction}</dd>
      </>}
      {attempt.reason && <><dt>{t('Rationale', '修改理由')}</dt><dd>{attempt.reason}</dd></>}
      {attempt.changes.length > 0 && <><dt>{t('Changes', '实际改动')}</dt>
        <dd>{attempt.changes.join('\n')}</dd></>}
      {attempt.preparationError && <><dt>{t('Preparation failed', '准备未完成')}</dt>
        <dd className="text-warn">{attempt.preparationError}</dd></>}
      {!!attempt.prerequisites?.length && <><dt>{t('Environment requirements', '环境前提')}</dt>
        <dd>{attempt.prerequisites.join('\n')}</dd></>}
      {choice && choice !== attempt.reason && <><dt>{t('Why selected', '选版理由')}</dt><dd>{choice}</dd></>}
    </dl>
    <Usage version={version} />
  </section>;
}

function LineDiff({ left, right }: { left: string; right: string }) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let view: import('@codemirror/merge').MergeView | undefined;
    Promise.all([import('@codemirror/merge'), import('@codemirror/state'), import('@codemirror/view'),
      import('../../components/code-editor-theme')]).then(([{ MergeView }, { EditorState }, { EditorView, lineNumbers }, theme]) => {
      if (cancelled || !host.current) return;
      const extensions = [lineNumbers(), EditorView.lineWrapping, theme.consoleCodeTheme, theme.consoleMergeTheme,
        EditorState.readOnly.of(true), EditorView.editable.of(false)];
      view = new MergeView({
        parent: host.current, a: { doc: left, extensions }, b: { doc: right, extensions },
        gutter: true, collapseUnchanged: { margin: 3, minSize: 6 }, diffConfig: { scanLimit: 500, timeout: 100 },
      });
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; view?.destroy(); };
  }, [left, right]);
  return error ? <div className="grid grid-cols-2 gap-3 p-2">
    <p className="col-span-2 text-warn">{t('Highlighting unavailable. Showing file contents.', '差异高亮不可用，已显示文件原文。')}</p>
    <pre className="whitespace-pre-wrap">{left}</pre><pre className="whitespace-pre-wrap">{right}</pre>
  </div> : <div className="version-diff" ref={host} />;
}

function Files({ run, from, to }: { run: Run; from: Version; to: Version }) {
  const { t } = useI18n();
  const [path, setPath] = useState<string>();
  const files = changedFiles(run, from, to);
  const sourceId = run.variant ? run.parentId : run.baselineId;
  const pair = name(run, from.revision, t) + ' → ' + name(run, to.revision, t);
  return <section className="grid min-w-0 gap-2 text-sm">
    <h3 className="font-semibold">{t('File changes', '文件差异')} <span className="ms-2 text-xs font-normal text-muted">{pair}</span></h3>
    {!files ? <p className="text-muted">
      {t('This run does not include the starting files.', '本次记录未包含起始版本的文件。')}
      {sourceId && <a href={runHref(sourceId)}>{t('Open starting run', '查看起始版本')}</a>}
    </p> : !files.length ? <p className="text-muted">{t('File contents are identical.', '两版文件内容一致。')}</p>
      : <ul className="grid min-w-0 gap-1">
        {files.map(file => <li key={file.path} className="min-w-0">
          <button type="button" className="version-file" aria-expanded={file.path === path}
            onClick={() => setPath(file.path === path ? undefined : file.path)}>
            <span className={file.left == null ? 'text-ok' : file.right == null ? 'text-bad' : 'text-muted'}>
              {file.left == null ? t('Added', '新增') : file.right == null ? t('Removed', '删除') : t('Modified', '修改')}
            </span>
            <code>{file.path}</code>
            <span className="ms-auto text-accent-ink">{file.path === path ? t('Close', '收起') : t('View diff', '逐行对比')}</span>
          </button>
          {file.path === path && <div className="overflow-auto rounded-lg border border-line">
            <div className="min-w-0">
              <div className="grid grid-cols-2 border-b border-line bg-inset px-3 py-1.5 text-xs font-medium">
                <span>{name(run, from.revision, t)}</span><span>{name(run, to.revision, t)}</span>
              </div>
              <LineDiff left={file.left ?? ''} right={file.right ?? ''} />
            </div>
          </div>}
        </li>)}
      </ul>}
  </section>;
}

function Behavior({ trials, from, to }: { trials: Trial[]; from: Version; to: Version }) {
  const { t } = useI18n();
  const labels = { gain: t('Fixed', '修复'), loss: t('Regressed', '退步'), bothFail: t('Still failing', '仍未通过'),
    bothPass: t('Both passed', '均通过'), unresolved: t('Insufficient evidence', '证据不足'), conflict: t('Grade conflict', '评分冲突') };
  const pairs = trials.map(({ row, number }, i) => ({
    number, outcome: evidenceOutcome(row, from.results[i], to.results[i]),
    actions: behaviorDiff(from.results[i], to.results[i]),
  }));
  return <details className="grid gap-1 text-xs">
    <summary className="cursor-pointer text-accent-ink">{t('Observed differences', '实测差异')}{' '}
      {Object.entries(labels).flatMap(([key, label]) => {
        const count = pairs.filter(pair => pair.outcome === key).length;
        return count ? [label + ' ' + count] : [];
      }).join(' / ')}</summary>
    <ul className="mt-2 grid gap-2">{pairs.map(({ number, outcome, actions }) => <li key={number}>
      <strong>{t('Case ', '用例 ')}{number} {labels[outcome]}</strong>
      {!actions ? <p>{t('Missing a comparable submission.', '缺少可对照的答卷。')}</p> : !actions.length
        ? <p>{t('No difference in observed action counts.', '已记录的动作次数没有差异。')}</p>
        : actions.map(item => <p key={item.key}><code>{item.key}</code> {item.before} → {item.after}</p>)}
    </li>)}</ul>
    <p className="text-muted">{t('Counts cover recorded actions only. They do not establish cause.',
      '次数仅统计已记录的动作，无法单独证明改动是原因。')}</p>
  </details>;
}

export function CustomizationVersions({ run, onOpen, onCase }: Props) {
  const { t } = useI18n();
  const [comparison, setComparison] = useState<{ left: number; right: number; number?: number }>();
  const { trials, versions } = useVersionGrid(run);
  const to = versions[comparison?.right ?? current(run)] ?? versions[current(run)];
  const from = versions[comparison?.left ?? referenceRevision(run, to.revision)] ?? versions[0];
  const options = versions.map(({ revision }) => ({ value: revision, label: name(run, revision, t) }));
  const index = trials.findIndex(trial => trial.number === comparison?.number);
  const selected = trials[index];
  const pair = name(run, from.revision, t) + ' → ' + name(run, to.revision, t);
  const props = { run, onOpen, onCase };
  return <section id="customization-versions" className="card grid min-w-0 gap-4 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <h2>{t('Revision history', '版本演进')}</h2>
      {versions.length > 2 ? <div className="version-controls flex min-w-0 items-center gap-2 text-sm">
        <span className="text-muted">{t('Compare', '对照')}</span>
        <Select className="input" aria-label={t('Reference revision', '参照版本')} value={from.revision}
          options={options.filter(item => item.value !== to.revision)}
          onValueChange={value => setComparison({ left: Number(value), right: to.revision, number: selected?.number })} />
        <span aria-hidden="true">→</span>
        <Select className="input" aria-label={t('Compared revision', '比较版本')} value={to.revision}
          options={options.slice(1)} onValueChange={value => setComparison({
            left: Number(value) === from.revision ? to.revision : from.revision,
            right: Number(value), number: selected?.number,
          })} />
      </div> : to.revision > 0 && <span className="text-sm text-muted">{pair}</span>}
    </div>
    {!to.revision ? <div className="flex flex-wrap items-center gap-3 text-sm text-muted">
      <p>{startingVersionOnly(run) ? t('Only the starting version was assessed.', '本次仅评测起始版本。')
        : t('No candidate revisions recorded.', '尚无候选版本记录。')}</p>
      {!!components(run).length && <button type="button" className="btn btn--sm" aria-haspopup="dialog" onClick={() => onOpen()}>
        {t('View components', '查看组件')}
      </button>}
      {trials.map(trial => <button key={trial.number} type="button" className="text-accent-ink hover:underline"
        onClick={() => onCase(trial.number)}>{t('Case ', '用例 ')}{trial.number} ↗</button>)}
    </div> : <>
      {trials.length ? <div className="grid min-w-0 gap-2">
        <p className="text-xs text-muted">
          {t('Public trials only. Gains and losses are relative to ' + name(run, from.revision, t) + '. Select a result to compare answers.',
            '仅比较公开试用。改善和退步均相对' + name(run, from.revision, t) + '。点击结果可对照回答。')}
        </p>
        <Behavior trials={trials} from={from} to={to} />
        <Matrix {...props} trials={trials} versions={versions} from={from} to={to} selected={selected?.number}
          inspect={(left, right, number) => setComparison({ left, right, number })} />
        {selected && <section className="grid min-w-0 gap-2 rounded-lg bg-inset p-3" id="customization-version-pair">
          <header className="flex flex-wrap items-center gap-3 text-sm">
            <h3 className="font-medium">{t('Case ', '用例 ')}{selected.number} · {pair}</h3>
            <button type="button" className="text-accent-ink hover:underline" onClick={() => onCase(selected.number)}>
              {t('Open current case', '查看当前轮用例')} ↗
            </button>
            <button type="button" className="btn btn--sm ms-auto" onClick={() => setComparison({ left: from.revision, right: to.revision })}>
              {t('Hide answers', '收起回答')}
            </button>
          </header>
          <Pair key={pair + '/' + selected.number} archived run={run} skills={to.attempt?.skills}
            row={versionPair(selected.row, from.results[index], to.results[index])}
            revisions={{ before: name(run, from.revision, t), after: name(run, to.revision, t), beforeSkills: from.attempt?.skills,
              paired: !!from.results[index].pairedWith?.has(to.results[index]) }} />
        </section>}
      </div> : <p className="text-sm text-muted">{t('No public trials to compare.', '暂无可对照的公开试用。')}</p>}
      <RevisionNotes {...props} version={to} trials={trials} />
      <Files key={pair} run={run} from={from} to={to} />
    </>}
  </section>;
}
