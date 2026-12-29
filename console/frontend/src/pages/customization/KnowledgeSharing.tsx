import { useState } from 'react';
import type { RunSummary } from '../../../../../customization/contract';
import type { KnowledgeItem, RetiredKnowledge } from '../../../../../customization/src/knowledge-contract';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { runsPath } from './service';

type Save = (url: string, body: object) => void;

export function KnowledgeSharing({ item, url, busy, save, cancel }: {
  item: KnowledgeItem; url: string; busy: boolean; save: Save; cancel: () => void;
}) {
  const { t } = useI18n();
  const runs = useResource<RunSummary[]>(runsPath);
  const [target, setTarget] = useState('');
  const projects = new Map<string, string>();
  for (const run of runs.data ?? []) {
    const id = run.projectId ?? run.id;
    if (id !== item.projectId && !projects.has(id)) projects.set(id, run.title);
  }
  const shared = item.sharedWith ?? [];
  const available = [...projects].filter(([id]) => !shared.includes(id));
  function setAccess(id: string, enabled: boolean) {
    save(url + '/share', { version: item.version, shared: enabled, targetProjectId: id });
  }
  return <section className="grid gap-3 rounded-xl border border-line p-3">
    <h4 className="font-medium">{t('Access to', '共享范围')} v{item.version}</h4>
    {shared.map(id => <div key={id} className="flex flex-wrap items-center justify-between gap-2">
      <span className="[overflow-wrap:anywhere]">{projects.get(id)} #{id}</span>
      <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setAccess(id, false)}>
        {t('Revoke access', '撤回此项目的共享')}
      </button>
    </div>)}
    {!!shared.length && <p className="text-xs text-muted">
      {t('Revoking access stops future reading and execution in that project. Its feedback and previous messages remain.',
        '撤回后该项目无法继续读取和执行。该项目的反馈和已经收到的会话内容会保留。')}
    </p>}
    {runs.error && <p role="alert">{t('Could not load projects.', '无法读取项目列表。')}</p>}
    {runs.loading && <p role="status">{t('Loading projects…', '正在读取项目…')}</p>}
    {item.body && item.state === 'active' && !!available.length && <>
      <label className="field min-w-0">
        <span className="field__label">{t('Share with one project', '选择接收项目')}</span>
        <select className="input min-w-0 max-w-full" value={target} onChange={event => setTarget(event.target.value)}>
          <option value="">{t('Choose a project', '请选择项目')}</option>
          {available.map(([id, title]) => <option key={id} value={id}>{title} #{id}</option>)}
        </select>
      </label>
      <p className="text-xs text-muted">{t('Review the text, evidence and script. Only compatible sessions can read this version. The receiving project grants script execution separately.',
        '请检查正文、依据和脚本。接收项目中仅授权范围相容的会话可读取，脚本执行需单独授权。')}</p>
    </>}
    {runs.data && !available.length && !shared.length && <p className="text-muted">
      {t('There is no other project to share with.', '当前没有其他项目可接收此版本。')}
    </p>}
    <div className="flex flex-wrap gap-2">
      {item.body && item.state === 'active' && !!available.length &&
        <button type="button" className="btn btn--sm btn--primary"
          disabled={busy || !available.some(([id]) => id === target)} onClick={() => setAccess(target, true)}>
          {t('Confirm sharing', '确认共享到所选项目')}
        </button>}
      <button type="button" className="btn btn--sm" disabled={busy} onClick={cancel}>{t('Close', '关闭')}</button>
    </div>
  </section>;
}

export function RetiredReceipts({ receipts, runId, save, busy }: {
  receipts: RetiredKnowledge[]; runId: string; save: Save; busy: boolean;
}) {
  const { t } = useI18n();
  if (!receipts.length) return null;
  return <details className="rounded-xl border border-line p-3 text-xs">
    <summary className="cursor-pointer">{t('History of unavailable entries', '已撤回、更新或删除的条目记录')} ({receipts.length})</summary>
    <p className="mt-2 text-muted">{t('Only this project’s records are shown. The content is unavailable.',
      '仅显示本项目的历史记录，无法从此处读取已撤回的内容。')}</p>
    {receipts.map(({ id, version, applications, observations, feedback }) =>
      <div key={id + '/' + version} className="mt-2 flex flex-wrap items-center gap-3 border-t border-line pt-2">
        <span>#{id.slice(0, 8)} v{version}</span>
        <span>{t('Related runs', '引用或应用任务')} {applications}</span>
        <span>{t('Script observations', '脚本记录')} {observations}</span>
        <span>{t('Effective', '有效')} {feedback.effective} / {t('Not applicable', '不适用')} {feedback.notApplicable}</span>
        {feedback.current && <button type="button" className="btn btn--sm" disabled={busy}
          onClick={() => save('/api/customization/knowledge/' + encodeURIComponent(id) + '/feedback',
            { version, runId, result: 'clear' })}>{t('Undo this run’s feedback', '撤销本次反馈')}</button>}
      </div>)}
  </details>;
}
