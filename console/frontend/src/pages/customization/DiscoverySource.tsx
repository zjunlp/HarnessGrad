import { useI18n } from '../../core/preferences';
import type { DiscoveryCandidate } from '../../../../../customization/src/discovery-contract';
import { listingUrl, providerName } from './discovery';

export default function DiscoverySource({ candidate }: { candidate: DiscoveryCandidate }) {
  const { t, language } = useI18n();
  const { listing, listings, signals, source, author } = candidate;
  const detail = source.kind === 'github' ? [source.repo, source.subdir].filter(Boolean).join('/')
    : source.kind === 'clawhub' ? source.owner + '/' + source.slug : source.kind === 'opensauce' ? source.id : '';
  const version = source.kind === 'github' ? source.ref : source.kind !== 'metadata' ? source.version : undefined;
  const links = listings.length ? listings : [listing];
  return <div className="grid min-w-0 gap-1 text-xs text-muted [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {links.map(({ provider, id, url, license, authentication, installation, permissions }, index) => {
        const href = listingUrl(url);
        const label = providerName(provider, t);
        const terms = [license, authentication, installation, ...(permissions ?? [])].filter(Boolean);
        return <span key={provider + ':' + id + ':' + index}>
          {href ? <a className="text-accent-ink hover:underline" title={href}
            target="_blank" href={href} rel="noopener noreferrer">{label} ↗</a> : label}
          {terms.length > 0 && <> · {id} · {terms.join(t(', ', '、'))}</>}
        </span>;
      })}
      {author && <span>{author}</span>}
    </div>
    {detail && <p><code>{detail}</code>{version && <span className="ms-2">{version}</span>}</p>}
    {signals && Object.keys(signals).length > 0 && <details>
      <summary className="cursor-pointer">{t('Source metadata', '来源信息')}</summary>
      <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-2 gap-y-1">
        {Object.entries(signals).map(([key, value]) => <div key={key} className="contents">
          <dt>{key}</dt><dd>{Array.isArray(value) ? value.join(t(', ', '、')) : typeof value === 'number'
            ? value.toLocaleString(language) : String(value)}</dd>
        </div>)}
      </dl>
    </details>}
  </div>;
}
