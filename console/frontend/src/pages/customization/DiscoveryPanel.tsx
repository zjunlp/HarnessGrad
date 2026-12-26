import { useEffect, useRef, useState } from 'react';
import { Skeleton } from '../../components/primitives/Feedback';
import SearchInput from '../../components/primitives/SearchInput';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import Select from '../../components/primitives/Select';
import { postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import type { DiscoveryCandidate, DiscoverySearch, DiscoverySettings, Provider } from '../../../../../customization/src/discovery-contract';
import DiscoverySettingsDialog from './DiscoverySettingsDialog';
import DiscoveryInspectionDialog from './DiscoveryInspectionDialog';
import DiscoverySource from './DiscoverySource';
import { discoveryPath, fromProvider, providerName, searchRequest, sourcesPath, sourcesSaved } from './discovery';
import { problem } from './service';

export function DiscoveryResults({ result, onInspect }: {
  result: DiscoverySearch; onInspect: (candidate: DiscoveryCandidate) => void;
}) {
  const { t } = useI18n();
  const { candidates, providers } = result;
  const [filter, setFilter] = useState<Provider>();
  const visible = fromProvider(candidates, filter);
  const reported = providers.filter(row => !row.error || row.count > 0);
  return <>
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <h3 role="status" className="font-medium">{t('Results', '搜索结果')} {visible.length}</h3>
        {reported.length > 1 && candidates.length > 0 && <SegmentedControl id="customization-discovery-filter"
          label={t('Filter current results by source', '按来源筛选当前结果')} selection={filter ?? ''}>
          <button type="button" className="btn btn--sm" aria-pressed={!filter} onClick={() => setFilter(undefined)}>
            {t('All', '全部')} {candidates.length}
          </button>
          {reported.map(({ provider }) => {
            const count = fromProvider(candidates, provider).length;
            return <button key={provider} type="button" className="btn btn--sm" data-source-filter={provider}
              disabled={!count} aria-pressed={filter === provider} onClick={() => setFilter(provider)}>
              {providerName(provider, t)} {count}
            </button>;
          })}
        </SegmentedControl>}
      </div>
      {providers.filter(row => row.error).map(({ provider, error }) =>
        <p className="text-xs text-warn" key={provider}><strong>{providerName(provider, t)}</strong> {error}</p>)}
    </div>
    {!candidates.length && providers.some(row => !row.error) &&
      <p className="p-8 text-center text-muted">{t('No matches. Try another keyword or source.', '没有匹配结果，请更换关键词或来源。')}</p>}
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] gap-3">
      {visible.map(candidate => {
        const reason = candidate.unavailable || (candidate.source.kind === 'metadata' && t('Listing only', '仅提供目录信息'));
        return <li key={candidate.id} className="flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-panel p-4">
          <strong>{candidate.name}</strong>
          {candidate.description && <p className="line-clamp-3 leading-relaxed text-muted">{candidate.description}</p>}
          <DiscoverySource candidate={candidate} />
          {reason ? <p className="mt-auto pt-2 text-xs text-warn">{reason}</p>
            : <button className="btn btn--sm mt-auto self-start" type="button" data-discovery-inspect={candidate.id}
              aria-haspopup="dialog" onClick={() => onInspect(candidate)}>{t('Inspect components', '检查组件')}</button>}
        </li>;
      })}
    </ul>
  </>;
}

export default function DiscoveryPanel({ runId, onManage }: { runId: string; onManage: () => void }) {
  const { t } = useI18n();
  const sources = useResource<DiscoverySettings>(sourcesPath, { timeoutMs: 12000 });
  const enabled = sources.data?.enabled ?? [];
  const [settings, setSettings] = useState(false);
  const [query, setQuery] = useState('');
  const [provider, setProvider] = useState('');
  const [result, setResult] = useState<DiscoverySearch>();
  const [candidate, setCandidate] = useState<DiscoveryCandidate>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const { refresh } = sources;
  useEffect(() => {
    function saved() {
      active.current?.abort();
      setProvider('');
      resetResults();
      refresh();
    }
    window.addEventListener(sourcesSaved, saved);
    return () => {
      active.current?.abort();
      window.removeEventListener(sourcesSaved, saved);
    };
  }, [refresh]);

  function resetResults() {
    setError('');
    setResult(undefined);
  }

  async function search() {
    if (!query.trim() || !enabled.length || active.current || sources.refreshing || sources.error) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    resetResults();
    try {
      const data = await postJson<DiscoverySearch>(discoveryPath + '/search', searchRequest(query, provider),
        { signal: controller.signal });
      if (!controller.signal.aborted) setResult(data);
    } catch (reason) {
      if (!controller.signal.aborted) setError(problem(reason, t('Could not search these sources.', '未能检索这些来源。')));
    } finally {
      active.current = null;
      setBusy(false);
    }
  }

  return <section className="grid min-w-0 gap-4 text-sm [overflow-wrap:anywhere]" id="customization-discovery">
    <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void search(); }}>
      <SearchInput id="customization-discovery-query" className="min-w-0 grow basis-64" label={t('Search public plugins', '搜索公开插件')}
        placeholder={provider === 'github' ? t('owner/repo or GitHub URL', 'owner/repo 或 GitHub 网址')
          : provider || !enabled.includes('github') ? t('Public keywords', '公开关键词')
            : t('Public keywords or full GitHub URL', '公开关键词或完整 GitHub 网址')}
        value={query} disabled={busy}
        onChange={value => { setQuery(value); resetResults(); }} />
      <Select value={provider} disabled={busy || !enabled.length} aria-label={t('Search source', '搜索来源')}
        onValueChange={value => { setProvider(value); resetResults(); }}
        options={[{ value: '', label: t('Automatic source selection', '自动选择来源') },
          ...enabled.map(value => ({ value, label: providerName(value, t) }))]} />
      <button type="submit" className="btn btn--primary" id="customization-discovery-search"
        disabled={busy || !enabled.length || !query.trim() || sources.refreshing || !!sources.error}>
        {busy ? t('Searching…', '正在搜索…') : t('Search', '搜索')}
      </button>
      {busy && <button className="btn" type="button" onClick={() => active.current?.abort()}>{t('Stop waiting', '停止等待')}</button>}
      <button type="button" className="btn" aria-haspopup="dialog" id="customization-discovery-settings" disabled={busy}
        onClick={() => setSettings(true)}>{t('Plugin sources', '插件来源')}</button>
    </form>
    {sources.error ? <div role="alert" className="error flex flex-wrap items-center gap-2">
      {t('Could not load plugin sources.', '无法读取插件来源。')}
      <button type="button" className="btn btn--sm" onClick={sources.refresh}>{t('Retry', '重试')}</button>
    </div> : !sources.data || sources.refreshing ? <Skeleton label={t('Loading sources…', '正在读取来源…')} />
      : !enabled.length ? <p className="text-muted">{t('Enable a plugin source to start searching.', '请在插件来源中启用至少一个来源。')}</p>
        : <p className="text-xs text-muted">
          {provider === 'github' ? t('Use a public repository, folder or SKILL.md URL.',
            '支持公开 GitHub 仓库、子目录和 SKILL.md 的网址。')
            : !provider && enabled.includes('github')
              ? t('Separate keywords with spaces. For owner/repo, select GitHub.',
                '多个关键词用空格分隔。输入 owner/repo 时请选择 GitHub。')
              : t('Separate keywords with spaces.', '多个关键词用空格分隔。')}{' '}
          {t('Public sources may receive queries. Omit private information.', '查询可能发给公开来源，请勿填写私密信息。')}
        </p>}
    {sources.data?.manualSkillNet && enabled.includes('skillnet') && (!provider || provider === 'skillnet') &&
      <p className="text-xs text-warn">{provider ? t('SkillNet will receive your query over unencrypted HTTP. Check the GitHub source before importing.',
        'SkillNet 将通过明文 HTTP 接收关键词，导入前请核对 GitHub 来源。') :
        t('Select SkillNet separately to search its HTTP directory.', '如需查询 SkillNet 的 HTTP 目录，请单独选择该来源。')}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {result && <DiscoveryResults result={result} onInspect={setCandidate} />}
    {settings && <DiscoverySettingsDialog onClose={() => setSettings(false)} />}
    {candidate && <DiscoveryInspectionDialog key={candidate.id} candidate={candidate} runId={runId}
      onClose={() => setCandidate(undefined)} onManage={() => { setCandidate(undefined); onManage(); }} />}
  </section>;
}
