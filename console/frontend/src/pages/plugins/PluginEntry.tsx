import { useEffect, useState, type ReactNode } from 'react';
import { Copyable } from '../../components/Feedback';
import { getJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { ShellIcon } from '../../shell/ShellIcon';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import { AVAILABILITY, availability, kindLabel, pluginIdentity } from './model';
import type { Plugin, PluginDetailData, PluginTagField, PluginView } from './model';
import './plugin-entry.css';

const fields: readonly PluginTagField[] = ['kinds', 'domains', 'categories'];
const statusSymbols = {
  'available-locally': '●',
  available: '↓',
  local: '◇',
  conflict: '▲',
};

function PluginIcon({ kinds }: { kinds: string[] }) {
  const kind = kinds.includes('mcp') ? 'mcp' : kinds.includes('skill') ? 'skill' : '';
  return <span className="plugin-entry__icon" data-kind={kind} aria-hidden="true">
    <ShellIcon name={kind === 'mcp' ? 'plugins' : kind === 'skill' ? 'evidence' : 'version'} />
  </span>;
}

function PluginStatus({ plugin, compact = false }: { plugin: Plugin; compact?: boolean }) {
  const { t } = useI18n();
  const status = availability(plugin);
  const [english, chinese] = AVAILABILITY[status];
  return <span className="plugin-entry__status" data-status={status}>
    <span aria-hidden="true">{statusSymbols[status]}</span>
    {t(compact && status === 'available' ? 'Downloadable' : english, chinese)}
  </span>;
}

function tagLabel(field: PluginTagField, value: string) {
  return field === 'kinds' ? kindLabel(value) : value;
}

type EntryProps = {
  plugin: Plugin;
  view: PluginView;
  filters: Record<PluginTagField, string>;
  onTag: (field: PluginTagField, value: string) => void;
  onOpen: () => void;
};

export function PluginEntry({ plugin, view, filters, onTag, onOpen }: EntryProps) {
  const { t } = useI18n();
  const { publisher, name, version } = pluginIdentity(plugin.ref);
  const tags = fields.flatMap(field => plugin[field].map(value => ({ field, value })));
  const hiddenTags = tags.length - 3;
  const copyLabel = t('Copy plugin reference', '复制插件引用');

  return (
    <li className={'plugin-entry plugin-entry--' + view} data-plugin-ref={plugin.ref} data-plugin-view={view}>
      <div className="plugin-entry__identity">
        <PluginIcon kinds={plugin.kinds} />
        <div className="min-w-0">
          <h2 className="text-[15px] leading-5 font-semibold">
            <button type="button" className="plugin-entry__open" aria-haspopup="dialog"
              aria-label={t('View details for ' + name, '查看 ' + name + ' 详情')} title={name} onClick={onOpen}>
              <span className="block truncate">{name}</span>
            </button>
          </h2>
          <p className="flex min-w-0 items-baseline gap-1 font-mono text-xs text-muted">
            {publisher && <span className="truncate" data-plugin-publisher>{publisher}</span>}
            {version && <span className="shrink-0">{publisher && ' · '}v{version}</span>}
          </p>
        </div>
      </div>
      <PluginStatus plugin={plugin} compact />
      <p className="plugin-entry__description line-clamp-2 text-sm leading-5 text-muted [overflow-wrap:anywhere]">
        {plugin.description}
      </p>
      <div className="plugin-entry__foot">
        <div className="plugin-entry__tags">
          {tags.slice(0, 3).map(({ field, value }) => (
            <button className="plugin-tag" type="button" key={field + ':' + value} data-plugin-tag={field}
              aria-pressed={filters[field] === value} title={tagLabel(field, value)} onClick={() => onTag(field, value)}>
              {tagLabel(field, value)}
            </button>
          ))}
          {hiddenTags > 0 && (
            <button className="plugin-tag plugin-tag--more" type="button" aria-haspopup="dialog"
              aria-label={t('Show ' + hiddenTags + ' more tags', '查看另外 ' + hiddenTags + ' 个标签')} onClick={onOpen}>
              +{hiddenTags}
            </button>
          )}
        </div>
        <div className="plugin-entry__tools">
          {plugin.license && <span className="plugin-entry__license" title={plugin.license}>{plugin.license}</span>}
          <span className="plugin-entry__copy"><Copyable value={plugin.ref} label={copyLabel} children="" /></span>
        </div>
      </div>
    </li>
  );
}

function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="grid min-w-0 gap-2 border-t border-line pt-4">
    <h3 className="text-sm font-semibold">{title}</h3>
    {children}
  </section>;
}

function DetailFact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid min-w-0 gap-0.5">
    <dt className="text-xs text-muted">{label}</dt>
    <dd className="text-sm [overflow-wrap:anywhere]">{children}</dd>
  </div>;
}

function publicHttpsUrl(value?: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function DetailLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noreferrer" className="text-accent-ink underline decoration-line underline-offset-2 hover:decoration-current">
    {children}
  </a>;
}

function PluginProvenance({ details, license }: { details: PluginDetailData | null; license: string | null }) {
  const { t } = useI18n();
  const upstream = details?.upstream;
  const repository = publicHttpsUrl(upstream?.repository);
  const source = publicHttpsUrl(upstream?.url);
  const commit = upstream?.commit;
  const path = upstream?.path === '.' ? null : upstream?.path;
  const sourceKind = details?.source_kind && {
    official: t('Official catalog', '官方目录'),
    git: t('Git import', 'Git 导入'),
    directory: t('Directory import', '目录导入'),
    zip: t('ZIP import', 'ZIP 导入'),
  }[details.source_kind];
  const licenseFiles = details?.license_files ?? [];
  if (!sourceKind && !repository && !source && !commit && !path && !license && !licenseFiles.length) return null;

  return (
    <DetailSection title={t('Source and license', '来源与许可')}>
      <dl className="grid gap-2.5">
        {sourceKind && <DetailFact label={t('Source type', '来源类型')}>{sourceKind}</DetailFact>}
        {repository && <DetailFact label={t('Upstream repository', '上游仓库')}>
          <DetailLink href={repository}>{repository.replace(/^https:\/\//, '')}</DetailLink>
        </DetailFact>}
        {commit && <DetailFact label={t('Pinned revision', '固定提交')}>
          <span className="font-mono text-xs"><Copyable value={commit} label={t('Copy revision', '复制提交号')}>
            {commit.slice(0, 12)}
          </Copyable></span>
        </DetailFact>}
        {path && <DetailFact label={t('Path in repository', '仓库内路径')}>
          <code className="text-xs">{path}</code>
        </DetailFact>}
        {license && <DetailFact label={t('License', '许可证')}>{license}</DetailFact>}
        {licenseFiles.length > 0 && <DetailFact label={t('License files', '许可文件')}>
          <ul className="grid gap-0.5 font-mono text-xs">
            {licenseFiles.map(name => <li key={name}>{name}</li>)}
          </ul>
        </DetailFact>}
      </dl>
      {source && source !== repository && <p className="text-sm">
        <DetailLink href={source}>{t('Source at this revision', '查看固定版本源码')}</DetailLink>
      </p>}
    </DetailSection>
  );
}

function PluginDetailContent({ plugin, onClose }: { plugin: Plugin; onClose: () => void }) {
  const { t } = useI18n();
  const [details, setDetails] = useState<PluginDetailData | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { ref } = plugin;

  useEffect(() => {
    const request = new AbortController();
    const query = new URLSearchParams({ ref });
    getJson<{ plugin: PluginDetailData }>('/api/plugins/detail?' + query.toString(), { signal: request.signal })
      .then(response => {
        if (request.signal.aborted) return;
        if (response.plugin?.ref !== ref || !Array.isArray(response.plugin.components)) {
          throw new Error('Invalid plugin detail response');
        }
        setDetails(response.plugin);
      }).catch(() => {
        if (!request.signal.aborted) setFailed(true);
      });
    return () => request.abort();
  }, [ref, attempt]);

  const identity = pluginIdentity(ref);
  const display = details ?? plugin;
  const description = details?.description || plugin.description;
  const tagHeadings = {
    kinds: t('Component types', '组件类型'),
    domains: t('Domains', '领域'),
    categories: t('Categories', '类别'),
  };
  const tags = details?.components.length ? fields.filter(field => field !== 'kinds') : fields;
  const requirement = (value: boolean) => value ? t('Required', '需要') : t('No requirement declared', '未声明要求');

  return (
    <div className="grid min-w-0 content-start gap-4">
      <header className="flex min-w-0 items-start gap-3">
        <PluginIcon kinds={display.kinds} />
        <div className="min-w-0 flex-1">
          <h2 id="plugin-detail-title" className="break-words text-lg leading-tight font-semibold">{identity.name}</h2>
          <p className="mt-1 font-mono text-xs text-muted [overflow-wrap:anywhere]">
            {[identity.publisher, identity.version && 'v' + identity.version].filter(Boolean).join(' · ')}
          </p>
        </div>
        <button type="button" className="btn btn--ghost size-8 shrink-0 min-h-0 p-0 text-lg"
          aria-label={t('Close plugin details', '关闭插件详情')} onClick={onClose}>
          ×
        </button>
      </header>
      <PluginStatus plugin={plugin} />
      <div className="font-mono text-xs text-muted">
        <Copyable value={ref} label={t('Copy plugin reference', '复制插件引用')} />
      </div>
      {description && <DetailSection title={t('What it does', '用途')}>
        <p className="text-sm leading-6 text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{description}</p>
      </DetailSection>}
      {!details && !failed && <p id="plugin-detail-loading" className="text-xs text-muted" role="status">
        {t('Loading plugin details…', '正在读取插件详情…')}
      </p>}
      {failed && <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <p id="plugin-detail-error" role="status">{t('Could not load plugin details.', '无法读取插件详情。')}</p>
        <button type="button" className="btn btn--sm" onClick={() => {
          setFailed(false);
          setAttempt(value => value + 1);
        }}>{t('Retry', '重试')}</button>
      </div>}
      {details?.usage && <DetailSection title={t('Usage', '使用说明')}>
        <p className="text-sm leading-6 text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{details.usage}</p>
      </DetailSection>}
      {Boolean(details?.components.length) && <DetailSection title={t('Components', '组件')}>
        <ul className="grid gap-1.5">
          {details?.components.map(component => (
            <li key={component.kind + ':' + component.name}
              className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-inset px-2.5 py-2 text-xs [overflow-wrap:anywhere]">
              <code className="min-w-0 font-medium">{component.name}</code>
              <span className="badge">{kindLabel(component.kind)}</span>
              {component.format !== component.kind && <span className="text-muted">{component.format}</span>}
            </li>
          ))}
        </ul>
      </DetailSection>}
      {details && <DetailSection title={t('Runtime requirements', '运行要求')}>
        <dl className="grid grid-cols-2 gap-2.5">
          <DetailFact label={t('Internet access', '联网访问')}>{requirement(details.network)}</DetailFact>
          <DetailFact label={t('External knowledge', '外部知识')}>{requirement(details.external_knowledge)}</DetailFact>
        </dl>
      </DetailSection>}
      {tags.some(field => display[field].length > 0) && <DetailSection title={t('Tags', '标签')}>
        <dl className="grid gap-2.5">
          {tags.map(field => display[field].length > 0 && (
            <DetailFact key={field} label={tagHeadings[field]}>
              <span className="flex flex-wrap gap-1.5">
                {display[field].map(value => <span className="badge max-w-full" key={value}>{tagLabel(field, value)}</span>)}
              </span>
            </DetailFact>
          ))}
        </dl>
      </DetailSection>}
      <PluginProvenance details={details} license={display.license} />
    </div>
  );
}

export function PluginDetail({ plugin, onClose }: { plugin: Plugin | null; onClose: () => void }) {
  const dialog = useDialog(plugin !== null);
  return (
    <dialog ref={dialog} id="plugin-detail" className="dialog plugin-detail" aria-labelledby="plugin-detail-title"
      onClick={event => closeOnBackdrop(event, onClose)} onCancel={event => {
        event.preventDefault();
        onClose();
      }}>
      {plugin && <PluginDetailContent key={plugin.ref} plugin={plugin} onClose={onClose} />}
    </dialog>
  );
}
