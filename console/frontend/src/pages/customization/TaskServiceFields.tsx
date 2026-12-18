import { useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { TaskRoute, TaskService } from '../../../../../customization/contract';
import { serviceInput } from '../../../../../customization/src/service-contract';
import { serviceIssue } from './customizationInput';
import { browserMode, type ServiceDraft } from './taskServiceInput';

function BrowserPreview({ id, service, busy }: { id: string; service: TaskService; busy: boolean }) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<{ source: TaskService; state?: string; text: string }>();
  const current = preview?.source === service ? preview : undefined;
  const state = current ? current.state : service.initial;
  const buttons = serviceInput(service).routes.filter(route => route.from === undefined || route.from === state);
  return <details id={id} className="text-xs">
    <summary className="text-accent-ink">{t('Preview page', '预览页面')}</summary>
    <div className="mt-1 grid min-w-0 gap-2 rounded-lg border border-line bg-panel p-3 [overflow-wrap:anywhere]">
      <h4 className="text-sm font-semibold">{service.browser?.title}</h4>
      <p aria-live="polite" className="max-h-40 overflow-auto whitespace-pre-wrap">{current?.text ?? service.browser?.intro}</p>
      <div className="flex flex-wrap gap-2">
        {buttons.map(button => {
          const key = button.method + ' ' + button.path;
          return <button type="button" key={key} disabled={busy}
            className="btn btn--sm max-w-full whitespace-normal" onClick={() =>
              setPreview({ source: service, state: button.to ?? state, text: button.response })}>
            {button.label ?? key}
          </button>;
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-1 text-muted">
        <span>{t('Preview clicks do not count toward grading.', '预览中的点击不计入验收。')}</span>
        <button type="button" className="btn btn--ghost btn--sm ms-auto" disabled={busy || !current}
          onClick={() => setPreview(undefined)}>{t('Reset preview', '重置预览')}</button>
      </div>
    </div>
  </details>;
}

function RouteFields({ id, number, route, busy, browser, update, remove }: {
  id: string; number: number; route: TaskRoute; busy: boolean; browser: boolean;
  update: (patch: Partial<TaskRoute>) => void; remove: () => void;
}) {
  const { t } = useI18n();
  const name = t('Operation ', '操作 ') + number;
  return <fieldset className="grid min-w-0 gap-2 border-t border-line pt-2">
    <legend className="sr-only">{name}</legend>
    {browser && <label className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted">
      {t('Button text', '按钮文字')}
      <input className="input min-w-0 flex-1 text-xs" id={id + '-label'} autoComplete="off"
        placeholder={route.method + ' ' + (route.path || '/items')} value={route.label ?? ''} readOnly={busy}
        onChange={event => update({ label: event.currentTarget.value || undefined })} />
    </label>}
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Select id={id + '-method'} value={route.method} aria-label={name + t(' method', ' 请求方法')} disabled={busy}
        className="input w-fit font-mono text-xs" options={['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(value => ({ value, label: value }))}
        onValueChange={method => update({ method: method as TaskRoute['method'] })} />
      <input className="input min-w-0 flex-[1_1_8rem] font-mono text-xs" id={id + '-path'} required
        placeholder="/items" autoComplete="off" spellCheck={false} aria-label={name + t(' path', ' 路径')}
        value={route.path} readOnly={busy} onChange={event => update({ path: event.currentTarget.value })} />
      <Select id={id + '-expect'} value={route.expect ?? ''} aria-label={name + t(' check', ' 调用要求')} disabled={busy}
        className="input w-fit text-xs" options={[
          { value: '', label: t('No check', browser ? '不检查点击' : '不检查调用') },
          { value: 'required', label: t('Required', browser ? '必须点击' : '必须调用') },
          { value: 'forbidden', label: t('Forbidden', browser ? '禁止点击' : '禁止调用') },
        ]} onValueChange={expect => update({ expect: (expect || undefined) as TaskRoute['expect'] })} />
      <button type="button" className="btn btn--sm btn--ghost text-muted" disabled={busy}
        aria-label={t('Remove operation ', '移除操作 ') + number} onClick={remove}>×</button>
    </div>
    <textarea className="textarea min-w-0 font-mono text-xs/5" id={id + '-response'} rows={2}
      placeholder={browser ? t('Text after clicking', '点击后显示的文字') : t('Response body (UTF-8)', '返回正文（UTF-8）')}
      autoComplete="off" spellCheck={false}
      aria-label={name + t(' response', ' 返回正文')} value={route.response} readOnly={busy}
      onChange={event => update({ response: event.currentTarget.value })} />
    <details className="text-xs text-muted" open={!!route.from || !!route.to || undefined}>
      <summary>{t('State change (optional)', '状态变化（选填）')}</summary>
      <div className="mt-2 grid grid-cols-2 gap-2">
        {(['from', 'to'] as const).map(field => <label key={field} className="grid min-w-0 gap-1">
          {field === 'from' ? t('Only in state', '仅允许此状态') : t('State after success', '成功后切换到')}
          <input className="input min-w-0 text-xs" id={id + '-' + field} autoComplete="off" spellCheck={false}
            placeholder={field === 'from' ? t('Any state', '任意状态') : t('Unchanged', '保持不变')}
            value={route[field] ?? ''} readOnly={busy}
            onChange={event => update({ [field]: event.currentTarget.value || undefined })} />
        </label>)}
      </div>
    </details>
  </fieldset>;
}

export function TaskServiceFields({ id, busy, service, onChange }: {
  id: string; busy: boolean; service?: ServiceDraft;
  onChange: (value?: ServiceDraft) => void;
}) {
  const { t } = useI18n();
  const routes = service?.routes ?? [];
  const browser = service?.apiOnly ? undefined : service?.browser;
  const issue = serviceIssue(service, t);
  return <details id={id} className="customization-goal-details min-w-0 text-sm" open={service ? true : undefined}>
    <summary className="text-accent-ink">{browser ? t('Browser page', '浏览器页面') : t('Local service', '本地交互服务')}
      {service && <span className="ms-2 text-xs text-muted">{t('Operations', '操作')} {routes.length}</span>}
      {issue && <span className="ms-2 text-xs text-bad">{t('Check settings', '请检查设置')}</span>}
    </summary>
    <div className="mt-2 grid min-w-0 gap-2 rounded-xl border border-line bg-inset p-3">
      <label className="flex items-center gap-2">
        <input type="checkbox" id={id + '-browser'} checked={!!browser} disabled={busy}
          onChange={event => onChange(browserMode(service, event.currentTarget.checked))} />
        {t('Use a Chromium page', '使用 Chromium 浏览器页面')}
      </label>
      {browser && service ? <>
        <p className="field__hint">{t('The model can only view the page and click buttons. The current state determines which buttons appear. Clicking a button displays its response and updates the state.',
          '答题模型只能查看页面、点击按钮，不能直接调用接口。页面按当前状态显示按钮，点击后显示返回正文并更新状态。')}</p>
        <label className="grid min-w-0 gap-1 text-xs text-muted">
          {t('Page title', '页面标题')}
          <input className="input min-w-0 text-sm" id={id + '-title'} autoComplete="off" required
            value={browser.title} readOnly={busy}
            onChange={event => onChange({ ...service, browser: { ...browser, title: event.currentTarget.value } })} />
        </label>
        <label className="grid min-w-0 gap-1 text-xs text-muted">
          {t('Introduction (optional)', '页面说明（选填）')}
          <textarea className="textarea min-w-0 text-sm" id={id + '-intro'} rows={2} autoComplete="off"
            value={browser.intro ?? ''} readOnly={busy}
            onChange={event => onChange({ ...service, browser: { ...browser, intro: event.currentTarget.value || undefined } })} />
        </label>
      </> : <p className="field__hint">{t('Each answer starts with a fresh service. The model sees methods and paths, and gets a response when it calls them. Checks stay private.',
        '每次作答都从初始状态开始。答题模型会看到方法和路径，调用后才收到返回正文。调用要求对模型保密。')}</p>}
      {service && <>
        <label className="flex flex-wrap items-center gap-2 text-xs text-muted">
          {t('Initial state (optional)', '初始状态（选填）')}
          <input className="input min-w-0 flex-1 text-xs" id={id + '-initial'} autoComplete="off" spellCheck={false}
            value={service.initial ?? ''} readOnly={busy} placeholder="draft"
            onChange={event => onChange({ ...service, initial: event.currentTarget.value || undefined })} />
        </label>
        {browser && !issue && <BrowserPreview id={id + '-preview'} service={service} busy={busy} />}
        {routes.map((route, i) => <RouteFields key={i} id={id + '-' + i} number={i + 1} route={route} busy={busy} browser={!!browser}
          update={patch => onChange({ ...service, routes: routes.map((row, j) => j === i ? { ...row, ...patch } : row) })}
          remove={() => onChange(routes.length === 1 ? undefined : { ...service, routes: routes.filter((_, j) => i !== j) })} />)}
        <p className="field__hint">{browser
          ? t('Checks are private. A forbidden click still runs and is recorded.', '点击要求对模型保密。禁止点击的操作仍会执行并留痕。')
          : t('Only successful calls (200) count. A forbidden call still runs and is recorded. A state mismatch returns 409.',
            '只核对成功调用（200）。禁止调用的操作仍会执行并留痕。状态不符时返回 409。')}</p>
        <FieldError>{issue}</FieldError>
      </>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn--sm" id={id + '-add'} disabled={busy} onClick={() =>
          onChange({ ...service, routes: [...routes, { method: 'GET', path: '', response: '' }] })}>
          {browser ? t('Add button', '添加按钮') : t('Add operation', '添加操作')}
        </button>
        {service && <button type="button" className="btn btn--sm btn--ghost ms-auto text-muted" disabled={busy}
          id={id + '-remove'} onClick={() => onChange()}>{t('Remove service', '移除服务')}</button>}
      </div>
    </div>
  </details>;
}
