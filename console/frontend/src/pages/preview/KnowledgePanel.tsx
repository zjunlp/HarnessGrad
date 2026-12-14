import { useState } from 'react';
import type { RunSummary } from '../../../../../customization/contract';
import type { KnowledgeItem, KnowledgeKind } from '../../../../../customization/src/knowledge-contract';
import { postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { problem, runHref, runsPath } from './service';

const path = '/api/preview/knowledge';
const itemPath = (item: KnowledgeItem) => path + '/' + encodeURIComponent(item.id);
const small = 'btn btn--sm';
type Save = (url: string, body: object) => void;

function Editor({ item, runId, save, cancel, busy }: {
  item?: KnowledgeItem; runId?: string; save: Save; cancel: () => void; busy: boolean;
}) {
  const { t } = useI18n();
  const runs = useResource<RunSummary[]>(!item && !runId ? runsPath : null);
  const [kind, setKind] = useState<KnowledgeKind>(item?.kind ?? 'method');
  return <form className="grid min-w-0 gap-3 rounded-xl border border-line bg-inset p-3"
    onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const text = { title: form.get('title'), body: form.get('body'), basis: form.get('basis') };
      if (item) save(itemPath(item) + '/update', { ...text, version: item.version });
      else save(path, { ...text, kind, runId: runId || form.get('runId') });
    }}>
    <h3 className="font-medium">{item ? t('Revise entry', '修订条目') : t('New entry', '新增条目')}</h3>
    {!item && !runId && <label className="field min-w-0">
      <span className="field__label">{t('Source run', '所属项目的运行记录')}</span>
      <select className="input min-w-0 max-w-full" name="runId" required defaultValue="">
        <option value="" disabled>{t('Choose a run', '请选择运行记录')}</option>
        {runs.data?.map(run => <option key={run.id} value={run.id}>{run.title} #{run.id.slice(0, 7)}</option>)}
      </select>
      {runs.error ? <span role="alert">{t('Could not read history.', '无法读取运行历史。')}</span>
        : runs.data?.length === 0 && <span className="field__hint">{t('Start a project first.', '请先发起一次定制。')}</span>}
    </label>}
    {!item && <label className="field">
      <span className="field__label">{t('Type', '类型')}</span>
      <select className="input" value={kind} onChange={event => setKind(event.target.value as KnowledgeKind)}>
        <option value="method">{t('Method Skill', '方法 Skill')}</option>
        <option value="experience">{t('Lesson', '经验')}</option>
      </select>
    </label>}
    <label className="field">
      <span className="field__label">{t('Title', '名称')}</span>
      <input className="input" required name="title" defaultValue={item?.title} />
    </label>
    <label className="field">
      <span className="field__label">{kind === 'method' ? t('When and how to use it', '适用条件与操作步骤')
        : t('What to remember', '经验与适用范围')}</span>
      <textarea className="textarea text-sm" name="body" rows={5} required defaultValue={item?.body} />
    </label>
    <label className="field">
      <span className="field__label">{t('Evidence and limitations', '依据与局限')}</span>
      <textarea className="textarea text-sm" name="basis" rows={2} required defaultValue={item?.basis}
        placeholder={t('Summarize observations without raw examples.', '简述观察结果，去掉原始案例和答案。')} />
    </label>
    <p className="text-xs text-muted">{t('Keep out private tests and credentials. Saving makes this version project-only and reserves editing for you.',
      '请勿填写验收内容或凭据。保存后仅本项目可用，只有你能继续修改。')}</p>
    <div className="flex gap-2">
      <button className={small + ' btn--primary'} type="submit" disabled={busy}>{t('Save privately', '保存到项目')}</button>
      <button className={small} type="button" disabled={busy} onClick={cancel}>{t('Cancel', '取消')}</button>
    </div>
  </form>;
}

function Content({ item }: { item: KnowledgeItem }) {
  const { t } = useI18n();
  return <div className="grid min-w-0 gap-2 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
      <span>{item.author === 'agent' ? t('By agent', '定制 Agent 编写') : t('By you', '你编写')}</span>
      <a className="text-accent-ink" href={runHref(item.runId)}>{t('Source run', '来源记录')} #{item.runId.slice(0, 7)}</a>
      {item.kind === 'method' && <span>{t('Runs referencing this version', '引用该版本的运行次数')} {item.applications}</span>}
    </div>
    <p className="whitespace-pre-wrap">{item.body}</p>
    <section className="rounded-lg bg-inset px-3 py-2">
      <h4 className="mb-1 text-xs font-medium text-muted">{t('Evidence and limitations', '依据与局限')}</h4>
      <p className="whitespace-pre-wrap">{item.basis}</p>
    </section>
  </div>;
}

function Versions({ item }: { item: KnowledgeItem }) {
  const { t } = useI18n();
  const history = useResource<{ versions: KnowledgeItem[] }>(itemPath(item));
  if (history.error) return <p role="alert">{t('Could not load history.', '无法读取历史版本。')}</p>;
  if (!history.data) return <p role="status">{t('Loading…', '正在读取…')}</p>;
  return <div className="grid gap-3">
    {history.data.versions.filter(row => row.version < item.version).map(row =>
      <section className="grid gap-2 border-t border-line pt-3" key={row.version}>
        <h4 className="font-medium [overflow-wrap:anywhere]">v{row.version} {row.title}</h4>
        <Content item={row} />
      </section>)}
  </div>;
}

type Action = 'edit' | 'share' | 'delete' | 'versions';
export default function KnowledgePanel({ runId }: { runId?: string }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [action, setAction] = useState<{ id: string; name: Action }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const url = runId && !all ? path + '/project/' + encodeURIComponent(runId) : path;
  const result = useResource<{ projectId?: string; items: KnowledgeItem[] }>(url);
  const needle = query.trim().toLowerCase();
  const items = (result.data?.items ?? []).filter(item =>
    [item.title, item.body, item.basis].some(value => value.toLowerCase().includes(needle)));

  function reset() {
    setAction(undefined);
    setCreating(false);
    setError('');
    setNotice('');
  }
  async function save(target: string, body: object) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await postJson(target, body);
      reset();
      if (creating) setQuery('');
      setNotice(t('Changes saved.', '更改已保存。'));
      result.refresh();
    } catch (reason) {
      setError(problem(reason, t('Could not save your changes.', '未能保存更改。')));
    } finally {
      setBusy(false);
    }
  }
  return <div className="grid min-w-0 gap-4 text-sm" id="preview-knowledge-panel">
    <p className="text-muted">{t('The customization agent can reuse these methods and lessons. They stay out of delivered plugins.',
      '定制 Agent 可查阅经验、引用方法来规划工作。这里的条目不会随插件交付。')}</p>
    <div className="flex flex-wrap items-center gap-2">
      {runId && [false, true].map(value =>
        <button type="button" key={String(value)} disabled={busy} aria-pressed={all === value}
          className={small + ' btn--ghost aria-pressed:bg-accent-soft aria-pressed:text-accent-ink'}
          onClick={() => { reset(); setAll(value); }}>
          {value ? t('All projects', '全部项目') : t('This project + shared', '本项目与共享')}
        </button>)}
      <button type="button" disabled={busy} className={small + ' ms-auto'}
        onClick={() => { reset(); result.refresh(); }}>{t('Refresh', '刷新')}</button>
      <button type="button" className={small + ' btn--primary'} disabled={busy || creating}
        onClick={() => { reset(); setCreating(true); }}>{t('New entry', '新增条目')}</button>
    </div>
    {notice && <p role="status" className="text-accent-ink">{notice}</p>}
    {creating && <Editor runId={all ? undefined : runId} save={save} cancel={reset} busy={busy} />}
    {creating && error && <p className="text-bad" role="alert">{error}</p>}
    <input type="search" className="input" aria-label={t('Search knowledge', '搜索方法与经验')}
      placeholder={t('Search titles, text and evidence', '搜索名称、正文和依据')} value={query}
      onChange={event => setQuery(event.target.value)} />
    {result.error ? <p role="alert">{t('Could not read entries. Try refreshing.', '无法读取条目，请刷新重试。')}</p>
      : result.loading || result.refreshing ? <p role="status">{t('Loading…', '正在读取…')}</p>
      : !items.length ? <p className="rounded-xl bg-inset p-5 text-center text-muted">{needle
        ? t('No matches.', '没有匹配的条目。') : t('Methods and lessons will appear here.', '你和定制 Agent 保存的方法与经验会出现在这里。')}</p>
      : items.map(item => {
        const foreign = result.data?.projectId && item.projectId !== result.data.projectId;
        const selected = action?.id === item.id ? action.name : undefined;
        const choose = (name: Action) => { reset(); setAction({ id: item.id, name }); };
        const url = itemPath(item);
        return <details key={item.id + item.version} className="min-w-0 rounded-xl border border-line p-3">
          <summary className="cursor-pointer [overflow-wrap:anywhere]">
            <span className="font-medium">{item.title}</span>
            <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
              <span>{item.kind === 'method' ? t('Method Skill', '方法 Skill') : t('Lesson', '经验')}</span>
              <span>v{item.version}</span>
              <span className={item.shared ? 'text-accent-ink' : ''}>{foreign ? t('From another project', '其他项目共享')
                : item.shared ? t('Shared across projects', '已跨项目共享') : t('Project only', '仅本项目')}</span>
            </span>
          </summary>
          <div className="mt-3 grid min-w-0 gap-3">
            <Content item={item} />
            {foreign ? <p className="text-xs text-muted">{t('Manage this entry in All projects.', '可在“全部项目”中管理这条共享内容。')}</p>
              : !selected ? <div className="flex flex-wrap gap-2">
                <button type="button" className={small} disabled={busy} onClick={() => choose('edit')}>{t('Edit', '修订')}</button>
                <button type="button" className={small} disabled={busy || !item.body && !item.shared} onClick={() => choose('share')}>
                  {item.shared ? t('Revoke sharing', '撤回共享') : t('Share across projects', '跨项目共享')}</button>
                {item.version > 1 && <button type="button" className={small} disabled={busy} onClick={() => choose('versions')}>
                  {t('Version history', '历史版本')}</button>}
                <button type="button" className={small + ' ms-auto text-bad'} disabled={busy} onClick={() => choose('delete')}>{t('Delete', '删除')}</button>
              </div>
              : selected === 'edit' ? <Editor item={item} save={save} cancel={reset} busy={busy} />
              : <>
                {selected === 'versions' ? <Versions item={item} />
                  : <p>{selected === 'delete' ? t('Permanently delete this entry and all versions?', '永久删除该条目和全部历史版本？')
                    : item.shared ? t('Other projects will lose future access. Earlier uses cannot be undone.', '撤回后，其他项目将无法再查阅。已读取的内容无法收回。')
                    : t('Share this title, text and evidence with agents in all local projects? Review for sensitive details first.',
                      '确认已去除敏感信息，并向本机所有项目的定制 Agent 共享此版本的名称、正文和依据？')}</p>}
                <div className="flex flex-wrap gap-2">
                  {selected !== 'versions' && <button type="button" className={small + ' btn--primary'} disabled={busy}
                    onClick={() => save(url + '/' + selected, { version: item.version, ...(selected === 'share' && { shared: !item.shared }) })}>
                    {selected === 'delete' ? t('Confirm deletion', '确认删除') : item.shared ? t('Revoke', '确认撤回') : t('Share', '确认共享')}
                  </button>}
                  <button type="button" className={small} disabled={busy} onClick={reset}>
                    {selected === 'versions' ? t('Close history', '收起历史') : t('Cancel', '取消')}</button>
                </div>
              </>}
            {selected && error && <p className="text-bad" role="alert">{error}</p>}
          </div>
        </details>;
      })}
  </div>;
}
