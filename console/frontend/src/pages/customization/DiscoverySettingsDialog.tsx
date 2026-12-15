import { useState } from 'react';
import { Skeleton } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { confirmDiscard } from '../../core/confirmation';
import { getJson, postJson } from '../../core/http';
import { useNavigationGuard } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import { providers, type DiscoverySettings, type Marketplace } from '../../../../../customization/src/discovery-contract';
import { prepareSources, providerName, sourcesPath, sourcesSaved } from './discovery';
import { problem } from './service';

export default function DiscoverySettingsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useDialog(true);
  const query = useResource<DiscoverySettings>(sourcesPath, { timeoutMs: 12000,
    load: (url, signal) => getJson(url, { signal, cache: 'no-store' }) });
  const [edits, setEdits] = useState<DiscoverySettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draft = edits ?? query.data;
  const dirty = !!edits && JSON.stringify(edits) !== JSON.stringify(query.data);
  const discard = t('Discard changes to plugin sources?', '放弃未保存的插件来源设置吗？');
  useNavigationGuard(dirty ? () => discard : null);

  async function close() {
    if (!busy && (!dirty || await confirmDiscard(discard))) onClose();
  }

  function change(next: DiscoverySettings) {
    setEdits(next);
    setError('');
  }

  function editRepo(index: number, update?: Partial<Marketplace>) {
    if (!draft) return;
    const marketplaces = draft.marketplaces.slice();
    if (update) marketplaces[index] = { ...marketplaces[index], ...update };
    else marketplaces.splice(index, 1);
    change({ ...draft, marketplaces });
  }

  async function save() {
    if (busy || !edits) return;
    const body = prepareSources(edits);
    if (!body) {
      setError(t('Use owner/repo or a public GitHub repository URL for each marketplace.',
        '请为每个插件市场填写 owner/repo 或公开的 GitHub 仓库地址。'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await postJson<DiscoverySettings>(sourcesPath, body, { signal: AbortSignal.timeout(20000) });
      window.dispatchEvent(new Event(sourcesSaved));
      onClose();
    } catch (reason) {
      setError(problem(reason, t('Could not confirm changes. Reopen to check.', '保存结果未确认，请重新打开核对。')));
      setBusy(false);
    }
  }

  return <dialog id="customization-discovery-config" ref={dialog} className="dialog text-sm [overflow-wrap:anywhere]"
    aria-labelledby="customization-discovery-config-title" onClick={e => closeOnBackdrop(e, close)}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); void close(); }}>
    <header className="mb-3 flex items-center justify-between gap-2">
      <h2 id="customization-discovery-config-title" className="text-lg font-semibold">{t('Plugin sources', '插件来源')}</h2>
      <button type="button" className="btn btn--ghost size-8 min-h-0 p-0 text-lg" aria-label={t('Close', '关闭')}
        disabled={busy} onClick={close}>×</button>
    </header>
    {query.error ? <div className="error flex items-center justify-between" role="alert">
      {t('Could not load plugin sources.', '无法读取插件来源。')}
      <button className="btn btn--sm" type="button" onClick={query.refresh}>{t('Retry', '重试')}</button>
    </div> : !draft ? <Skeleton label={t('Loading sources…', '正在读取来源…')} /> : <>
      <p className="mb-3 text-xs text-muted">{t(
        'The library and the customization agent can search enabled sources. These settings are saved separately.',
        '插件库和定制 Agent 都可以检索已启用的来源。这里的设置单独保存。')}</p>
      <fieldset disabled={busy} className="grid min-w-0 grid-cols-2 gap-2">
        <legend className="sr-only">{t('Enabled sources', '启用来源')}</legend>
        {providers.map(provider => <label key={provider} className="flex items-center gap-2">
          <input type="checkbox" data-discovery-provider={provider} checked={draft.enabled.includes(provider)}
            onChange={e => change({ ...draft, enabled: e.currentTarget.checked ? [...draft.enabled, provider]
              : draft.enabled.filter(item => item !== provider) })} />
          <span>{providerName(provider, t)}
            {provider === 'skillnet' && draft.manualSkillNet && <span className="ms-1 inline-block text-xs text-muted">{t('Manual HTTP search only', '仅手动 HTTP 搜索')}</span>}
            {provider === 'mcp' && <span className="ms-1 inline-block text-xs text-muted">{t('Listings only', '仅展示')}</span>}
            {provider === 'github' && <span className="ms-1 inline-block text-xs text-muted">{t('Open by URL or owner/repo', '网址或 owner/repo 直达')}</span>}
          </span>
        </label>)}
      </fieldset>
      <div className="mt-5 grid min-w-0 gap-3 border-t border-line pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium">{t('Marketplace repositories', '插件市场仓库')}</h3>
          <button type="button" className="btn btn--sm" id="customization-marketplace-add" disabled={busy}
            onClick={() => change({
              enabled: draft.enabled.includes('marketplace') ? draft.enabled : [...draft.enabled, 'marketplace'],
              marketplaces: [...draft.marketplaces, { format: 'codex', repo: '' }],
            })}>{t('Add repository', '添加仓库')}</button>
        </div>
        {!!draft.marketplaces.length && !draft.enabled.includes('marketplace') &&
          <p className="text-xs text-muted">{t('Enable plugin marketplaces to search these repositories.',
            '启用插件市场后才会检索这些仓库。')}</p>}
        {draft.marketplaces.map(({ repo, format, ref }, index) => <fieldset key={index} disabled={busy}
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg bg-inset p-3">
          <legend className="sr-only">{t('Repository', '仓库')} {index + 1}</legend>
          <Select value={format} disabled={busy} aria-label={t('Marketplace format', '市场格式')}
            options={[{ value: 'codex', label: 'Codex' }, { value: 'claude', label: 'Claude' }]}
            onValueChange={value => editRepo(index, { format: value === 'claude' ? 'claude' : 'codex' })} />
          <input className="input min-w-0 flex-[2_1_11rem]" aria-label={t('GitHub repository', 'GitHub 仓库')}
            value={repo} required placeholder="owner/repo" onChange={e => editRepo(index, { repo: e.currentTarget.value })} />
          <input className="input min-w-0 flex-[1_1_8rem]" value={ref ?? ''} aria-label={t('Branch, tag or commit', '分支、标签或提交号')}
            placeholder={t('Ref (optional)', '版本（选填）')} onChange={e => editRepo(index, { ref: e.currentTarget.value })} />
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => editRepo(index)}>{t('Remove', '移除')}</button>
        </fieldset>)}
      </div>
      {error && <p className="error mt-3" role="alert">{error}</p>}
      <footer className="mt-5 flex flex-wrap justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn" disabled={busy} onClick={close}>{dirty ? t('Cancel', '取消') : t('Done', '完成')}</button>
        <button type="button" className="btn btn--primary" id="customization-discovery-save" disabled={busy || !dirty} onClick={save}>
          {busy ? t('Saving…', '正在保存…') : t('Save sources', '保存来源')}
        </button>
      </footer>
    </>}
  </dialog>;
}
