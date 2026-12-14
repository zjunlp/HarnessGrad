import { createContext } from 'react';
import { Tooltip } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import { finite, runHref, type Numeric } from './runs-data';

export const RefreshRunsHealth = createContext<((reason?: 'launch') => void) | null>(null);

export interface RunsHealth {
  running?: { run_id?: string; elapsed_s?: Numeric }[];
}

function elapsedLabel(elapsed?: Numeric): string {
  const seconds = finite(elapsed);
  if (seconds === null) return '—';
  if (seconds >= 86400) return (seconds / 86400).toFixed(1) + 'd';
  if (seconds >= 3600) return (seconds / 3600).toFixed(1) + 'h';
  return Math.round(seconds / 60) + 'm';
}

export function RunsSidebarStatus({ health, unavailable = false }: { health?: RunsHealth | null; unavailable?: boolean }) {
  const { t } = useI18n();
  const drivers = (health?.running ?? []).filter(driver => driver.run_id);
  return (
    <div className="text-xs text-muted">
      <h2 className="px-2 pb-1 font-semibold">{t('Running', '在跑')}</h2>
      <div id="live" className="grid gap-1 [&>.feedback-tooltip]:block">
        {drivers.map(({ run_id, elapsed_s }) => (
          <Tooltip key={run_id} description={run_id}>
            <a href={runHref(run_id)} className="flex items-center justify-between gap-1 rounded-md px-2 py-1 hover:bg-inset">
              <span className="truncate">{run_id?.replace(/^.*?[0-9]+Z-/, '')}</span>
              <span className="shrink-0 font-mono">{elapsedLabel(elapsed_s)}</span>
            </a>
          </Tooltip>
        ))}
        {!drivers.length && (
          <p className="px-2 py-1">
            {unavailable ? t('Could not load active runs', '无法读取运行状态')
              : health ? t('No active drivers', '没有正在运行的任务') : t('Loading…', '读取中…')}
          </p>
        )}
      </div>
    </div>
  );
}
