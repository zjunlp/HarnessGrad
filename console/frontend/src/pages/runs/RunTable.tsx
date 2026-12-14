import { useRef, useState, type KeyboardEvent } from 'react';
import { Tooltip } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import ScriptedBadge from './ScriptedBadge';
import { activeProgress, finite, formatCalls, formatInt, formatNumber, metaAgentLabel, rowLabel, type RunSummary } from './runs-data';

export function RunStatus({ row, compact = false }: { row: RunSummary; compact?: boolean }) {
  const { t } = useI18n();
  const active = activeProgress(row);
  if (active) {
    const { improving, round, roundLabel, done, total } = active;
    const phase = improving
      ? compact ? t('Improving', '改进中') : t('Improving Harness', '正在改进 Harness')
      : compact ? t('Evaluating', '评测中') : t('Evaluating', '正在评测');
    const count = done === null ? null : total === null ? String(done) : `${done} / ${total}`;
    const tasks = count === null ? t('Pending', '待评测') : t(`${count} tasks`, `${count} 题`);
    return <span className={compact ? 'inline-grid justify-items-start gap-0.5' : 'grid w-full gap-2'}
                 data-phase={row.progress?.phase}>
      <span className="flex flex-wrap items-center gap-2">
        <span className="badge badge--accent whitespace-nowrap">{phase}</span>
        {!compact && <span className="text-sm font-semibold tabular-nums">
          {round === 0 ? t('Baseline · R0', '基线 · 第 0 轮') : t(`Round ${roundLabel}`, `第 ${roundLabel} 轮`)}
        </span>}
      </span>
      <span className={compact ? 'text-[0.6875rem] tabular-nums text-muted' : 'text-xs tabular-nums text-muted'}>
        {compact ? <><span className="font-medium">R{round}</span> · {tasks}</> : t('Evaluation', '本轮评测') + ' · ' + tasks}
      </span>
      {!compact && !improving && done !== null && total !== null && total > 0 &&
        <span role="progressbar" aria-label={t('Tasks evaluated', '已评测题数')} aria-valuemin={0}
              aria-valuemax={total} aria-valuenow={done} aria-valuetext={tasks}
              className="h-1.5 overflow-hidden rounded-full bg-line">
          <span className="block h-full rounded-full bg-accent" style={{ width: `${100 * done / total}%` }} />
        </span>}
    </span>;
  }
  const invalid = finite(row.invalid);
  const done = finite(row.progress?.done);
  const exitCode = finite(row.launch_exit_code);
  let label = row.status || t('Unknown', '未知');
  let tone = '';
  let detail: string | undefined;
  if (row.status === 'running') {
    label = t('Running', '运行中');
    tone = 'badge--accent';
    if (done !== null) detail = t(`${formatInt(done)} traces`, `${formatInt(done)} 条轨迹`);
  } else if (row.status === 'failed') {
    label = t('Failed', '失败');
    tone = 'badge--bad';
    if (exitCode !== null) detail = t(`Exit ${formatInt(exitCode)}`, `退出码 ${formatInt(exitCode)}`);
  } else if (row.status === 'empty' || row.status === 'unknown' || (invalid !== null && invalid > 0)) {
    label = row.status === 'empty' ? t('No curve', '无曲线')
      : row.status === 'unknown' ? t('Unknown', '未知') : t('Invalid', '无效');
    tone = 'badge--warn';
    if (invalid !== null && invalid > 0) detail = t(`${formatInt(invalid)} invalid`, `${formatInt(invalid)} 条无效记录`);
  } else if (row.status === 'done') {
    label = t('Done', '完成');
    tone = 'badge--ok';
  }
  return <span className="inline-grid justify-items-start gap-0.5">
    <span className={'badge whitespace-nowrap ' + tone}>{label}</span>
    {detail && <small className="text-[0.6875rem] tabular-nums text-muted">{detail}</small>}
  </span>;
}

function nameTail(id: string, width: number) {
  return id.length <= width ? id : '…' + id.slice(1 - width);
}

export default function RunTable({ rows, selected, busy, onSelect }: {
  rows: RunSummary[];
  selected: string | null;
  busy: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const tabId = rows.some(row => row.id === focused) ? focused
    : rows.some(row => row.id === selected) ? selected : rows[0]?.id;

  function moveFocus(event: KeyboardEvent<HTMLTableElement>) {
    if (!(event.target instanceof HTMLButtonElement) || !event.target.matches('.run-select')
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'j', 'k'].includes(event.key)) return;
    const scroller = panel.current;
    if (!scroller) return;
    const buttons = Array.from(scroller.querySelectorAll<HTMLButtonElement>('.run-select'));
    const index = buttons.indexOf(event.target);
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : index + (event.key === 'ArrowDown' || event.key === 'j' ? 1 : -1);
    event.preventDefault();
    const next = buttons[nextIndex];
    if (!next || next === event.target) return;
    next.focus({ preventScroll: true });
    const bounds = next.closest('tr')?.getBoundingClientRect();
    if (!bounds) return;
    const top = scroller.getBoundingClientRect().top + scroller.clientTop;
    const bottom = top + scroller.clientHeight;
    if (bounds.top < top) scroller.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) scroller.scrollTop += bounds.bottom - bottom;
  }

  const headings = [
    ['Run', '实验'], ['Status', '状态'], ['Best', '最佳'], ['Benchmark / pool', '基准 / 数据池'],
    ['Harness', 'Harness'], ['Meta-agent', '改进器'], ['Rounds', '轮次'], ['Calls / task', '调用 / 题'], ['Updated', '更新时间'],
  ];
  const widths = ['22%', '11%', '9%', '12%', '14%', '9%', '6%', '9%', '8%'];
  return (
    <div ref={panel} role="region" aria-labelledby="runs-heading" tabIndex={busy ? -1 : 0} aria-busy={busy}
         className="runs-list-panel card max-h-[42vh] min-h-44 overflow-auto p-0 focus-visible:outline-2 focus-visible:outline-accent">
      <div id="runs-table" inert={busy}>
        <table onKeyDown={moveFocus}
               className="tbl runs w-full min-w-[860px] table-fixed border-collapse text-left text-xs [&_.feedback-tooltip]:max-w-full">
          <colgroup>{widths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>
          <thead className="sticky top-0 z-1 bg-inset text-muted">
            <tr className="border-b border-line">
              {headings.map(([en, zh], index) => (
                <th key={en} scope="col" className={'truncate px-2 py-2 font-semibold ' + (
                  [2, 6, 7].includes(index) ? 'text-right tabular-nums' : ''
                )}>{t(en, zh)}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map(row => {
              const active = row.id === selected;
              const label = rowLabel(row);
              const model = row.agent_model?.replace(/-local$/, '');
              const steps = finite(row.steps) === null ? '' : t(`${formatInt(row.steps)} steps`, `${formatInt(row.steps)} 步`);
              const agent = [model, steps].filter(Boolean).join(', ');
              const tasks = finite(row.n_tasks);
              const pool = [row.pool, tasks === null ? null : t(`${formatInt(tasks)} tasks`, `${formatInt(tasks)} 题`)]
                .filter(Boolean).join(', ');
              const meta = metaAgentLabel(row) || (row.stamp === 'h0' ? t('Baseline', '基线') : '—');
              const fullMeta = metaAgentLabel(row, true) || meta;
              const best = row.status === 'running' ? '—' : formatNumber(row.best);
              return (
                <tr key={row.id} data-run={row.id} data-active={active} data-clickable="true"
                    onClick={() => { setFocused(row.id); onSelect(row.id); }}
                    className={'cursor-pointer has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-accent '
                      + (active ? 'bg-accent-soft shadow-[inset_2px_0_0_var(--accent)]' : 'hover:bg-inset')}>
                  <td className="px-2 py-2 [&>.feedback-tooltip]:w-full">
                    <Tooltip description={row.experiment_name ? row.experiment_name + ' · ' + row.id : row.id}>
                      <button type="button" className="run-select block w-full min-w-0 cursor-pointer text-start focus-visible:outline-none"
                              tabIndex={tabId === row.id ? 0 : -1}
                              aria-label={label === row.id ? row.id : label + ', ' + row.id}
                              aria-current={active || undefined} aria-keyshortcuts="ArrowUp ArrowDown Home End J K"
                              onFocus={() => setFocused(row.id)}>
                        <span className={'text-sm font-semibold text-ink ' + (row.experiment_name
                          ? 'line-clamp-2 [overflow-wrap:anywhere]' : 'block truncate')}>{label}</span>
                        <span className="block truncate font-mono text-[0.7rem] text-muted">{nameTail(row.id, row.experiment_name ? 20 : 30)}</span>
                      </button>
                    </Tooltip>
                  </td>
                  <td className="px-2 py-2">
                    <RunStatus row={row} compact />
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">
                    <span className={best === '—' ? 'text-muted' : 'text-sm font-semibold text-ink'}>{best}</span>
                    {best !== '—' && finite(row.best_round) !== null && (
                      <span className="block text-[0.6875rem] text-muted">r{formatInt(row.best_round)}</span>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <div className="grid min-w-0 justify-items-start">
                      <Tooltip description={row.dataset || '—'} whenTruncated><span className="min-w-0 truncate">{row.dataset || '—'}</span></Tooltip>
                      {pool && <Tooltip description={pool} whenTruncated>
                        <span className="min-w-0 truncate text-[0.6875rem] text-muted">{pool}</span>
                      </Tooltip>}
                    </div>
                  </td>
                  <td className="px-2 py-2">
                    <div className="grid min-w-0 justify-items-start">
                      <Tooltip description={row.harness || '—'} whenTruncated><span className="min-w-0 truncate">{row.harness || '—'}</span></Tooltip>
                      {agent && <Tooltip description={agent} whenTruncated>
                        <span className="min-w-0 truncate text-[0.6875rem] text-muted">{agent}</span>
                      </Tooltip>}
                    </div>
                  </td>
                  <td className="px-2 py-2">
                    <Tooltip description={fullMeta} whenTruncated={fullMeta === meta}><span className="min-w-0 truncate">{meta}</span></Tooltip>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">
                    {activeProgress(row) ? `R${formatInt(row.progress?.round)}` : row.has_curve === false ? '—' : formatInt(row.rounds)}
                  </td>
                  <td className="truncate px-2 py-2 text-right tabular-nums">
                    {row.model_in_loop === false ? <ScriptedBadge latest /> : formatCalls(row.calls_per_task)}
                  </td>
                  <td className="px-2 py-2 text-[0.6875rem] text-muted tabular-nums">
                    {row.mtime ? (
                      <Tooltip align="end" description={row.mtime} whenTruncated><span className="min-w-0 truncate">{row.mtime}</span></Tooltip>
                    ) : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
