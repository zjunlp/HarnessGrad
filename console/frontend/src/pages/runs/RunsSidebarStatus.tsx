import { useI18n } from '../../core/preferences';
import { finite, runHref, type Numeric } from './runs-data';

export interface RunsHealth {
  disk_free_gb?: Numeric;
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
  const free = finite(health?.disk_free_gb);
  const drivers = (health?.running ?? []).filter(driver => driver.run_id);
  return (
    <div className="grid gap-2 text-xs text-[var(--n-600)]">
      <div>
        <h2 className="px-2 pb-1 font-semibold">{t('Running', '在跑')}</h2>
        <div id="live" className="grid gap-1">
          {drivers.map(({ run_id, elapsed_s }) => (
            <a key={run_id} href={runHref(run_id)} title={run_id}
               className="flex items-center justify-between gap-1 rounded-md px-2 py-1 hover:bg-[var(--n-100)]">
              <span className="truncate">{run_id?.replace(/^.*?[0-9]+Z-/, '')}</span>
              <span className="shrink-0 font-mono">{elapsedLabel(elapsed_s)}</span>
            </a>
          ))}
          {!drivers.length && (
            <p className="px-2 py-1">
              {unavailable ? t('Could not load active runs', '无法读取运行状态')
                : health ? t('No active drivers', '没有正在运行的任务') : t('Loading…', '读取中…')}
            </p>
          )}
        </div>
      </div>
      <p id="status-disk" className="flex items-center gap-2 px-2">
        <span aria-hidden="true" className="size-1.5 rounded-full"
              style={{ background: free !== null && free >= 30 ? 'var(--ok)' : 'var(--warn)' }} />
        {t('Disk', '磁盘')} <b>{free ?? '—'} GB</b>
      </p>
    </div>
  );
}
