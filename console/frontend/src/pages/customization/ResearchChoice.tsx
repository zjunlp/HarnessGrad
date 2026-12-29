import { useState } from 'react';
import { useI18n } from '../../core/preferences';
import type { Run, Status } from '../../../../../customization/contract';
import { currentResearch, researchSources, type Draft, type ResearchChoices } from './customizationInput';
import { describeSearch } from './searchStatus';

function Excerpt({ label, text, pick, confirm }: {
  label: string; text: string; pick?: true | [number, number]; confirm: (range: [number, number]) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<{ text: string; range: [number, number] }>();
  const range = open && pending?.text === text ? pending.range : undefined;
  return <details className="min-w-0" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('Select excerpt', '选择原文片段')}</summary>
    {open && <textarea className="textarea mt-1 text-xs" readOnly value={text} aria-label={label}
      onSelect={event => {
        const { selectionStart, selectionEnd } = event.currentTarget;
        // Textarea offsets use LF even when the uploaded text uses CRLF.
        const original = (index: number) => {
          let offset = 0;
          for (let i = 0; i < index; i++) offset += text.startsWith('\r\n', offset) ? 2 : 1;
          return offset;
        };
        const fragment: [number, number] = [original(selectionStart), original(selectionEnd)];
        setPending(text.slice(...fragment).trim() ? { text, range: fragment } : undefined);
      }} />}
    <button type="button" className="btn" disabled={!range} onClick={() => range && confirm(range)}>
      {t('Authorize highlighted text only', '仅授权高亮片段')}
    </button>
    {Array.isArray(pick) && <p className="whitespace-pre-wrap break-words">{text.slice(...pick)}</p>}
  </details>;
}

export default function ResearchChoice({ draft, parent, config, busy, update }: {
  draft: Draft; parent?: Run; config?: Status; busy: boolean; update: (patch: Partial<Draft>) => void;
}) {
  const { t } = useI18n();
  const sources = researchSources(draft);
  const { mode, picks } = currentResearch(draft, parent);
  const labels = {
    trial: t('Example prompt', '范例题面'), dailyRequest: t('Daily request', '日常请求'),
    reference: t('Reference', '参考资料'), expected: t('Expected answer', '研发预期答案'),
    scoring: t('Criteria and scoring', '判据和评分方案'), service: t('Simulated service', '模拟服务'),
    input: t('Input attachment', '输入附件'), output: t('Reference output', '参考输出附件'),
  };
  const rows = [
    ...(draft.goal.trim() ? [{ key: 'goal', label: t('Goal', '本次目标'), text: draft.goal }] : []),
    ...sources.map(({ key, ref, row, text }) => ({
      key, label: [row && (row.groupLabel ?? '#' + (draft.checks.indexOf(row) + 1)), labels[ref.field], ref.file]
        .filter(Boolean).join(' · '),
      text,
    })),
  ];
  const count = rows.filter(row => picks[row.key]).length;
  const native = describeSearch(config?.search, t);
  const policy = config?.outboundPolicy;
  const restricted = [policy, parent?.outboundPolicy].some(p => p?.toolNetwork === false || p?.research === false);
  const blocked = draft.noNetwork || restricted;
  const modelAllowed = !draft.noNetwork && policy?.remoteModel !== false && parent?.outboundPolicy?.remoteModel !== false;
  const packagesAllowed = !draft.noNetwork && policy?.toolNetwork !== false && parent?.outboundPolicy?.toolNetwork !== false;
  const changeMode = (mode: ResearchChoices['mode']) => update({ research: { mode,
    picks: mode === 'all' ? Object.fromEntries(rows.map(row => [row.key, true])) : mode === 'off' ? {} : picks,
  } });
  function choose(key: string, value?: true | [number, number]) {
    const next = { ...picks };
    if (value) next[key] = value;
    else delete next[key];
    update({ research: { mode: 'selected', picks: next } });
  }
  return <fieldset className="grid min-w-0 gap-2 text-xs" disabled={busy}>
    <div className="flex flex-wrap items-center gap-2">
      <label className="inline-flex flex-wrap items-center gap-2">
        {t('Online research', '联网研究')}
        <select className="input text-xs" disabled={blocked} value={mode} onChange={event => changeMode(event.currentTarget.value as ResearchChoices['mode'])}>
          <option value="off">{t('Off', '不联网检索')}</option>
          <option value="selected">{t('Selected clues only', '仅用选定线索')}</option>
          <option value="all" disabled={!rows.length}>{t('All listed development inputs', '使用列明的全部研发内容')}</option>
        </select>
      </label>
      <span role="status" className="text-muted">{blocked || mode === 'off' ? t('Research off', '已关闭检索')
        : !count ? t('No clues selected', '尚未授权线索')
        : count < rows.length || Object.values(picks).some(pick => pick !== true)
          ? t(`${count} selected · isolated research`, `已选 ${count} 项 · 隔离研究`)
          : t('Direct research if the entire context is authorized', '整个会话均获准时可直接研究')}</span>
    </div>
    {restricted && <p>{t('Research is disabled by the service or the previous run. Review outbound controls before continuing.',
      '服务或上次委托已关闭研究。如需联网，请在续作前核对外发控制。')}</p>}
    {!blocked && mode !== 'off' && rows.map(({ key, label, text }) => <div key={key} className="flex flex-wrap gap-x-3 gap-y-1">
      <label className="inline-flex items-center gap-1.5">
        <input type="checkbox" checked={!!picks[key]} onChange={event => choose(key, event.currentTarget.checked || undefined)} />
        {label}{Array.isArray(picks[key]) && t(' (excerpt)', '（仅选段）')}
      </label>
      {text && key !== 'goal' && <Excerpt label={label} text={text} pick={picks[key]} confirm={range => choose(key, range)} />}
    </div>)}
    <details className="grid gap-1 rounded-lg bg-inset p-2 text-muted">
      <summary>{t('Recipients and network access', '接收方与网络权限')}</summary>
      <p>{t('Queries may contain selected wording. Whole-file uploads require separate permission.',
        '查询可能含所选原文。上传整个文件须另行授权。')}</p>
      <p>{t('Customization model', '定制模型')} {config?.planner} · {t('Answer model', '答题模型')} {config?.actor}
        {config && (config.grader !== undefined ? ' · ' + t('Grading model', '评分模型') + ' ' + (config.grader || t('Not configured', '未配置'))
          : t(' · Grading uses the customization model', ' · 评分共用定制模型'))}
        {' · '}{modelAllowed ? t('Remote models permitted', '允许远端模型') : t('Local models only', '仅限本机模型')}</p>
      <p>{t('Search providers', '检索服务')} · {native.label} {native.status} · Crossref ·
        {' '}{t('Document hosts', '下载地址所属网站')} · {config?.researchProviders?.join(', ') || t('No plugin providers', '未启用插件发现')}</p>
      <p>{t('Dependency sources', '依赖源')} · {packagesAllowed && config?.dependencyHosts?.length
        ? config.dependencyHosts.join(', ') : t('Local only', '仅限本机')}</p>
      <p>{t('Hosted search can use the full authorized session. Turning off research still allows approved remote models and dependency sources. Requests may incur charges.',
        '模型托管搜索可使用获准会话的全部内容。关闭研究仍可使用获准的远程模型和依赖源。外部请求可能产生费用。')}</p>
      <label className="inline-flex items-center gap-1.5">
        <input type="checkbox" checked={draft.noNetwork} onChange={event => update({ noNetwork: event.currentTarget.checked })} />
        {t('Block all external requests, including remote models and dependencies', '全面禁网，包括远程模型和依赖下载')}
      </label>
    </details>
  </fieldset>;
}
