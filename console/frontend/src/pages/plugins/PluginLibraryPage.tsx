import { useEffect, useRef, useState } from 'react';
import { EmptyState, Skeleton, Tooltip } from '../../components/Feedback';
import PageHeader from '../../components/PageHeader';
import SegmentedControl from '../../components/SegmentedControl';
import Select from '../../components/Select';
import { getJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { ShellIcon } from '../../shell/ShellIcon';
import { PluginDetail, PluginEntry } from './PluginEntry';
import { AVAILABILITY, availability, kindLabel, type Availability, type Plugin, type PluginTagField, type PluginView } from './model';

type Filters = Record<PluginTagField, string> & { search: string; availability: Availability | '' };
const EMPTY_FILTERS: Filters = { search: '', kinds: '', domains: '', categories: '', availability: '' };
const STATES = Object.keys(AVAILABILITY) as Availability[];
const VIEWS = ['grid', 'list'] as const;
let previousPlugins: Plugin[] | null = null;

function tags(plugins: Plugin[], field: PluginTagField, selected: string) {
  const values = new Set(plugins.flatMap(plugin => plugin[field]));
  if (selected) values.add(selected);
  return [...values].sort().map(value => ({ value, label: field === 'kinds' ? kindLabel(value) : value }));
}

export default function PluginLibraryPage() {
  const { t } = useI18n();
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [view, setView] = useState<PluginView>('grid');
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState({ plugins: previousPlugins, revision: -1, failed: false, refreshing: false });
  const search = useRef<HTMLInputElement>(null);
  const title = t('Plugin library', '插件库');

  useEffect(() => { document.title = 'HarnessGrad · ' + title; }, [title]);
  useEffect(() => {
    const request = new AbortController();
    let stopped = false;
    let pollTimer: number | undefined;

    async function read<T>(query: string) {
      const timeout = window.setTimeout(() => request.abort(), 20_000);
      try {
        return await getJson<T>('/api/plugins' + query, { signal: request.signal });
      } finally {
        window.clearTimeout(timeout);
      }
    }

    function showFailure(explicit: boolean) {
      if (stopped) return;
      setResult(current => ({
        ...current, revision, failed: explicit || current.plugins === null, refreshing: false,
      }));
    }

    function schedulePoll() {
      pollTimer = window.setTimeout(async () => {
        try {
          const { refreshing } = await read<{ refreshing: boolean }>('?status=1');
          if (stopped) return;
          if (refreshing) schedulePoll();
          else void load(false);
        } catch {
          showFailure(false);
        }
      }, 850);
    }

    async function load(explicit: boolean) {
      try {
        const response = await read<{ plugins: Plugin[]; refreshing?: boolean }>(explicit ? '?refresh=1' : '');
        if (stopped) return;
        if (!Array.isArray(response.plugins)) throw new Error('Invalid plugin library response');
        const { plugins } = response;
        const refreshing = response.refreshing === true;
        previousPlugins = plugins;
        setResult({ plugins, revision, failed: false, refreshing });
        if (!plugins.some(plugin => plugin.conflict)) {
          setFilters(current => current.availability === 'conflict' ? { ...current, availability: '' } : current);
        }
        if (refreshing) schedulePoll();
      } catch {
        showFailure(explicit);
      }
    }

    void load(revision > 0);
    return () => {
      stopped = true;
      window.clearTimeout(pollTimer);
      request.abort();
    };
  }, [revision]);

  const busy = result.revision !== revision;
  const failed = !busy && result.failed;
  const updating = busy || result.refreshing;
  const plugins = result.plugins ?? [];
  const counts = { 'available-locally': 0, available: 0, local: 0, conflict: 0 };
  const terms = filters.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = plugins.filter(plugin => {
    const state = availability(plugin);
    counts[state]++;
    const text = [plugin.ref, plugin.description, ...plugin.domains, ...plugin.categories, ...plugin.kinds]
      .join(' ').toLowerCase();
    return (!filters.kinds || plugin.kinds.includes(filters.kinds))
      && (!filters.domains || plugin.domains.includes(filters.domains))
      && (!filters.categories || plugin.categories.includes(filters.categories))
      && (!filters.availability || state === filters.availability)
      && terms.every(term => text.includes(term));
  });
  const activeFilters = Object.values(filters).some(Boolean);
  const refresh = () => setRevision(value => value + 1);
  const refreshLabel = failed ? t('Retry', '重试') : t('Refresh plugin library', '刷新插件库');
  const clearSearchLabel = t('Clear search', '清空搜索');
  const statusOptions = [
    { value: '' as const, label: t('All', '全部'), count: plugins.length },
    ...STATES.filter(state => state !== 'conflict' || counts.conflict).map(state => {
      const [english, chinese] = AVAILABILITY[state];
      return { value: state, label: t(english, chinese), count: counts[state] };
    }),
  ];
  const facets = [
    ['kinds', t('Type', '类型'), t('All types', '全部类型')],
    ['domains', t('Domain', '领域'), t('All domains', '全部领域')],
    ['categories', t('Category', '类别'), t('All categories', '全部类别')],
  ] as const;

  function resetFilters() {
    setFilters(EMPTY_FILTERS);
    search.current?.focus();
  }

  return (
    <section className="page content-start" aria-labelledby="plugin-library-title">
      <PageHeader title={title} titleId="plugin-library-title" actions={
        <>
          <SegmentedControl id="plugin-view" label={t('View', '视图')} selection={view}>
            {VIEWS.map(value => (
              <button key={value} type="button" className="btn btn--sm px-3" aria-pressed={view === value}
                      onClick={() => setView(value)}>
                {value === 'grid' ? t('Grid', '网格') : t('List', '列表')}
              </button>
            ))}
          </SegmentedControl>
          <Tooltip description={refreshLabel} align="end">
            <button type="button" className="btn btn--ghost size-9 p-0" aria-label={refreshLabel}
                    onClick={refresh} disabled={updating} aria-busy={updating || undefined}>
              <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none"
                   stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                   className={result.refreshing ? 'motion-safe:animate-spin' : undefined}>
                <path d="M3 12a9 9 0 0 1 15.4-6.4L21 8m0-5v5h-5M21 12a9 9 0 0 1-15.4 6.4L3 16m0 5v-5h5" />
              </svg>
            </button>
          </Tooltip>
        </>
      } />

      <div className="grid gap-2.5">
        <SegmentedControl id="plugin-state-filter" label={t('Plugin availability', '插件状态')} selection={filters.availability}>
          {statusOptions.map(({ value, label, count }) => (
            <button type="button" key={value} className={'btn btn--sm gap-2 px-3' + (value === 'conflict' ? ' text-(--warn)!' : '')}
                    aria-pressed={filters.availability === value}
                    onClick={() => setFilters(current => ({ ...current, availability: value }))}>
              {label}
              {result.plugins !== null && (
                <span className="rounded-md bg-panel px-1.5 text-[0.6875rem] leading-4 tabular-nums text-muted">{count}</span>
              )}
            </button>
          ))}
        </SegmentedControl>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-52 grow basis-64">
            <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-muted">
              <ShellIcon name="search" />
            </span>
            <input id="plugin-search" ref={search}
                   className="input w-full appearance-none ps-9 pe-11 [&::-webkit-search-cancel-button]:hidden"
                   type="search" aria-label={t('Search plugins', '搜索插件')}
                   placeholder={t('Search by name, description or tag…', '搜索插件名、描述或标签…')}
                   value={filters.search} onChange={event => setFilters(current => ({ ...current, search: event.target.value }))} />
            {filters.search && <button type="button" className="btn btn--ghost btn--sm absolute end-1 top-1/2 size-7 -translate-y-1/2 p-0"
                    aria-label={clearSearchLabel} onClick={() => {
                      setFilters(current => ({ ...current, search: '' }));
                      search.current?.focus();
                    }}>
              <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16"
                   fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="m4 4 8 8m0-8-8 8" />
              </svg>
            </button>}
          </div>
          {facets.map(([field, label, all]) => (
            <Select key={field} className="input max-w-48" aria-label={label} value={filters[field]}
                    onValueChange={value => setFilters(current => ({ ...current, [field]: value }))}
                    options={[{ value: '', label: all }, ...tags(plugins, field, filters[field])]} />
          ))}
          {activeFilters && <button type="button" className="btn btn--ghost text-muted" onClick={resetFilters}>
            {t('Clear filters', '清空筛选')}
          </button>}
        </div>
      </div>

      {failed && <p className="error" role="alert">{t('Could not load plugins.', '无法读取插件库。')}</p>}
      {busy && result.plugins === null && <Skeleton kind="cards" label={t('Loading plugins…', '正在读取插件…')} />}
      {result.plugins !== null && (
        <div aria-busy={busy}>
          <p className="sr-only" role="status">
            {t(filtered.length + (filtered.length === 1 ? ' plugin' : ' plugins'), filtered.length + ' 个插件')}
          </p>
          {filtered.length > 0 ? (
            <ul id="plugin-results" data-view={view} className={view === 'grid'
              ? 'plugin-entries grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3'
              : 'plugin-entries card overflow-hidden p-0'}>
              {filtered.map(plugin => (
                <PluginEntry key={plugin.ref} plugin={plugin} view={view} filters={filters}
                             onOpen={() => setSelectedRef(plugin.ref)} onTag={(field, value) =>
                               setFilters(current => ({ ...current, [field]: current[field] === value ? '' : value }))} />
              ))}
            </ul>
          ) : (
            <EmptyState className="card" illustrated title={activeFilters
              ? t('No plugins match your filters.', '没有符合筛选条件的插件。')
              : t('No plugins in the library.', '插件库为空。')}
              actions={activeFilters && <button type="button" className="btn btn--sm" onClick={resetFilters}>
                {t('Reset filters', '重置筛选')}
              </button>} />
          )}
        </div>
      )}
      <PluginDetail plugin={plugins.find(plugin => plugin.ref === selectedRef) ?? null} onClose={() => setSelectedRef(null)} />
    </section>
  );
}
