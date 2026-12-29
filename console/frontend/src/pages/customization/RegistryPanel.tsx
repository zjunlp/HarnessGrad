import { attachmentPreview } from './fileTransport.ts';
import { useEffect, useRef, useState } from 'react';
import { ApiError, getJson, postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import Select from '../../components/primitives/Select';
import type { ImportInput, RegistryDetail, RegistryInspection, RegistryList, ReleaseSelection, ReleaseIndex, RegistryEntry } from '../../../../../customization/src/registry-contract';
import { isLicenseConflict } from '../../../../../customization/src/registry-contract';
import { componentKinds, type ComponentFields } from '../../../../../customization/src/component-contract';
import { HARNESSES, harnessName, mcpPaths, supportsMcp, type Harness } from '../../../../../customization/src/harness';
import { ComponentFilters, SourcePath } from './CustomizationCatalog';
import { catalogPlugin, componentLabel, componentUsage, groupComponents, harnessLimit, licenseLabel, matchesComponent, requiredHarness } from './componentTypes';
import ImportInventoryView, { AvailabilityBadge, AvailabilityReasons, Dependencies } from './ImportInventoryView';
import { availabilityLabel, canDistribute, canStage, importSummary } from './importInventory';
import DiscoverySource from './DiscoverySource';
import LicensePanel from './ComponentLicense';
import PluginHeading from './PluginHeading';
import RegistryInspectionView from './RegistryInspectionView';
import { selectedImport } from './registryInspection';
import { problem } from './service';

const root = '/api/customization/library';

function zipContent(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error());
    reader.readAsDataURL(file);
  });
}

type LibraryContext = { runId?: string; projectId?: string; harness?: Harness };

// Exporting a portable service does not require a local installation of the target CLI.
const mcpTargets = HARNESSES.filter(supportsMcp).map(value => ({
  value, label: harnessName(value), detail: mcpPaths(value).archive,
}));

export function ComponentDownload({ href, component, harness }: {
  href: string; component: ComponentFields; harness?: Harness;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<string>();
  const portable = component.kind === 'mcp' && !requiredHarness(component);
  const target = mcpTargets.find(item => item.value === (choice ?? harness)) ?? mcpTargets[0];
  const url = portable ? href + (href.includes('?') ? '&' : '?') + 'harness=' + target.value : href;
  return <>
    {portable && <Select id="customization-library-download-harness" options={mcpTargets} detailsInMenu
      aria-label={t('Target harness for component ZIP', '组件 ZIP 的目标底座')}
      value={target.value} onValueChange={setChoice} />}
    <a className="btn" href={url} download>{t('Download component ZIP', '下载组件 ZIP')}</a>
  </>;
}

export function releaseLicenseName(license?: string) {
  return isLicenseConflict(license) ? '' : license ?? '';
}

export default function RegistryPanel({ runId, projectId, harness }: LibraryContext) {
  // Drop pending reviews and publication selections when the active project changes.
  const params = new URLSearchParams();
  if (runId) params.set('runId', runId);
  if (projectId) params.set('projectId', projectId);
  const query = params.size ? '?' + params.toString() : '';
  return <ScopedRegistry key={query} query={query} runId={runId} harness={harness} />;
}

function ScopedRegistry({ query, runId, harness }: { query: string; runId?: string; harness?: Harness }) {
  const endpoint = (suffix = '') => root + suffix + query;
  const { t, language } = useI18n();
  const [list, setList] = useState<RegistryList>();
  const [kind, setKind] = useState<ImportInput['kind']>(runId ? 'run' : 'github');
  const [scope, setScope] = useState<'project' | 'private'>(query ? 'project' : 'private');
  const [source, setSource] = useState('');
  const [ref, setRef] = useState('');
  const [subdir, setSubdir] = useState('');
  const [batch, setBatch] = useState(false);
  const [zipSource, setZipSource] = useState('');
  const [file, setFile] = useState<File>();
  const [index, setIndex] = useState<ReleaseIndex>();
  const [choice, setChoice] = useState('');
  const [inspection, setInspection] = useState<RegistryInspection>();
  const [picked, setPicked] = useState(new Set<string>());
  const [selected, setSelected] = useState<Record<string, ReleaseSelection>>({});
  const [confirmedPublic, setConfirmedPublic] = useState(false);
  const [filter, setFilter] = useState('');
  const [filterKind, setFilterKind] = useState('');
  const [detail, setDetail] = useState<RegistryDetail>();
  const openKey = useRef(detail?.entry.key);
  openKey.current = detail?.entry.key;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const state = {
    published: t('Published', '已发布'), draft: t('Draft', '草稿'), withdrawn: t('Withdrawn', '已撤回'),
  };
  const localProject = list?.projectUse === 'self';
  const scopes = { private: t('All my projects', '本人所有项目'), project: localProject
    ? t('This project only', '仅本人当前项目') : t('Shared project library', '项目共享目录') };
  const sources = { github: 'GitHub', zip: 'ZIP', index: t('Public index', '公开索引'),
    local: t('Local folder', '本机文件夹'), run: t('Delivery', '运行交付包') };
  const loading = busy || !list;
  const entries = list?.entries.filter(item => matchesComponent(item, filterKind, filter, t,
    [item.kind, sources[item.kind], item.subdir, item.upstream?.id, item.upstreamSource, scopes[item.scope],
      state[item.state], availabilityLabel(item.availability, t, item.state), ...(item.availability?.reasons ?? [])])) ?? [];
  const groups = groupComponents<RegistryEntry>(entries, catalogPlugin, item => item.scope);

  function clearInspection() {
    setInspection(undefined);
    setPicked(new Set());
  }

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
          key: entry.key, author: entry.author ?? '', license: releaseLicenseName(entry.license),
          source: entry.upstreamSource?.startsWith('https://') ? entry.upstreamSource
            : entry.kind === 'github' ? entry.source + '/tree/' + entry.commit +
              (entry.subdir ? '/' + entry.subdir.split('/').map(encodeURIComponent).join('/') : '') : '',
        }), ...update,
      };
      return next;
    });
  }

  async function act(action: 'index' | 'release' | 'preview' | 'import' | 'inspect' | 'update' | 'withdraw' | 'publish' | 'refresh', key?: string) {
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
        setList(current => current && {
          ...current, entries: current.entries.map(item => item.key === next.entry.key ? next.entry : item),
        });
        if (selected[next.entry.key] &&
          (next.entry.state !== 'published' || !canDistribute(next.entry) || !next.allowedUses?.includes('public'))) {
          editRelease(next.entry);
        }
        setDetail(next);
        return;
      }
      let result: RegistryList;
      if (action === 'refresh') result = await getJson<RegistryList>(endpoint());
      else if (action === 'import' || action === 'preview') {
        const value = kind === 'zip' ? await zipContent(file!) : kind === 'run' ? runId! : source.trim();
        const input: ImportInput = {
          kind, scope, source: value, zipSource: kind === 'zip' ? zipSource.trim() : undefined, ref: kind === 'github' ? ref.trim() : undefined,
          subdir: kind === 'run' || kind === 'index' ? undefined : subdir.trim(),
          batch: action === 'preview' ? undefined : kind === 'run' || batch,
          name: kind === 'index' ? choice : undefined,
          sha256: kind === 'index' ? index?.entries.find(row => row.name === choice)?.sha256 : undefined,
        };
        if (action === 'preview') {
          const preview = await postJson<RegistryInspection>(endpoint('/inspect'), input);
          setInspection(preview);
          setPicked(new Set());
          return;
        }
        const body = inspection ? selectedImport(input, inspection, picked) : input;
        if (!body) {
          setError(t('Select at least one component from the preview.', '请从预览中选择至少一个组件。'));
          return;
        }
        result = await postJson<RegistryList>(endpoint('/import'), body);
        clearInspection();
      } else {
        result = await postJson<RegistryList>(endpoint('/' + key + '/' + action), {});
      }
      setList(result);
      setSelected({});
      setConfirmedPublic(false);
      setDetail(undefined);
      setFilter('');
      setFilterKind('');
      if (result.created) setMessage(importSummary(result.created, result.entries, t));
      if (action === 'publish') setMessage(t('Version published.', '版本已发布。'));
      if (action === 'withdraw') setMessage(t('Withdrawn. The record remains in history.', '已撤回，历史记录仍保留。'));
    } catch (e) {
      setError(problem(e, t('Could not complete the library action.', '插件库操作未完成。')));
    } finally {
      setBusy(false);
    }
  }

  if (detail) {
    const { entry, skill } = detail;
    const type = skill.kind ?? entry.component?.kind;
    const path = skill.entry ?? entry.component?.entry;
    const plugin = catalogPlugin(entry) ?? skill.plugin;
    const distribute = canDistribute(entry);
    const project = entry.scope === 'project' && !localProject;
    const permitted = detail.allowedUses?.includes('self');
    const publishUse = entry.scope === 'private' ? 'trial' : project ? 'project' : 'self';
    const pendingReview = canStage(entry) && entry.state === 'draft' && detail.allowedUses?.includes(publishUse);
    return <section className="grid min-w-0 gap-4 text-sm [overflow-wrap:anywhere]">
      <button className="btn btn--sm justify-self-start" type="button" disabled={busy}
        onClick={() => { setDetail(undefined); setError(''); }}>← {t('All versions', '全部版本')}</button>
      {plugin && <PluginHeading plugin={plugin} expandGaps />}
      <div className="grid gap-1">
        <h3 className="flex flex-wrap items-center gap-2 text-base font-semibold">
          {entry.name} <span className="text-xs font-normal text-muted">{t('Component version', '组件版本')} {entry.version}</span>
          <span className="badge">{componentLabel(type, t)}</span>
          {harnessLimit(skill, t) && <span className="text-xs font-normal text-muted">{harnessLimit(skill, t)}</span>}
          <AvailabilityBadge availability={entry.availability} state={entry.state} />
        </h3>
        <p>{entry.description}</p>
        {!distribute ? <div className="grid gap-1 rounded-lg bg-inset p-3">
          <p className="text-xs font-medium">{canStage(entry)
            ? t('After review, you can use this component in customization. Check dependencies before a trial. Direct download and public release are unavailable.',
              '审核发布后可在定制中选用。试用前需核对依赖，暂不能直接下载或公开发版。')
            : t('Unavailable for customization or distribution.', '暂不能用于定制或发版。')}</p>
          <AvailabilityReasons availability={entry.availability} />
        </div> : <p>{componentUsage(type, t)}</p>}
        {path && <p>{t('Entry file', '入口文件')} <code>{path}</code></p>}
        <p className="flex flex-wrap gap-x-3 text-xs text-muted">
          <span>{scopes[entry.scope]}</span><span>{state[entry.state]}</span>
          <span>{licenseLabel(entry.license, t) ?? t('No license declaration', '未注明许可')}</span>
        </p>
        <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs text-muted">
          <dt>{t('Component ID', '组件标识')}</dt><dd><code>{entry.id}</code></dd>
          <dt>{sources[entry.kind]}</dt><dd><SourcePath origin={entry} /></dd>
          {entry.author && <><dt>{t('Author', '作者')}</dt><dd>{entry.author}</dd></>}
          {entry.subdir && <><dt>{t('Subfolder', '子目录')}</dt><dd><code>{entry.subdir}</code></dd></>}
          {entry.ref && <><dt>{t('Git ref', 'Git 引用')}</dt><dd><code>{entry.ref}</code></dd></>}
          {entry.discovery && <><dt>{t('Discovered via', '发现渠道')}</dt><dd><DiscoverySource candidate={entry.discovery} /></dd></>}
          {entry.commit && <><dt>{t('Commit', '提交号')}</dt><dd><code>{entry.commit}</code></dd></>}
          {entry.upstreamVersion && <><dt>{t('Upstream component version', '上游组件版本')}</dt><dd>{entry.upstreamVersion}</dd></>}
          {entry.upstreamSource && <><dt>{t('Upstream source', '上游来源')}</dt>
            <dd><SourcePath origin={{ ...entry, source: entry.upstreamSource }} /></dd></>}
          {skill.derivedFrom && <><dt>{t('Derived from', '改编自')}</dt><dd><SourcePath origin={skill.derivedFrom} /></dd></>}
          {entry.sha256 && <><dt>SHA-256</dt><dd><code>{entry.sha256}</code></dd></>}
        </dl>
      </div>
      <LicensePanel selector={{ key: entry.key, ...(entry.projectId && { projectId: entry.projectId }) }}
        onRefresh={() => {
          // A save can finish after the user has already opened a different version.
          if (openKey.current !== entry.key) return;
          setDetail({ ...detail, allowedUses: [] });
          void act('inspect', entry.key);
        }} />
      {project && !detail.allowedUses?.includes('project') &&
        <p className="text-xs text-warn">{t('Check the license for project sharing.', '请核对项目共享所需的许可依据。')}</p>}
      {!permitted && (entry.hasOriginals || entry.state === 'published' || localProject && entry.scope === 'project') &&
        <p className="text-xs text-warn">{t('Check the license for personal use.', '请核对本人自用所需的许可依据。')}</p>}
      <ImportInventoryView component={skill} inventory={entry.inventory}
        originals={permitted && entry.hasOriginals ? endpoint('/' + entry.key + '/originals') : undefined} />
      {(entry.componentSha256 || entry.upstream || skill.derivedFrom || skill.entry || skill.runtime || skill.requires?.length || skill.history?.length) &&
        <details className="min-w-0 rounded-lg border border-line p-3">
          <summary className="cursor-pointer font-medium">{t('Provenance and requirements', '上游来源、派生历史和依赖')}</summary>
          <pre className="mt-2 max-h-72 overflow-auto text-xs/5 whitespace-pre-wrap">
            {JSON.stringify({ upstream: entry.upstream, ...entry.component, componentSha256: entry.componentSha256 }, null, 2)}
          </pre>
        </details>}
      <h4 className="font-medium">{t('Component contents', '组件内容')}</h4>
      {Object.entries({ 'SKILL.md': skill.markdown, ...skill.files }).map(([file, content]) =>
        <details key={file} open={file === 'SKILL.md' || file === path} className="min-w-0 rounded-lg border border-line p-3">
          <summary className="cursor-pointer font-mono font-medium">{file}</summary>
          <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-inset p-3 text-xs/5 whitespace-pre-wrap break-all">
            {attachmentPreview(content, skill.fileEncodings?.[file])}
          </pre>
        </details>)}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {pendingReview && <button type="button" className="btn btn--primary" disabled={busy}
          onClick={() => act('publish', entry.key)}>{t('Publish to ', '发布至') + scopes[entry.scope]}</button>}
        {permitted && distribute && entry.state === 'published' && <ComponentDownload href={endpoint('/' + entry.key + '/download')}
          component={{ kind: type, runtime: skill.runtime ?? entry.component?.runtime }} harness={harness} />}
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
        <Select id="customization-library-source" value={kind} disabled={busy} aria-label={t('Source', '来源')} options={[
          { value: 'github', label: sources.github }, { value: 'zip', label: sources.zip },
          { value: 'index', label: sources.index }, { value: 'local', label: sources.local },
          ...(runId ? [{ value: 'run', label: t('Current delivery', '本次交付') }] : []),
        ]} onValueChange={value => {
          setKind(value as ImportInput['kind']);
          setSource(''); setSubdir(''); setFile(undefined); setZipSource(''); setChoice(''); setIndex(undefined);
          setRef(''); setBatch(false); clearInspection();
        }} />
        <Select value={scope} disabled={busy} aria-label={t('Publication scope', '发布范围')}
          options={Object.entries(scopes).filter(([value]) => value === 'private' || list?.projectId).map(([value, label]) => ({ value, label }))}
          onValueChange={value => setScope(value === 'project' ? 'project' : 'private')} />
      </div>
      {kind === 'zip' && <input type="file" accept=".zip" required aria-label={t('ZIP file', 'ZIP 文件')}
        className="w-full" disabled={busy} onChange={e => { clearInspection(); setFile(e.currentTarget.files?.[0]); }} />}
      {kind === 'zip' && <label className="grid gap-1 text-xs text-muted">
        {t('Stable source label for future updates (optional)', 'ZIP 来源标识（选填，更新时复用同一标识）')}
        <input className="input w-full" placeholder="team-docs" disabled={busy} value={zipSource}
          onChange={e => { clearInspection(); setZipSource(e.currentTarget.value); }} />
      </label>}
      {(kind === 'github' || kind === 'local') && <label className="grid gap-1 text-xs text-muted">
        {kind === 'github' ? t('Public repository', '公开仓库') : t('Folder inside HG_CUSTOMIZATION_IMPORT_DIR', 'HG_CUSTOMIZATION_IMPORT_DIR 下的目录')}
        <input required className="input w-full" disabled={busy} value={source} onChange={e => { clearInspection(); setSource(e.currentTarget.value); }}
          placeholder={kind === 'github' ? 'https://github.com/owner/repo' : 'my-components'} />
      </label>}
      {kind === 'github' && <label className="grid gap-1 text-xs text-muted">
        {t('Branch, tag or commit (optional)', '分支、标签或提交号（选填）')}
        <input className="input w-full" disabled={busy} value={ref} placeholder="HEAD" onChange={e => { clearInspection(); setRef(e.currentTarget.value); }} />
      </label>}
      {kind === 'index' && <>
        <label className="grid gap-1 text-xs text-muted">{t('Public index URL', '公开索引地址')}
          <input required className="input w-full" type="url" placeholder="https://example.org/skills/index.json"
            value={source} disabled={busy} onChange={e => { setSource(e.currentTarget.value); setChoice(''); setIndex(undefined); }} />
        </label>
        <button className="btn btn--sm justify-self-start" type="button" disabled={busy || !source.trim()}
          onClick={() => act('index')}>{t('View index', '查看索引')}</button>
        {index && groupComponents(index.entries, row => row.plugin).map(({ plugin, items }) => <div key={items[0].name} className="grid gap-2">
          {plugin && <PluginHeading plugin={plugin} />}
          {items.map(row => <div key={row.name} className="grid min-w-0 gap-1">
            <label className="flex items-start gap-2">
              <input type="radio" className="mt-1" name="index-item" value={row.name} required checked={choice === row.name}
                onChange={() => setChoice(row.name)} />
              <span className="grid min-w-0 gap-1 text-xs">
                <strong>{row.name} {row.version} {row.component && <span className="badge">{componentLabel(row.component.kind, t)}</span>}</strong>
                <span>{row.description}</span>
                {row.component?.entry && <span>{harnessLimit(row.component, t)} <code>{row.component.entry}</code></span>}
                <span>{row.author} {licenseLabel(row.license, t)} {row.source}</span>
                <span className="font-mono text-muted">SHA-256 {row.sha256}</span>
              </span>
            </label>
            {row.component && <div className="ms-5"><Dependencies component={row.component} /></div>}
          </div>)}
        </div>)}
      </>}
      {kind !== 'run' && kind !== 'index' && <>
        <label className="grid gap-1 text-xs text-muted">{t('Subfolder (optional)', '子目录（选填）')}
          <input className="input w-full" disabled={busy} value={subdir} placeholder="components/example"
            onChange={e => { clearInspection(); setSubdir(e.currentTarget.value); }} />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn btn--sm" id="customization-inspect-source" type="button"
            disabled={loading || (kind === 'zip' ? !file : !source.trim())} onClick={() => act('preview')}>
            {inspection ? t('Refresh preview', '刷新预览') : t('Preview and choose components', '预览插件并选择组件')}
          </button>
          {inspection ? <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={clearInspection}>
            {t('Close preview', '关闭预览')}
          </button> : <label className="flex items-center gap-2 text-xs text-muted">
            <input type="checkbox" disabled={busy} checked={batch} onChange={e => setBatch(e.currentTarget.checked)} />
            {t('Import all components in this folder', '批量导入目录内所有组件')}
          </label>}
        </div>
        {inspection && <RegistryInspectionView inspection={inspection} picked={picked} onPick={setPicked} busy={busy} />}
        <details className="text-xs text-muted">
          <summary className="cursor-pointer text-accent-ink">{t('Component types and files', '组件类型与文件结构')}</summary>
          <p className="mt-2">{t('Declare the type in component.json next to SKILL.md. Without a declaration, the component is a Skill.',
            '在 SKILL.md 同级的 component.json 中声明类型。未声明时按技能导入。')}</p>
          <code className="my-2 block rounded-lg bg-inset p-2">{'{"kind":"template","entry":"assets/form.csv"}'}</code>
          <p className="mb-2">{t('Use references/ for references, assets/ for templates and scripts/*.py for tools and MCP servers. Mention the entry path in SKILL.md for references, templates and tools.',
            '资料放在 references/，模板放在 assets/，工具和 MCP 服务使用 scripts/ 下的 .py 文件。资料、模板和工具的入口路径还需写进 SKILL.md 正文。')}</p>
          <p className="mb-2">{t('Keep relative paths for text templates and data files. Check the file list to see what will be installed. Binary files show their size and SHA-256.',
            '文本模板和数据文件可以保留相对路径。请在清单中核对哪些文件会安装。二进制附件显示大小和 SHA-256。')}</p>
          <p className="mb-2">{t('Imported Skills can include offline Node.js helpers (.mjs or .cjs) in scripts/, lib/, src/ or helpers/.',
            '导入的技能可以在 scripts/、lib/、src/ 或 helpers/ 下附带离线 Node.js 辅助脚本（.mjs 或 .cjs）。')}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
            {componentKinds.map(value => <div className="contents" key={value}>
              <dt><code>{value}</code></dt>
              <dd><strong className="me-2">{componentLabel(value, t)}</strong>{componentUsage(value, t)}</dd>
            </div>)}
          </dl>
        </details>
      </>}
      <p className="text-xs text-muted">{scope === 'project'
        ? localProject ? t('Only your sessions in this project can use this version.', '仅本人在当前项目中的会话可用。')
          : t('Other operators can access published files through the shared library.', '其他使用者可以通过共享库访问已发布的文件。')
        : t('All projects on this service can use published versions that pass the checks. No public upload.',
          '通过检查并发布的私人版本可供本服务的所有项目使用，不会上传到公开平台。')}</p>
      <button className="btn btn--primary justify-self-start" disabled={loading || (kind === 'zip' && !file) ||
        (kind === 'index' && !choice) || (!!inspection && !picked.size)} type="submit">
        {busy ? t('Working…', '正在处理…') : inspection
          ? t(`Import ${picked.size} selected as drafts`, `导入选中的 ${picked.size} 个组件为草稿`)
          : t('Import drafts', '导入草稿')}</button>
    </form>
    {message && <p role="status" className="text-accent-ink">{message}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="grid min-w-0 gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{t('Versions', '版本历史')} {entries.length}</h3>
        <button className="btn btn--sm btn--ghost" type="button" disabled={busy} onClick={() => act('refresh')}>{t('Refresh', '刷新')}</button>
      </div>
      {!!list?.entries.length && <ComponentFilters id="customization-library" filter={filter} onFilter={setFilter}
        kind={filterKind} onKind={setFilterKind} />}
      <div className="min-w-0 divide-y divide-line">
        {groups.map(({ plugin, items }) => <div key={items[0].key}>
          {plugin && <div className="pt-3"><PluginHeading plugin={plugin} /></div>}
          <ul className="min-w-0 divide-y divide-line">
            {items.map(entry => <li key={entry.key} className="grid gap-1 pb-2" data-kind={entry.component?.kind ?? 'skill'}>
              <button type="button" disabled={busy} onClick={() => act('inspect', entry.key)}
                className="grid w-full min-w-0 gap-1 rounded-lg px-2 py-3 text-start hover:bg-inset">
                <span className="flex flex-wrap items-center gap-2">
                  <strong>{entry.name}</strong> <span className="text-xs text-muted">{plugin && t('Component version ', '组件版本 ')}{entry.version}</span>
                  <span className="badge">{componentLabel(entry.component?.kind, t)}</span>
                  <span className="ms-auto text-xs text-muted">{state[entry.state]}</span>
                  <AvailabilityBadge availability={entry.availability} state={entry.state} />
                </span>
                <span className="line-clamp-2 text-sm text-muted">{entry.description}</span>
                <span className="flex flex-wrap gap-x-2 text-xs text-muted">
                  <span>{scopes[entry.scope]}</span>
                  <span>{sources[entry.kind]}</span>
                  {harnessLimit(entry.component, t)}
                  <time>{new Date(entry.createdAt).toLocaleString(language)}</time>
                </span>
                <span className="text-xs text-muted">{[entry.source, entry.subdir, entry.ref, entry.upstreamVersion].filter(Boolean).join('  ')}</span>
              </button>
              {entry.state === 'published' && canDistribute(entry) && <label className="flex items-center gap-2 px-2 text-xs">
                <input type="checkbox" disabled={busy} checked={!!selected[entry.key]}
                  onChange={e => editRelease(entry, e.currentTarget.checked ? {} : undefined)} />
                {t('Include in public release', '选入公开发版包')}
              </label>}
            </li>)}
          </ul>
        </div>)}
      </div>
      {list && !entries.length && <p className="py-4 text-center text-muted">{filter || filterKind
        ? t('No matching versions.', '没有匹配的版本。')
        : t('No imported components yet.', '尚未导入组件。')}</p>}
    </div>
    {!!Object.keys(selected).length && <form className="grid min-w-0 gap-3 rounded-xl border border-line p-4"
      onSubmit={e => { e.preventDefault(); void act('release'); }}>
      <h3 className="font-semibold">{t('Prepare a public release', '准备公开发版')}</h3>
      {list?.entries.filter(e => selected[e.key]).map(entry => <fieldset key={entry.key} disabled={busy} className="grid min-w-0 gap-2">
        <legend>{entry.name} {entry.version} {componentLabel(entry.component?.kind, t)} {scopes[entry.scope]}</legend>
        {(['author', 'license', 'source'] as const).map(field =>
          <label key={field} className="grid gap-1 text-xs text-muted">
            {{ author: t('Author', '作者'), license: t('License', '许可'), source: t('Public HTTPS source', '公开 HTTPS 来源') }[field]}
            <input required type={field === 'source' ? 'url' : 'text'} className="input w-full"
              value={selected[entry.key][field]} readOnly={field === 'license' && !!releaseLicenseName(entry.license)}
              onChange={e => editRelease(entry, { [field]: e.currentTarget.value })} />
            {field === 'license' && isLicenseConflict(selected[entry.key].license || entry.license) &&
              <span className="text-warn">{t('License declarations conflict. Enter the license that permits public release.',
                '许可声明不一致。请填写允许公开发布此版本的实际许可名称。')}</span>}
          </label>)}
      </fieldset>)}
      <label className="flex items-start gap-2">
        <input type="checkbox" required disabled={busy} className="mt-1" checked={confirmedPublic}
          onChange={e => setConfirmedPublic(e.currentTarget.checked)} />
        {t('I reviewed all selected files and have permission to publish them publicly under these licenses.',
          '我已检查每个选中版本的全部文件，确认有权按所列许可公开发布。')}
      </label>
      <button className="btn btn--primary justify-self-start" type="submit"
        disabled={busy || !confirmedPublic || Object.values(selected).some(item => !releaseLicenseName(item.license).trim())}>
        {t('Download release ZIP', '下载公开发版包')}</button>
      <p className="text-xs text-muted">{t('Hosting is manual. Unpack and upload index.json and its ZIP files together.',
        '只下载到本机。解压后可将 index.json 与各 ZIP 一起托管。')}</p>
    </form>}
  </section>;
}
