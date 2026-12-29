import { useState } from 'react';
import { isLicenseConflict, type ComponentLicense, type ComponentUse } from '../../../../../customization/src/registry-contract';
import { getJson, postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { problem } from './service';

type Selector = { runId: string; catalogId: string } | { runId: string; name: string } | { key: string; projectId?: string };

export default function LicensePanel({ selector, onRefresh }: { selector: Selector; onRefresh?: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const path = '/api/customization/component-license?' + new URLSearchParams(selector);
  return <details className="min-w-0 text-xs [overflow-wrap:anywhere]" name="component-license"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium text-accent-ink">{t('License and permitted uses', '许可条款与用途')}</summary>
    {open && <LicenseDetails key={path} path={path} onRefresh={onRefresh} />}
  </details>;
}

function LicenseDetails({ path, onRefresh }: { path: string; onRefresh?: () => void }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<string>();
  const { data, loading, refreshing, error, refresh } = useResource<ComponentLicense>(path, {
    load: (url, signal) => getJson(url, { signal, cache: 'no-store' }),
  });
  function reload(target?: string) {
    setSaved(target);
    refresh();
    onRefresh?.();
  }
  const sources = data ? [data, ...(data.additionalSources ?? [])] : [];
  if (loading || refreshing) return <p role="status">{t('Checking license…', '正在核对许可…')}</p>;
  return <div className="mt-2 grid min-w-0 gap-2 rounded-lg border border-line bg-panel p-3 text-ink">
    {saved && <p role="status">{t('Review saved.', '已登记依据。')}
      {data && !sources.some(source => source.target === saved) && t(' The component changed. Check the new version.', '组件已变化，请核对新版本。')}</p>}
    {error || !data
      ? <p role="alert" className="error">{problem(error, t('Could not check the current license.', '无法核对当前许可。'))}</p>
      : sources.map(source => <div key={source.target} className="grid gap-2 border-b border-line pb-3">
          <LicenseRecord data={source} path={path} onSaved={reload} />
        </div>)}
    <button type="button" className="btn btn--sm btn--ghost justify-self-start" onClick={() => reload()}>
      {t('Refresh license and actions', '刷新许可与可用操作')}
    </button>
  </div>;
}

export function LicenseRecord({ data, path, onSaved }: {
  data: ComponentLicense; path: string; onSaved: (target: string) => void;
}) {
  const { t, language } = useI18n();
  const { origin, target, review, allowedUses, restrictedUses } = data;
  const attached = data.attachedTerms?.join(', ');
  const [uses, setUses] = useState(() => (review?.uses ?? allowedUses).filter(use => !restrictedUses.includes(use)));
  const [adaptations, setAdaptations] = useState<ComponentUse[]>(review?.adaptationUses ?? []);
  const adaptationUses = data.adaptationRestricted ? [] : adaptations.filter(use => uses.includes(use));
  const [conditions, setConditions] = useState(review?.conditions ?? '');
  const covered = !uses.length || review && uses.every(use => review.uses.includes(use)) &&
    adaptationUses.every(use => review.adaptationUses?.includes(use));
  const needsBasis = !covered && !attached;
  const [basis, setBasis] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const labels: Record<ComponentUse, string> = {
    trial: t('Isolated trial', '隔离试用'), self: t('Personal selection or download', '本人选用或下载'),
    project: t('Project sharing', '项目共享'), public: t('Public release', '公开发布'),
  };
  const describe = (items: ComponentUse[]) => items.map(item => labels[item]).join(t(', ', '、')) || t('None', '无');
  async function save() {
    if (pending || (needsBasis && !basis.trim())) return;
    setPending(true);
    setError('');
    try {
      await postJson(path, { target, uses, adaptationUses, ...(basis.trim() && { basis: basis.trim() }),
        ...(conditions.trim() && uses.length && { conditions: conditions.trim() }) });
      onSaved(target);
    } catch (reason) {
      setError(problem(reason, t('Save unconfirmed. Refresh before trying again.', '登记结果未确认，请刷新后再试。')));
    } finally {
      setPending(false);
    }
  }
  return <>
    <p>{t('Source', '来源')} <code>{origin.source ?? origin.id}</code></p>
    <p>{t('Version', '版本')} <code>{origin.upstreamVersion ?? origin.version}</code></p>
    {data.componentUses && <strong>{t('All sources allow', '所有来源共同允许')} · {describe(data.componentUses)}</strong>}
    <p>{t('Source scope SHA-256', '来源范围 SHA-256')} <code>{data.sha256}</code></p>
    {data.files?.length ? <details>
      <summary>{t('Files in this scope', '适用文件')} · {data.files.length}</summary>
      {data.files.map(file => <p key={file.target}><code>{file.path} → {file.target}</code>
        {file.adapted && t(' (adapted)', '（已改编）')}</p>)}
    </details> : null}
    {data.adaptationRestricted && <p className="text-warn">{t('Adaptation prohibited.', '来源明确禁止改编。')}</p>}
    {data.adapted && <p>{t('This version modifies upstream files.', '本版改写了该来源的文件。')}</p>}
    {Object.entries(data.declarations).map(([name, value]) =>
      <p key={name} className="whitespace-pre-wrap">{t('Original declaration', '原始声明')} · {name}　{value}</p>)}
    {Object.entries(data.notices).map(([name, value]) => <details key={name}>
      <summary className="cursor-pointer font-mono text-accent-ink">{name}</summary>
      <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap">{value}</pre>
    </details>)}
    {!Object.keys(data.notices).length && <p className="text-muted">{t('No license file attached.', '此版本未附许可文件。')}</p>}
    {isLicenseConflict(origin.license) && <p className="text-warn">{t(
      'License declarations conflict for this version. Check the terms or grant for each intended use.',
      '此版本的许可声明不一致。请按用途核对适用条款或授权依据。',
    )}</p>}
    {!!restrictedUses.length && <p className="text-warn">{t('Restricted uses', '受限用途')} · {describe(restrictedUses)}</p>}
    {data.canReview && !review && <p>{t('License pending review. No evidence recorded yet.', '许可待核实，尚未登记依据。')}</p>}
    {review && <>
      <p className="whitespace-pre-wrap">{t('Recorded basis', '登记依据')} · {new Date(review.at).toLocaleString(language)}　{review.basis}</p>
      <p>{t('Recorded uses', '登记用途')} · {describe(review.uses)}</p>
      <p>{t('Allowed adaptations', '允许改编的用途')} · {describe(review.adaptationUses ?? [])}</p>
      {review.conditions && <p className="whitespace-pre-wrap">{t('Conditions', '附带条件')} · {review.conditions}</p>}
    </>}
    <strong>{t('Current source permissions', '当前来源许可范围')} · {describe(allowedUses)}</strong>
    {data.canReview && <fieldset disabled={pending} className="grid min-w-0 gap-2 border-t border-line pt-2">
      <legend className="font-medium">{t('Record evidence for this version', '补充此版本的许可依据')}</legend>
      <p className="text-muted">{t('Select all uses supported by the terms. This replaces the recorded scope for the same source, version and files.',
        '请按条款勾选全部允许用途。提交后，同一来源、版本和文件将采用本次登记的范围。')}</p>
      <div className="flex flex-wrap gap-2">
        {(Object.keys(labels) as ComponentUse[]).map(use => <label key={use} className="flex items-center gap-1.5">
          <input type="checkbox" checked={uses.includes(use)} disabled={restrictedUses.includes(use) || use !== 'trial' && !uses.includes('trial')}
            onChange={event => setUses(event.currentTarget.checked ? [...uses, use]
              : use === 'trial' ? [] : uses.filter(item => item !== use))} />
          {labels[use]}
        </label>)}
      </div>
      {!data.adaptationRestricted && uses.some(use => use !== 'trial') && <div className="flex flex-wrap gap-2">
        <span>{t('Terms also cover adaptations for', '条款明确允许改编后用于')}</span>
        {uses.filter(use => use !== 'trial').map(use => <label key={use} className="flex items-center gap-1.5">
          <input type="checkbox" checked={adaptationUses.includes(use)}
            onChange={event => setAdaptations(event.currentTarget.checked
              ? [...adaptationUses, use] : adaptationUses.filter(item => item !== use))} />
          {labels[use]}
        </label>)}
      </div>}
      {!!uses.length && <label className="grid gap-1">
        {t('Conditions, if any (for example, retain attribution)', '附带条件，选填，例如保留署名')}
        <textarea className="textarea text-sm" rows={1} value={conditions} onChange={event => setConditions(event.currentTarget.value)} />
      </label>}
      {!uses.length && <p className="text-warn">{t('This will prohibit all uses, including trials.', '提交后将禁止所有用途，包括隔离试用。')}</p>}
      <label className="grid gap-1">
        {!uses.length ? t('Optional note about this change', '可补充本次变更的说明')
          : covered ? t('Leave blank to reuse the recorded basis, or enter a replacement.', '留空可沿用已登记的依据，填写将替换原依据。')
          : t('Terms or grant covering these files. Omit credentials.', '适用于这些文件的条款或授权依据，请勿填写凭据。')}
        {uses.length > 0 && attached && <span>{t('The review cites ' + attached + '. Additional evidence is optional.',
          '登记将引用随附条款 ' + attached + '，其他依据选填。')}</span>}
        <textarea className="textarea text-sm" rows={2} required={needsBasis} value={basis}
          onChange={event => setBasis(event.currentTarget.value)} />
      </label>
      <button className="btn btn--sm btn--primary justify-self-start" type="button" disabled={needsBasis && !basis.trim()} onClick={save}>
        {pending ? t('Saving…', '正在登记…') : t('Save license review', '登记许可依据')}
      </button>
      {error && <p role="alert" className="error">{error}</p>}
    </fieldset>}
  </>;
}
