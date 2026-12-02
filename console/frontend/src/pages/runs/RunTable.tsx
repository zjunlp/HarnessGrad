import { useRef, useState, type KeyboardEvent } from 'react';
import { useI18n } from '../../core/preferences';
import { finite, formatCalls, formatInt, formatNumber, metaAgentLabel, rowLabel, type RunSummary } from './runs-data';

function RunStatus({ row }: { row: RunSummary }) {
  const { t } = useI18n();
  const invalid = finite(row.invalid);
  let label = row.status || t('Unknown', '未知');
  let tone = '';
  if (row.status === 'running') {
    label = t('Running', '运行中') + (finite(row.progress?.done) === null ? '' : ' · ' + formatInt(row.progress?.done));
    tone = 'badge--accent';
  } else if (row.status === 'failed') {
    label = t('Failed', '失败') + (finite(row.launch_exit_code) === null ? '' : ' (' + formatInt(row.launch_exit_code) + ')');
    tone = 'badge--bad';
  } else if (row.status === 'empty' || row.status === 'unknown' || (invalid !== null && invalid > 0)) {
    label = row.status === 'empty' ? t('No curve', '无曲线')
      : row.status === 'unknown' ? t('Unknown', '未知') : t('Invalid', '无效') + ' ' + formatInt(invalid);
    tone = 'badge--warn';
  } else if (row.status === 'done') {
    label = t('Done', '完成');
    tone = 'badge--ok';
  }
  return <span className={'badge whitespace-nowrap ' + tone}>{label}</span>;
}

function nameTail(id: string) {
  return id.length <= 30 ? id : '…' + id.slice(-29);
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
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const scroller = panel.current;
    if (!scroller) return;
    const buttons = Array.from(scroller.querySelectorAll<HTMLButtonElement>('.run-select'));
    const index = buttons.indexOf(event.target);
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : index + (event.key === 'ArrowDown' ? 1 : -1);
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
    ['Run', '实验'], ['Benchmark / pool', '基准 / 数据池'], ['Harness', 'Harness'], ['Meta-agent', '改进器'],
    ['Rounds', '轮次'], ['Best', '最佳'], ['Calls / task', '调用 / 题'], ['Status', '状态'], ['Updated', '更新时间'],
  ];
  const widths = ['22%', '12%', '14%', '9%', '6%', '7%', '9%', '11%', '10%'];
  return (
    <div ref={panel} role="region" aria-labelledby="runs-heading" tabIndex={busy ? -1 : 0} aria-busy={busy}
         className="runs-list-panel card max-h-[42vh] min-h-44 overflow-auto p-0 focus-visible:outline-2 focus-visible:outline-accent @min-[72rem]:h-full @min-[72rem]:max-h-none @min-[72rem]:min-h-0">
      <div id="runs-table" inert={busy}>
        <table onKeyDown={moveFocus} className="tbl runs w-full min-w-[860px] table-fixed border-collapse text-left text-xs">
          <colgroup>{widths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>
          <thead className="sticky top-0 z-1 bg-[var(--n-50)] text-[var(--n-700)]">
            <tr className="border-b border-[var(--n-200)]">
              {headings.map(([en, zh], index) => (
                <th key={en} scope="col" className={'truncate px-2 py-2 font-semibold ' + (
                  index >= 4 && index <= 6 ? 'text-right tabular-nums' : ''
                )}>{t(en, zh)}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--n-200)]">
            {rows.map(row => {
              const active = row.id === selected;
              const label = rowLabel(row);
              const agent = [row.harness, row.agent_model?.replace(/-local$/, ''), finite(row.steps) === null ? null
                : formatInt(row.steps) + ' ' + t('steps', '步')].filter(Boolean).join(' · ');
              const meta = metaAgentLabel(row) || (row.stamp === 'h0' ? t('Baseline', '基线') : '—');
              const best = row.status === 'running' ? '—' : formatNumber(row.best);
              return (
                <tr key={row.id} data-run={row.id} data-active={active} data-clickable="true" title={row.id}
                    onClick={() => { setFocused(row.id); onSelect(row.id); }}
                    className={'cursor-pointer has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-[var(--accent)] '
                      + (active ? 'bg-[var(--accent-soft)] shadow-[inset_2px_0_0_var(--accent)]' : 'hover:bg-[var(--n-25)]')}>
                  <td className="px-2 py-2">
                    <button type="button" className="run-select block w-full cursor-pointer text-start focus-visible:outline-none"
                            tabIndex={tabId === row.id ? 0 : -1}
                            aria-label={label === row.id ? row.id : label + ' · ' + row.id}
                            aria-current={active || undefined} aria-keyshortcuts="ArrowUp ArrowDown Home End"
                            onFocus={() => setFocused(row.id)}>
                      <span className="block truncate font-medium" title={row.pretty ?? undefined}>{label}</span>
                      <span className="block truncate font-mono text-[0.7rem] text-[var(--n-600)]">{nameTail(row.id)}</span>
                    </button>
                  </td>
                  <td className="truncate px-2 py-2" title={(row.dataset ?? '—') + ' · ' + (row.pool ?? '—')}>
                    {row.dataset || '—'} · {row.pool || '—'}
                  </td>
                  <td title={agent} className="truncate px-2 py-2">{agent || '—'}</td>
                  <td title={metaAgentLabel(row, true) || meta} className="truncate px-2 py-2">{meta}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{row.has_curve === false ? '—' : formatInt(row.rounds)}</td>
                  <td className="truncate px-2 py-2 text-right tabular-nums">
                    {best}{best !== '—' && finite(row.best_round) !== null && (
                      <span className="ml-1 text-[var(--n-600)]">r{formatInt(row.best_round)}</span>
                    )}
                  </td>
                  <td className="truncate px-2 py-2 text-right tabular-nums">
                    {row.model_in_loop === false
                      ? <span title={t('No model calls in the latest round', '最近一轮没有模型调用')}
                              className="badge-scripted text-[var(--n-600)]">{t('Scripted', '脚本化')}</span>
                      : formatCalls(row.calls_per_task)}
                  </td>
                  <td className="truncate px-2 py-2">
                    <RunStatus row={row} />
                    {finite(row.n_tasks) !== null && (
                      <span className="ml-1 text-[var(--n-600)]">{formatInt(row.n_tasks)} {t('tasks', '题')}</span>
                    )}
                  </td>
                  <td className="truncate px-2 py-2 text-[var(--n-600)]" title={row.mtime ?? undefined}>{row.mtime || '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
