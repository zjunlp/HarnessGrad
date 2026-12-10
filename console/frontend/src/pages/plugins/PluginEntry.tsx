import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Copyable, Skeleton, Tooltip } from '../../components/primitives/Feedback';
import { Drawer } from '../../components/patterns/Drawer';
import { useResource } from '../../core/resources';
import { useI18n } from '../../core/preferences';
import { ShellIcon } from '../../shell/ShellIcon';
import { AVAILABILITY, availability, kindLabel, pluginIdentity } from './model';
import type { Plugin, PluginDetailData, PluginTagField, PluginView } from './model';
import { PluginTitle } from './PluginTitle';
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
  detailsOpen: boolean;
  onTag: (field: PluginTagField, value: string) => void;
  onOpen: () => void;
};

export function PluginEntry({ plugin, view, filters, detailsOpen, onTag, onOpen }: EntryProps) {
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
            <PluginTitle name={name} label={t('View details for ' + name, '查看 ' + name + ' 详情')}
              detailsOpen={detailsOpen} onOpen={onOpen} />
          </h2>
          <p className="flex min-w-0 items-baseline gap-1 font-mono text-xs text-muted">
            {publisher && <Tooltip description={publisher} whenTruncated>
              <span className="truncate" data-plugin-publisher>{publisher}</span>
            </Tooltip>}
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
            <Tooltip key={field + ':' + value} description={tagLabel(field, value)} whenTruncated>
              <button className="plugin-tag" type="button" data-plugin-tag={field}
                aria-pressed={filters[field] === value} onClick={() => onTag(field, value)}>
                {tagLabel(field, value)}
              </button>
            </Tooltip>
          ))}
          {hiddenTags > 0 && (
            <button className="plugin-tag plugin-tag--more" type="button" aria-haspopup="dialog"
              aria-label={t('Show ' + hiddenTags + ' more tags', '查看另外 ' + hiddenTags + ' 个标签')} onClick={onOpen}>
              +{hiddenTags}
            </button>
          )}
        </div>
        <div className="plugin-entry__tools">
          {plugin.license && <Tooltip description={plugin.license} whenTruncated>
            <span className="plugin-entry__license" tabIndex={0}>{plugin.license}</span>
          </Tooltip>}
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

function PluginDetailContent({ plugin, open, onTag }: {
  plugin: Plugin;
  open: boolean;
  onTag: (field: PluginTagField, value: string) => void;
}) {
  const { t } = useI18n();
  const { ref } = plugin;
  const query = new URLSearchParams({ ref });
  const resource = useResource<{ plugin: PluginDetailData }>('/api/plugins/detail?' + query.toString(), { enabled: open });
  const details = resource.data?.plugin?.ref === ref && Array.isArray(resource.data.plugin.components)
    ? resource.data.plugin : null;
  const failed = Boolean(resource.error || (resource.data && !details));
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
      <PluginStatus plugin={plugin} />
      <div className="font-mono text-xs text-muted">
        <Copyable value={ref} label={t('Copy plugin reference', '复制插件引用')} />
      </div>
      {description && <DetailSection title={t('What it does', '用途')}>
        <p className="text-sm leading-6 text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{description}</p>
      </DetailSection>}
      {!details && !failed && <div id="plugin-detail-loading">
        <Skeleton kind="lines" label={t('Loading plugin details…', '正在读取插件详情…')} />
      </div>}
      {failed && <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <p id="plugin-detail-error" role="status">{t('Could not load plugin details.', '无法读取插件详情。')}</p>
        <button type="button" className="btn btn--sm" onClick={resource.refresh}>{t('Retry', '重试')}</button>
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
                {display[field].map(value => field === 'kinds'
                  ? <span className="badge max-w-full" key={value}>{tagLabel(field, value)}</span>
                  : <button type="button" className="plugin-tag max-w-full" key={value}
                    onClick={() => onTag(field, value)}>{tagLabel(field, value)}</button>)}
              </span>
            </DetailFact>
          ))}
        </dl>
      </DetailSection>}
      <PluginProvenance details={details} license={display.license} />
    </div>
  );
}

function PluginDetailStep({ previous, target, onNavigate }: {
  previous?: boolean;
  target?: string;
  onNavigate: (ref: string) => void;
}) {
  const { t } = useI18n();
  return <button type="button" className="btn btn--ghost plugin-detail__step size-8 min-h-0 p-0"
    aria-label={previous ? t('Previous plugin', '上一个插件') : t('Next plugin', '下一个插件')}
    aria-keyshortcuts={previous ? 'ArrowLeft' : 'ArrowRight'} aria-disabled={!target}
    tabIndex={target ? undefined : -1} onClick={() => { if (target) onNavigate(target); }}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d={previous ? 'm9.5 4-4 4 4 4' : 'm6.5 4 4 4-4 4'} />
    </svg>
  </button>;
}

export function PluginDetail({ plugin, previousRef, nextRef, onNavigate, onClose, onTag }: {
  plugin: Plugin | null;
  previousRef?: string;
  nextRef?: string;
  onNavigate: (ref: string) => void;
  onClose: () => void;
  onTag: (field: PluginTagField, value: string) => void;
}) {
  const { t } = useI18n();
  // Keep the last contents mounted for the closing transition; the resource is
  // disabled as soon as the drawer closes.
  const lastPlugin = useRef(plugin);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusTitleAfterNavigation = useRef(false);
  if (plugin) lastPlugin.current = plugin;
  const shown = plugin ?? lastPlugin.current;
  const identity = shown ? pluginIdentity(shown.ref) : null;
  useLayoutEffect(() => {
    if (focusTitleAfterNavigation.current) {
      focusTitleAfterNavigation.current = false;
      heading.current?.focus({ preventScroll: true });
    }
  }, [plugin?.ref]);

  function handleNavigation(event: KeyboardEvent<HTMLDialogElement>) {
    const target = event.key === 'ArrowLeft' ? previousRef : event.key === 'ArrowRight' ? nextRef : undefined;
    if (!target || event.defaultPrevented || event.repeat || event.nativeEvent.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.nativeEvent.composedPath().some(node => node instanceof HTMLElement &&
        (node.isContentEditable || node.matches('input, textarea, select, [role="combobox"], [role="textbox"]')))) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
    event.preventDefault();
    focusTitleAfterNavigation.current = event.target instanceof Element && Boolean(event.target.closest('.drawer__body'));
    onNavigate(target);
  }

  return <Drawer open={plugin !== null} onClose={onClose} id="plugin-detail" labelledBy="plugin-detail-title"
    closeLabel={t('Close plugin details', '关闭插件详情')} onKeyDown={handleNavigation} bodyKey={shown?.ref}
    headerActions={shown && <div className="flex shrink-0" role="group" aria-label={t('Browse plugins', '浏览插件')}>
      <PluginDetailStep previous target={previousRef} onNavigate={onNavigate} />
      <PluginDetailStep target={nextRef} onNavigate={onNavigate} />
    </div>}
    header={shown && identity && <div className="flex min-w-0 items-start gap-3">
      <PluginIcon kinds={shown.kinds} />
      <div className="min-w-0 flex-1">
        <h2 ref={heading} id="plugin-detail-title" tabIndex={-1} aria-live="polite"
          className="break-words text-lg leading-tight font-semibold">{identity.name}</h2>
        <p className="mt-1 font-mono text-xs text-muted [overflow-wrap:anywhere]">
          {[identity.publisher, identity.version && 'v' + identity.version].filter(Boolean).join(' · ')}
        </p>
      </div>
    </div>}>
    {shown && <PluginDetailContent plugin={shown} open={plugin !== null} onTag={onTag} />}
  </Drawer>;
}
