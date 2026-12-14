import { useState, type FormEvent } from 'react';
import Select from '../../components/primitives/Select';
import { postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import type { Catalogue } from '../experiments/launch';
import { errorText, runPath, type RunDetail, type RunList } from './model';

export interface RegisteredVersion {
  library: string;
  version: string;
}

interface Props {
  parent?: { library: string; version: string; label: string };
  initialRun?: string;
  initialRound?: string;
  cancel: () => void;
  saved: (result: RegisteredVersion) => void;
}

export default function RegisterVersion({ parent, initialRun, initialRound, cancel, saved }: Props) {
  const { t } = useI18n();
  const form = useResource<Catalogue>('/api/launch/form');
  const [name, setName] = useState('');
  const [label, setLabel] = useState(parent ? '' : t('Initial version', '初始版本'));
  const [kind, setKind] = useState(initialRun || parent ? 'round' : 'base');
  const [choice, setChoice] = useState('');
  const [runId, setRunId] = useState(initialRun ?? '');
  const [round, setRound] = useState(initialRound ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const runs = useResource<RunList>(kind === 'round' ? '/api/runs' : null);
  const run = runId || runs.data?.rows?.[0]?.id || '';
  const details = useResource<RunDetail>(kind === 'round' && run ? runPath(run) : null);
  const retained = runs.data?.rows?.find(item => item.id === run)?.snapshot_rounds ?? details.data?.row?.snapshot_rounds ?? [];
  const rounds = [...new Set([...retained, ...(details.data?.rounds ?? []).filter(r => r.has_state).map(r => r.round)])].sort((a,b) => a-b);
  const n = round || rounds.at(-1)?.toString() || '';
  const names = kind === 'base' ? form.data?.harnesses ?? [] : (form.data?.candidates ?? []).map(c => c.name);
  const sourceName = choice || (kind === 'base' && names.includes('loop') ? 'loop' : names[0]) || '';
  const ready = label.trim() && (parent || name.trim()) &&
    (kind === 'round' ? run && n !== '' && rounds.includes(Number(n)) : names.includes(sourceName));
  const loadError = kind === 'round' ? runs.error || details.error : form.error;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      const source = kind === 'round' ? { kind, run, round: Number(n) } : { kind, name: sourceName };
      const target = parent ? { library: parent.library, parent: parent.version } : { name: name.trim() };
      saved(await postJson<RegisteredVersion>('/api/harness/libraries', { ...target, label: label.trim(), source }));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return <form onSubmit={submit} className="card p-5" aria-labelledby="register-version-title">
    <h2 id="register-version-title" className="mb-3 font-semibold">{parent ? t('Add a child version', '添加子版本') : t('New Harness library', '新建 Harness 库')}</h2>
    <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
      {parent ? <p className="self-center text-sm">{t('Parent version', '库内父版本')} · <strong>{parent.label}</strong></p>
        : <label className="grid gap-1 text-sm">{t('Library name', '库名称')}<input className="input" autoFocus required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>}
      <label className="grid gap-1 text-sm">{t('Version name', '版本名称')}<input className="input" autoFocus={!!parent} required maxLength={80} value={label} onChange={e => setLabel(e.target.value)} /></label>
      <label className="grid gap-1 text-sm">{t('Source type', '来源类型')}
        <Select className="input" aria-label={t('Source type', '来源类型')} value={kind}
          onValueChange={v => { setKind(v); setChoice(''); }} options={[
            {value:'base',label:t('Built-in Harness','内置 Harness')}, {value:'candidate',label:t('Saved candidate','已保存的候选')},
            {value:'round',label:t('Experiment round','实验轮次')},
          ]} />
      </label>
      {kind === 'round' ? <>
        <label className="grid gap-1 text-sm">{t('Experiment', '实验')}<Select className="input" aria-label={t('Experiment','实验')}
          value={run} onValueChange={v => { setRunId(v); setRound(''); }} options={(runs.data?.rows ?? []).map(r => ({ value:r.id, label:r.pretty || r.id }))} /></label>
        <label className="grid gap-1 text-sm">{t('Retained round', '已保留的轮次')}<Select className="input" aria-label={t('Retained round','已保留的轮次')}
          value={n} onValueChange={setRound} options={rounds.map(value => ({value, label:'r' + value}))} /></label>
        {!details.loading && !rounds.length && <p className="field__hint self-center">{t('This run has no recoverable rounds.', '该实验没有可恢复的轮次。')}</p>}
      </> : <label className="grid gap-1 text-sm">{t('Source Harness', '来源 Harness')}<Select className="input"
        aria-label={t('Source Harness', '来源 Harness')} value={sourceName} onValueChange={setChoice}
        options={names.map(value => ({value, label:value}))} /></label>}
    </fieldset>
    {(error || loadError) && <p className="error mt-3" role="alert">{error || errorText(loadError)}</p>}
    <div className="mt-4 flex flex-wrap gap-2">
      <button type="submit" className="btn btn--primary" disabled={busy || !ready}>{busy ? t('Saving…','正在保存…') : parent ? t('Save version','保存版本') : t('Create library','创建库')}</button>
      <button type="button" className="btn" disabled={busy} onClick={cancel}>{t('Cancel','取消')}</button>
    </div>
  </form>;
}
