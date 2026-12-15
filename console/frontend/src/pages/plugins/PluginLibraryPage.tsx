import { useRef, useState } from 'react';
import { FilterBar } from '../../components/patterns/FilterBar';
import { EmptyState, Skeleton, Tooltip } from '../../components/primitives/Feedback';
import PageHeader from '../../components/primitives/PageHeader';
import SearchInput from '../../components/primitives/SearchInput';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { getJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { useQueryState } from '../../core/query-state';
import { usePollingResource } from '../../core/resources';
import { PluginDetail, PluginEntry } from './PluginEntry';
import { AVAILABILITY, availability, kindLabel, type Availability, type Plugin, type PluginTagField, type PluginView } from './model';

type Filters = Record<PluginTagField, string> & { search: string; availability: Availability | '' };
const EMPTY_FILTERS: Filters = { search: '', kinds: '', domains: '', categories: '', availability: '' };
const STATES = Object.keys(AVAILABILITY) as Availability[];
const VIEWS = ['grid', 'list'] as const;
const FILTER_PARAMS = { search: 'q', kinds: 'kind', domains: 'domain', categories: 'category', availability: 'status' } as const;
type PluginListing = { plugins: Plugin[]; refreshing: boolean };

function tags(plugins: Plugin[], field: PluginTagField, selected: string) {
  const values = new Set(plugins.flatMap(plugin => plugin[field]));
  if (selected) values.add(selected);
  return [...values].sort().map(value => ({ value, label: field === 'kinds' ? kindLabel(value) : value }));
}

export default function PluginLibraryPage() {
  const { t } = useI18n();
  const { query, setQuery } = useQueryState();
  const state = query.get('status') ?? '';
  const filters: Filters = {
    search: query.get('q') ?? '', kinds: query.get('kind') ?? '',
    domains: query.get('domain') ?? '', categories: query.get('category') ?? '',
    availability: STATES.includes(state as Availability) ? state as Availability : '',
  };
  const view: PluginView = query.get('view') === 'list' ? 'list' : 'grid';
  const selectedRef = query.get('ref');
  const [explicit, setExplicit] = useState(false);
  const listing = usePollingResource<PluginListing>('/api/plugins', 850, {
    cache: true,
    timeoutMs: 20_000,
    shouldPoll: (data, error) => data?.refreshing === true && !error,
    async load(url, signal, { data, polling }) {
      if (polling) {
        setExplicit(false);
        const status = await getJson<{ refreshing: boolean }>(url + '?status=1', { signal });
        if (status.refreshing && data) return data;
      }
      const response = await getJson<PluginListing>(url + (!polling && explicit ? '?refresh=1' : ''), { signal });
      if (!Array.isArray(response.plugins)) throw new Error('Invalid plugin library response');
      return { plugins: response.plugins, refreshing: response.refreshing === true };
    },
  });
  const search = useRef<HTMLInputElement>(null);
  const title = t('Standalone plugin library', '独立插件库');

  function setFilters(update: Filters | ((current: Filters) => Filters), replace = false) {
    const next = typeof update === 'function' ? update(filters) : update;
    void setQuery(params => {
      for (const [field, param] of Object.entries(FILTER_PARAMS)) {
        const value = next[field as keyof Filters];
        if (value) params.set(param, value); else params.delete(param);
      }
    }, { replace });
  }

  function setView(value: PluginView) {
    void setQuery(params => { if (value === 'grid') params.delete('view'); else params.set('view', value); });
  }

  function setSelectedRef(value: string | null, replace = false) {
    void setQuery(params => { if (value) params.set('ref', value); else params.delete('ref'); }, { replace });
  }

  const backgroundRefreshing = listing.data?.refreshing === true && !listing.error;
  const busy = listing.loading || (listing.refreshing && (explicit || !backgroundRefreshing));
  const failed = Boolean(listing.error && (explicit || !listing.data));
  const updating = busy || backgroundRefreshing;
  const plugins = listing.data?.plugins ?? [];
  const selectedPlugin = plugins.find(plugin => plugin.ref === selectedRef) ?? null;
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
  const selectedIndex = filtered.findIndex(plugin => plugin.ref === selectedRef);
  const previousRef = selectedIndex > 0 ? filtered[selectedIndex - 1].ref : undefined;
  const nextRef = selectedIndex >= 0 ? filtered[selectedIndex + 1]?.ref : undefined;
  const activeFilters = Object.values(filters).some(Boolean);
  function refresh() {
    setExplicit(true);
    listing.refresh();
  }
  const refreshLabel = failed ? t('Retry', '重试') : t('Refresh plugin library', '刷新插件库');
  const statusOptions = [
    { value: '' as const, label: t('All', '全部'), count: plugins.length },
    ...STATES.filter(state => state !== 'conflict' || counts.conflict || filters.availability === 'conflict').map(state => {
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
          <a className="btn btn--ghost text-muted" href="/plugins.html">{t('Plugin library', '插件库')}</a>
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
                   className={backgroundRefreshing ? 'motion-safe:animate-spin' : undefined}>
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
              {listing.data && (
                <span className="rounded-md bg-panel px-1.5 text-[0.6875rem] leading-4 tabular-nums text-muted">{count}</span>
              )}
            </button>
          ))}
        </SegmentedControl>

        <FilterBar label={t('Plugin filters', '插件筛选')}>
          <SearchInput id="plugin-search" inputRef={search} className="min-w-52 grow basis-64"
            label={t('Search plugins', '搜索插件')}
            placeholder={t('Search by name, description or tag…', '搜索插件名、描述或标签…')}
            value={filters.search} onChange={search => setFilters(current => ({ ...current, search }), true)}
            onClear={() => setFilters(current => ({ ...current, search: '' }))} />
          {facets.map(([field, label, all]) => (
            <Select key={field} className="input max-w-48" aria-label={label} value={filters[field]}
                    onValueChange={value => setFilters(current => ({ ...current, [field]: value }))}
                    options={[{ value: '', label: all }, ...tags(plugins, field, filters[field])]} />
          ))}
          {activeFilters && <button type="button" className="btn btn--ghost text-muted" onClick={resetFilters}>
            {t('Clear filters', '清空筛选')}
          </button>}
          {listing.data && <p className="ms-auto shrink-0 whitespace-nowrap text-xs text-muted tabular-nums" role="status">
            {t(`Showing ${filtered.length} / ${plugins.length}`, `显示 ${filtered.length} / ${plugins.length}`)}
          </p>}
        </FilterBar>
      </div>

      {failed && <p className="error" role="alert">{t('Could not load plugins.', '无法读取插件库。')}</p>}
      {listing.loading && <Skeleton kind="cards" label={t('Loading plugins…', '正在读取插件…')} />}
      {listing.data && (
        <div aria-busy={busy}>
          {filtered.length > 0 ? (
            <ul id="plugin-results" data-view={view} className={view === 'grid'
              ? 'plugin-entries grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4'
              : 'plugin-entries card overflow-hidden p-0'}>
              {filtered.map(plugin => (
                <PluginEntry key={plugin.ref} plugin={plugin} view={view} filters={filters} detailsOpen={selectedPlugin !== null}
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
      <PluginDetail plugin={selectedPlugin} previousRef={previousRef} nextRef={nextRef}
        onNavigate={ref => setSelectedRef(ref, true)} onClose={() => setSelectedRef(null)}
        onTag={(field, value) => {
          void setQuery(params => {
            params.set(FILTER_PARAMS[field], value);
            params.delete('ref');
          });
        }} />
    </section>
  );
}
