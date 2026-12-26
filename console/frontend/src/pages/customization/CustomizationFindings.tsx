import { useState } from 'react';
import { useResource } from '../../core/resources';
import type { ResearchEvidence, ResearchFinding, Run, Source } from '../../../../../customization/contract';
import { useI18n } from '../../core/preferences';
import { runsPath } from './service';

function sourceHref(value?: string) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* The saved excerpt can still be read offline. */ }
}

export function SourceLink({ run, source }: { run: Run; source: Source }) {
  const { t } = useI18n();
  const href = sourceHref(source.url);
  return <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
    {href ? <a className="text-accent-ink hover:underline" target="_blank" rel="noopener noreferrer" href={href}>
      {source.title || href}
    </a> : <span>{source.title}</span>}
    {source.id && source.filename && <a className="text-accent-ink hover:underline" download={source.filename}
      href={runsPath + '/' + encodeURIComponent(run.id) + '/sources/' + encodeURIComponent(source.id)}>
      {t('Download ', '下载 ')}{source.filename}
    </a>}
  </div>;
}

export function SavedPassage({ evidence, run }: { evidence: ResearchEvidence; run: Run }) {
  const { t } = useI18n();
  const url = runsPath + '/' + encodeURIComponent(run.id) + '/passages/' + encodeURIComponent(evidence.id);
  const passage = useResource<{ text: string }>(url);
  if (passage.error) return <div role="alert" className="flex flex-wrap items-baseline gap-2 text-warn">
    {t('Saved passage unavailable', '无法读取已保存的正文片段')}
    <button type="button" className="text-accent-ink hover:underline" onClick={() => passage.refresh()}>{t('Retry', '重试')}</button>
  </div>;
  if (!passage.data) return <span role="status">{t('Loading passage…', '正在读取正文…')}</span>;
  return <p className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-ink" tabIndex={0}>{passage.data.text}</p>;
}

function Evidence({ evidence, run }: { evidence: ResearchEvidence; run: Run }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { kind, sourceId, sourceIds, offset, length, title, url, excerpt } = evidence;
  const sources = run.sources ?? [];
  const source = sourceId ? sources.find(item => item.id === sourceId)
    : sources.find(item => !item.id && item.url === url && item.title === title && item.excerpt === excerpt);
  const label = {
    abstract: t('Abstract only', '仅摘要'), document: t('Saved document', '已保存原件'),
    passage: t('Passage', '正文片段'), analysis: t('Analysis result', '计算结果'),
  }[kind];
  return <div className="grid min-w-0 gap-1 text-xs text-muted" data-evidence={evidence.id}>
    <span>{label}{offset !== undefined && length !== undefined && <code className="ms-2">{offset} + {length} B</code>}</span>
    {kind !== 'analysis' && <SourceLink run={run} source={source ?? { title, url: url ?? '', excerpt }} />}
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-accent-ink">{t('View saved evidence', '查看已保存依据')}</summary>
      <div className="mt-1 grid gap-1.5">
        {kind === 'passage' ? open && <SavedPassage run={run} evidence={evidence} />
          : <p className="whitespace-pre-wrap text-ink">{excerpt}</p>}
        {kind === 'analysis' && evidence.code && <details>
          <summary>{t('Analysis code', '分析代码')}</summary>
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap">{evidence.code}</pre>
        </details>}
        {kind === 'analysis' && !!sourceIds?.length && <>
          <p>{t('Files available during the analysis. Actual use is unverified.', '计算时可访问的文件，无法据此确认实际使用。')}</p>
          {sourceIds.map(id => {
            const item = sources.find(entry => entry.id === id);
            return item ? <SourceLink run={run} source={item} key={id} />
              : <span key={id} className="text-warn">{t('Missing source', '来源记录缺失')}</span>;
          })}
        </>}
      </div>
    </details>
  </div>;
}

// Match review_findings on exact claim text. A correction can change the
// wording, so resolve replacements globally before grouping by claim.
export function CustomizationFindings({ run }: { run: Run }) {
  const { t, language } = useI18n();
  const findings = run.findings ?? [];
  if (!findings.length) return null;
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
  const replaces = new Map(findings.filter(f => f.supersedes).map(f => [f.supersedes!, f]));
  const evidence = new Map(run.evidence?.map(item => [item.id, item]));
  const numbers = new Map(findings.map((item, i) => [item.id, i + 1]));
  const groups = new Map<string, ResearchFinding[]>();
  for (const entry of findings) {
    if (!groups.has(entry.claim)) groups.set(entry.claim, []);
    groups.get(entry.claim)!.push(entry);
  }
  function related(id: string, label: string) {
    const number = numbers.get(id);
    if (!number) return <span className="text-warn">{t('Missing linked finding', '关联记录缺失')}</span>;
    return <a href={'#customization-finding-' + number} className="text-accent-ink hover:underline">{label} #{number}</a>;
  }
  return <details className="customization-goal-details" id="customization-findings">
    <summary>{t('Research findings', '研究判断')}  {groups.size}</summary>
    <div className="mt-2 grid max-h-96 gap-3 overflow-auto rounded-lg bg-inset p-3 text-sm [overflow-wrap:anywhere]">
      <p className="text-xs text-muted">{t('These assessments refer to saved material. Here you can review the evidence, gaps and corrections.',
        '以下是根据已保存材料作出的判断，可核对支持依据、分歧和更正记录。')}</p>
      {[...groups].map(([claim, history]) => {
        const current = history.filter(f => !replaces.has(f.id));
        const supports = current.some(f => f.relation === 'supports');
        const opposes = current.some(f => f.relation === 'contradicts');
        const gap = current.some(f => f.relation === 'gap');
        const missing = current.some(f => f.relation !== 'gap' && !evidence.has(f.evidenceId ?? ''));
        return <section key={claim} className="grid min-w-0 gap-2 rounded-lg bg-panel p-3">
          <div className="flex flex-wrap items-baseline gap-2">
            <h4 className="flex-[1_1_16rem] font-medium whitespace-pre-wrap text-ink">{claim}</h4>
            {!current.length && <span className="badge">{t('Replaced', '已更正')}</span>}
            {opposes && <span className="badge badge--warn">
              {supports ? t('Disputed', '有争议') : t('Counterevidence', '存在反证')}
            </span>}
            {gap && <span className="badge badge--warn">{t('Evidence gap', '依据缺口')}</span>}
            {missing && <span className="badge badge--warn">{t('Missing evidence', '依据缺失')}</span>}
            {supports && !gap && !opposes && !missing && <span className="badge badge--ok">{t('Supported', '有依据支持')}</span>}
          </div>
          {history.map(item => {
            const newer = replaces.get(item.id);
            const reference = evidence.get(item.evidenceId ?? '');
            const number = numbers.get(item.id);
            const relation = {
              supports: t('Support', '支持'), contradicts: t('Objection', '反对'), gap: t('Gap', '缺口'),
            }[item.relation];
            return <div key={item.id} id={'customization-finding-' + number} data-relation={item.relation}
              className="grid min-w-0 gap-1.5 border-t border-line pt-2 target:bg-accent-soft">
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
                <strong>#{number}  {relation}</strong>
                <time>{time.format(item.at)}</time>
                {newer && related(newer.id, t('Replaced by', '已更正为'))}
                {item.supersedes && related(item.supersedes, t('Corrects', '更正了'))}
              </div>
              <p className={'whitespace-pre-wrap ' + (newer ? 'text-muted' : 'text-ink')}>{item.rationale}</p>
              {reference && <Evidence run={run} evidence={reference} />}
            </div>;
          })}
        </section>;
      })}
    </div>
  </details>;
}
