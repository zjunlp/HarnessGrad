import { useEffect, useState } from 'react';
import { ApiError, getJson, postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import Select from '../../components/primitives/Select';
import type { ImportInput, RegistryDetail, RegistryList, ReleaseSelection, ReleaseIndex, RegistryEntry } from '../../../../../customization/src/registry-contract';
import { problem } from './service';

const root = '/api/preview/library';

function zipContent(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error());
    reader.readAsDataURL(file);
  });
}

type LibraryContext = { runId?: string; projectId?: string };

export default function RegistryPanel({ runId, projectId }: LibraryContext) {
  // Drop pending reviews and publication selections when the active project changes.
  const params = new URLSearchParams();
  if (runId) params.set('runId', runId);
  if (projectId) params.set('projectId', projectId);
  const query = params.size ? '?' + params.toString() : '';
  return <ScopedRegistry key={query} query={query} runId={runId} />;
}

function ScopedRegistry({ query, runId }: { query: string; runId?: string }) {
  const endpoint = (suffix = '') => root + suffix + query;
  const { t, language } = useI18n();
  const [list, setList] = useState<RegistryList>();
  const [kind, setKind] = useState<ImportInput['kind']>(runId ? 'run' : 'github');
  const [scope, setScope] = useState(query ? 'project' : 'private');
  const [source, setSource] = useState('');
  const [ref, setRef] = useState('');
  const [subdir, setSubdir] = useState('');
  const [batch, setBatch] = useState(false);
  const [zipSource, setZipSource] = useState('');
  const [file, setFile] = useState<File>();
  const [index, setIndex] = useState<ReleaseIndex>();
  const [choice, setChoice] = useState('');
  const [selected, setSelected] = useState<Record<string, ReleaseSelection>>({});
  const [confirmedPublic, setConfirmedPublic] = useState(false);
  const [filter, setFilter] = useState('');
  const [detail, setDetail] = useState<RegistryDetail>();
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const state = {
    published: t('Published', '已发布'), draft: t('Review', '待审核'), withdrawn: t('Withdrawn', '已撤回'),
  };
  const scopes = { private: t('Private to this service', '本服务私人目录'), project: t('Current project', '本项目共享目录') };
  const loading = busy || !list;
  const entries = list?.entries.filter(item =>
    [item.id, item.description, item.source, item.subdir, item.author, item.upstream?.id, item.upstreamSource].join(' ').toLowerCase().includes(filter.trim().toLowerCase())) ?? [];

  useEffect(() => {
    const abort = new AbortController();
    getJson<RegistryList>(root + query, { signal: abort.signal }).then(setList).catch(e => {
      if (!abort.signal.aborted) setError(problem(e, t('Could not read the library.', '无法读取插件库。')));
    });
    return () => abort.abort();
  }, [t, query]);

  function editRelease(entry: RegistryEntry, update?: Partial<ReleaseSelection>) {
    setConfirmedPublic(false);
    setSelected(current => {
      const next = { ...current };
      if (!update) delete next[entry.key];
      else next[entry.key] = {
        ...(current[entry.key] ?? {
          key: entry.key, author: entry.author ?? '', license: entry.license ?? '',
          source: entry.upstreamSource?.startsWith('https://') ? entry.upstreamSource
            : entry.kind === 'github' ? entry.source + '/tree/' + entry.commit +
              (entry.subdir ? '/' + entry.subdir.split('/').map(encodeURIComponent).join('/') : '') : '',
        }), ...update,
      };
      return next;
    });
  }

  async function act(action: 'index' | 'release' | 'import' | 'inspect' | 'update' | 'withdraw' | 'publish' | 'refresh', key?: string) {
    if (busy) return;
    setError('');
    setMessage('');
    setBusy(true);
    try {
      if (action === 'index') {
        setChoice('');
        setIndex(undefined);
        setIndex(await postJson<ReleaseIndex>(root + '/index', { source: source.trim() }));
        return;
      }
      if (action === 'release') {
        const response = await fetch(endpoint('/release'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirmedPublic, selected: Object.values(selected) }),
        });
        if (!response.ok) throw new ApiError(response.status, await response.json());
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = 'harnessgrad-release.zip';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
        setConfirmedPublic(false);
        setSelected({});
        setMessage(t('Local release downloaded. Review the ZIP before hosting it.', '发版包已下载到本机。请在托管前复核内容。'));
        return;
      }
      if (action === 'inspect') {
        const next = await getJson<RegistryDetail>(endpoint('/' + key));
        setReviewed(false);
        setDetail(next);
        return;
      }
      let result: RegistryList;
      if (action === 'refresh') result = await getJson<RegistryList>(endpoint());
      else if (action === 'import') {
        const value = kind === 'zip' ? await zipContent(file!) : kind === 'run' ? runId : source.trim();
        result = await postJson<RegistryList>(endpoint('/import'), {
          kind, scope, source: value, zipSource: kind === 'zip' ? zipSource.trim() : undefined, ref: kind === 'github' ? ref.trim() : undefined,
          subdir: kind === 'run' || kind === 'index' ? undefined : subdir.trim(), batch: kind === 'run' || batch,
          name: kind === 'index' ? choice : undefined,
          sha256: kind === 'index' ? index?.entries.find(row => row.name === choice)?.sha256 : undefined,
        });
      } else {
        result = await postJson<RegistryList>(endpoint('/' + key + '/' + action),
          action === 'publish' ? { reviewed } : {});
      }
      setList(result);
      setSelected({});
      setConfirmedPublic(false);
      setDetail(undefined);
      setReviewed(false);
      setFilter('');
      if (result.created) {
        const count = result.created.length;
        setMessage(count ? t('Drafts ready for review', '新增待审核版本') + ' · ' + count
          : t('The source files have not changed.', '来源文件没有变化。'));
      }
      if (action === 'publish') setMessage(t('Available for new runs.', '新定制可以选用此版本。'));
      if (action === 'withdraw') setMessage(t('Withdrawn. The record remains in history.', '已撤回，历史记录仍保留。'));
    } catch (e) {
      setError(problem(e, t('Could not complete the library action.', '插件库操作未完成。')));
    } finally {
      setBusy(false);
    }
  }

  if (detail) {
    const { entry, skill } = detail;
    return <section className="grid min-w-0 gap-4 text-sm [overflow-wrap:anywhere]">
      <button className="btn btn--sm justify-self-start" type="button" disabled={busy}
        onClick={() => { setDetail(undefined); setError(''); }}>← {t('All versions', '全部版本')}</button>
      <div className="grid gap-1">
        <h3 className="text-base font-semibold">{entry.name} · {entry.version}</h3>
        <p>{scopes[entry.scope]} · {state[entry.state]} · {entry.license ?? t('Verify usage rights', '需核实使用授权')}</p>
        <p className="font-mono text-xs text-muted">{entry.id}</p>
        <p className="font-mono text-xs text-muted">{[entry.source, entry.subdir, entry.ref, entry.upstreamVersion, entry.commit, entry.upstreamSource, entry.author, entry.sha256 && 'SHA-256 ' + entry.sha256].filter(Boolean).join(' · ')}</p>
      </div>
      {(entry.componentSha256 || entry.upstream || skill.derivedFrom || skill.entry || skill.runtime || skill.requires?.length || skill.history?.length) &&
        <details open className="min-w-0 rounded-lg border border-line p-3">
          <summary className="cursor-pointer font-medium">{t('Provenance and requirements', '上游来源、派生历史和依赖')}</summary>
          <pre className="mt-2 max-h-72 overflow-auto text-xs/5 whitespace-pre-wrap">
            {JSON.stringify({ upstream: entry.upstream, ...entry.component, componentSha256: entry.componentSha256 }, null, 2)}
          </pre>
        </details>}
      {Object.entries({ 'SKILL.md': skill.markdown, ...skill.files }).map(([path, content]) =>
        <details key={path} open={path === 'SKILL.md'} className="min-w-0 rounded-lg border border-line p-3">
          <summary className="cursor-pointer font-mono font-medium">{path}</summary>
          <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-inset p-3 text-xs/5 whitespace-pre-wrap">{content}</pre>
        </details>)}
      {entry.state === 'draft' && <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={reviewed} onChange={e => setReviewed(e.currentTarget.checked)} />
        {t('I reviewed the instructions, scripts and license. I have permission to use and distribute this version in the selected scope.',
          '我已检查指令、脚本及许可，有权在所选范围内使用和分发此版本。')}
      </label>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {entry.state === 'draft' && <button type="button" className="btn btn--primary" disabled={!reviewed || busy}
          onClick={() => act('publish', entry.key)}>{t('Publish to ', '发布至') + scopes[entry.scope]}</button>}
        {entry.state === 'published' && <a className="btn" href={endpoint('/' + entry.key + '/download')} download>
          {t('Download ZIP', '下载 ZIP')}</a>}
        {(entry.kind === 'github' || entry.kind === 'local' || entry.kind === 'index') &&
          <button type="button" className="btn" disabled={busy} onClick={() => act('update', entry.key)}>
            {t('Check for updates', '检查更新')}</button>}
        {entry.state !== 'withdrawn' && <button type="button" className="btn btn--ghost" disabled={busy}
          onClick={() => act('withdraw', entry.key)}>{t('Withdraw version', '撤回此版本')}</button>}
      </div>
    </section>;
  }

  return <section className="grid min-w-0 gap-5 text-sm [overflow-wrap:anywhere]" aria-busy={loading}>
    <form className="grid min-w-0 gap-3 rounded-xl border border-line p-4" onSubmit={e => { e.preventDefault(); void act('import'); }}>
      <h3 className="font-semibold">{t('Import for review', '导入待审核版本')}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={kind} disabled={busy} aria-label={t('Source', '来源')} options={[
          { value: 'github', label: 'GitHub' }, { value: 'zip', label: 'ZIP' },
          { value: 'index', label: t('Public index', '公开索引') },
          { value: 'local', label: t('Local folder', '本机文件夹') },
          ...(runId ? [{ value: 'run', label: t('Current delivery', '本次交付') }] : []),
        ]} onValueChange={value => { setKind(value as ImportInput['kind']); setSource(''); setSubdir(''); setFile(undefined); setZipSource(''); setChoice(''); setIndex(undefined); }} />
        <Select value={scope} disabled={busy} aria-label={t('Publication scope', '发布范围')}
          options={Object.entries(scopes).filter(([value]) => value === 'private' || list?.projectId).map(([value, label]) => ({ value, label }))} onValueChange={setScope} />
      </div>
      {kind === 'zip' && <input type="file" accept=".zip" required aria-label={t('ZIP file', 'ZIP 文件')}
        className="w-full" onChange={e => setFile(e.currentTarget.files?.[0])} />}
      {kind === 'zip' && <label className="grid gap-1 text-xs text-muted">
        {t('Stable source label for future updates (optional)', 'ZIP 来源标识（选填，更新时复用同一标识）')}
        <input className="input w-full" placeholder="team-docs" value={zipSource} onChange={e => setZipSource(e.currentTarget.value)} />
      </label>}
      {(kind === 'github' || kind === 'local') && <label className="grid gap-1 text-xs text-muted">
        {kind === 'github' ? t('Public repository', '公开仓库') : t('Folder inside HG_PREVIEW_IMPORT_DIR', 'HG_PREVIEW_IMPORT_DIR 下的目录')}
        <input required className="input w-full" value={source} onChange={e => setSource(e.currentTarget.value)}
          placeholder={kind === 'github' ? 'https://github.com/owner/repo' : 'my-skills'} />
      </label>}
      {kind === 'github' && <label className="grid gap-1 text-xs text-muted">
        {t('Branch, tag or commit (optional)', '分支、标签或提交号（选填）')}
        <input className="input w-full" value={ref} placeholder="HEAD" onChange={e => setRef(e.currentTarget.value)} />
      </label>}
      {kind === 'index' && <>
        <label className="grid gap-1 text-xs text-muted">{t('Public index URL', '公开索引地址')}
          <input required className="input w-full" type="url" placeholder="https://example.org/skills/index.json"
            value={source} disabled={busy} onChange={e => { setSource(e.currentTarget.value); setChoice(''); setIndex(undefined); }} />
        </label>
        <button className="btn btn--sm justify-self-start" type="button" disabled={busy || !source.trim()}
          onClick={() => act('index')}>{t('View index', '查看索引')}</button>
        {index?.entries.map(row => <label className="flex items-start gap-2" key={row.name}>
          <input type="radio" className="mt-1" name="index-item" value={row.name} required checked={choice === row.name}
            onChange={() => setChoice(row.name)} />
          <span className="grid min-w-0 gap-1 text-xs">
            <strong>{row.name} · {row.version}</strong><span>{row.description}</span>
            <span>{row.author} · {row.license} · {row.source}</span>
            <span className="font-mono text-muted">SHA-256 {row.sha256}</span>
          </span>
        </label>)}
      </>}
      {kind !== 'run' && kind !== 'index' && <>
        <label className="grid gap-1 text-xs text-muted">{t('Subfolder (optional)', '子目录（选填）')}
          <input className="input w-full" value={subdir} placeholder="skills/example" onChange={e => setSubdir(e.currentTarget.value)} />
        </label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={batch} onChange={e => setBatch(e.currentTarget.checked)} />
          {t('Collect all skills in this folder', '批量收录目录内所有技能')}</label>
      </>}
      <p className="text-xs text-muted">{scope === 'project'
        ? t('After review, only this project can discover the version. Drafts stay on this service.',
          '草稿保留在本服务，审核发布后仅本项目可以选用。')
        : t('After review, all projects on this service can use your private version. No public upload.',
          '审核发布后，本服务的所有项目均可使用私人版本。不会上传到公开平台。')}</p>
      <button className="btn btn--primary justify-self-start" disabled={loading || (kind === 'zip' && !file) || (kind === 'index' && !choice)} type="submit">
        {busy ? t('Working…', '正在处理…') : t('Import drafts', '导入草稿')}</button>
    </form>
    {message && <p role="status" className="text-accent-ink">{message}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="grid min-w-0 gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{t('Versions', '版本历史')} · {list?.entries.length ?? 0}</h3>
        <button className="btn btn--sm btn--ghost" type="button" disabled={busy} onClick={() => act('refresh')}>{t('Refresh', '刷新')}</button>
      </div>
      {!!list?.entries.length && <input className="input w-full" type="search" value={filter}
        placeholder={t('Find by name or source', '按名称或来源查找')} aria-label={t('Filter versions', '筛选版本')}
        onChange={e => setFilter(e.currentTarget.value)} />}
      <ul className="min-w-0 divide-y divide-line">
        {entries.map(entry => <li key={entry.key} className="grid gap-1 pb-2">
          <button type="button" disabled={busy} onClick={() => act('inspect', entry.key)}
            className="grid w-full min-w-0 gap-1 rounded-lg px-2 py-3 text-start hover:bg-inset">
            <span className="flex flex-wrap items-center gap-2">
              <strong>{entry.name}</strong> <span className="text-xs text-muted">{entry.version} · {scopes[entry.scope]}</span>
              <span className={'badge ms-auto ' + (entry.state === 'published' ? 'badge--ok' : '')}>{state[entry.state]}</span>
            </span>
            <span className="line-clamp-2 text-sm text-muted">{entry.description}</span>
            <span className="text-xs text-muted">{new Date(entry.createdAt).toLocaleString(language)} · {[entry.source, entry.subdir, entry.ref, entry.upstreamVersion].filter(Boolean).join(' · ')}</span>
          </button>
          {entry.state === 'published' && <label className="flex items-center gap-2 px-2 text-xs">
            <input type="checkbox" disabled={busy} checked={!!selected[entry.key]}
              onChange={e => editRelease(entry, e.currentTarget.checked ? {} : undefined)} />
            {t('Include in public release', '选入公开发版包')}
          </label>}
        </li>)}
      </ul>
      {list && !entries.length && <p className="py-4 text-center text-muted">{filter ? t('No matches.', '没有匹配的版本。')
        : t('Your imported versions will appear here.', '已导入的版本会显示在这里。')}</p>}
    </div>
    {!!Object.keys(selected).length && <form className="grid min-w-0 gap-3 rounded-xl border border-line p-4"
      onSubmit={e => { e.preventDefault(); void act('release'); }}>
      <h3 className="font-semibold">{t('Prepare a public release', '准备公开发版')}</h3>
      {list?.entries.filter(e => selected[e.key]).map(entry => <fieldset key={entry.key} disabled={busy} className="grid min-w-0 gap-2">
        <legend>{entry.name} · {entry.version} · {scopes[entry.scope]}</legend>
        {(['author', 'license', 'source'] as const).map(field =>
          <label key={field} className="grid gap-1 text-xs text-muted">
            {{ author: t('Author', '作者'), license: t('License', '许可'), source: t('Public HTTPS source', '公开 HTTPS 来源') }[field]}
            <input required type={field === 'source' ? 'url' : 'text'} className="input w-full"
              value={selected[entry.key][field]} readOnly={field === 'license' && !!entry.license}
              onChange={e => editRelease(entry, { [field]: e.currentTarget.value })} />
          </label>)}
      </fieldset>)}
      <label className="flex items-start gap-2">
        <input type="checkbox" required disabled={busy} className="mt-1" checked={confirmedPublic}
          onChange={e => setConfirmedPublic(e.currentTarget.checked)} />
        {t('I reviewed all selected files and have permission to publish them publicly under these licenses.',
          '我已检查每个选中版本的全部文件，确认有权按所列许可公开发布。')}
      </label>
      <button className="btn btn--primary justify-self-start" type="submit" disabled={busy || !confirmedPublic}>
        {t('Download release ZIP', '下载公开发版包')}</button>
      <p className="text-xs text-muted">{t('Hosting is manual. Unpack and upload index.json and its ZIP files together.',
        '只下载到本机。解压后可将 index.json 与各 ZIP 一起托管。')}</p>
    </form>}
  </section>;
}
