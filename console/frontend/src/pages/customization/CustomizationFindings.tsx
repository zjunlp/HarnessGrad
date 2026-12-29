import { useState } from 'react';
import { useResource } from '../../core/resources';
import type { Check, ResearchEvidence, ResearchFinding, Run, Source } from '../../../../../customization/contract';
import { linkedFindings } from '../../../../../customization/src/citation-links';
import type { OriginalRef } from '../../../../../customization/src/field/types';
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

export function EvidenceReader({ evidence }: { evidence: ResearchEvidence }) {
  const { t } = useI18n();
  const receipt = evidence.receipt;
  if (!receipt) return null;
  const actor = receipt.actor === 'planner' ? t('Planner', '主 Agent') :
    receipt.actor === 'reviewer' ? t('Reviewer', '验收 Agent') :
      receipt.delegatedBy === 'reviewer' ? t('Researcher for reviewer', '验收 Agent 委托的研究员') :
        t('Researcher for planner', '主 Agent 委托的研究员');
  return <p>{actor} · {receipt.tool}{receipt.cached && t(' · Cached abstract', ' · 复用缓存摘要')}</p>;
}

export function Evidence({ evidence, run }: { evidence: ResearchEvidence; run: Run }) {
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
        <EvidenceReader evidence={evidence} />
        {kind === 'passage' ? open && <SavedPassage run={run} evidence={evidence} />
          : <p className="whitespace-pre-wrap text-ink">{excerpt}</p>}
        {evidence.sha256 && <code className="break-all">
          {kind === 'analysis' && t('Code hash ', '代码摘要 ')}SHA-256 {evidence.sha256}
        </code>}
        {kind === 'analysis' && evidence.code && <details>
          <summary>{t('Analysis code', '分析代码')}</summary>
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap">{evidence.code}</pre>
        </details>}
        {kind === 'analysis' && evidence.outputs?.map(output => <a key={output.id}
          className="text-accent-ink hover:underline" download={output.name}
          href={runsPath + '/' + encodeURIComponent(run.id) + '/research-outputs/' +
            encodeURIComponent(evidence.id) + '/' + encodeURIComponent(output.id)}>
          {t('Download ', '下载 ')}{output.name} · {output.bytes} B
        </a>)}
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

type ResearchContext = Pick<Check, 'trialMaterials' | 'conditions' | 'doubts' | 'provenance'>;

// Follow retained IDs, never a current download with the same URL or filename.
export function ResearchLinks({ run, check, evidenceIds = [], originalRefs, claim, label, historyOnly }: {
  run: Run; check?: ResearchContext; evidenceIds?: string[]; originalRefs?: OriginalRef[]; claim?: string; label?: string;
  historyOnly?: boolean;
}) {
  const { t } = useI18n();
  const { trialMaterials: materials, conditions, doubts, provenance } = check ?? {};
  const sourceIds = new Set(originalRefs?.flatMap(ref => ref.kind === 'source' &&
    (!ref.sourceRunId || ref.sourceRunId === run.id) ? [ref.id] : []));
  if (!materials && !conditions?.length && !doubts?.length && !provenance && !evidenceIds.length && !sourceIds.size) return null;
  const ids = new Set([...evidenceIds, ...materials?.evidenceIds ?? [],
    ...materials?.files?.flatMap(file => file.evidenceId ? [file.evidenceId] : []) ?? [],
    ...materials?.criterionEvidence?.flatMap(item => item.evidenceIds) ?? []]);
  for (const proof of run.acceptance?.proofs ?? []) {
    if (sourceIds.has(proof.id)) for (const id of proof.sourceEvidenceIds ?? []) ids.add(id);
  }
  const urls = new Set(run.sources?.flatMap(item => {
    const href = sourceIds.has(item.url) && sourceHref(item.url);
    return href ? [href] : [];
  }));
  for (const item of run.evidence ?? []) {
    if (sourceIds.has(item.id) || (item.kind === 'document' && item.sourceId && sourceIds.has(item.sourceId))) ids.add(item.id);
  }
  const history = linkedFindings(run.findings ?? [], ids, claim ? [claim] : [], [...sourceIds]);
  const numbers = new Map(history.map((item, i) => [item.id, i + 1]));
  const replacements = new Map(history.filter(item => item.supersedes).map(item => [item.supersedes!, item.id]));
  const saved = new Map(run.evidence?.map(item => [item.id, item]));
  const references = historyOnly ? [] : [...ids].flatMap(id => saved.get(id) ?? []);
  if (!references.length && !history.length && !urls.size && !conditions?.length && !doubts?.length && !provenance) return null;
  return <details className="customization-goal-details min-w-0 text-xs [overflow-wrap:anywhere]">
    <summary className="cursor-pointer text-accent-ink">{label ?? t('Sources and scope', '来源与适用范围')}
      {(!!doubts?.length || history.some(item => item.relation !== 'supports' || item.supersedes)) &&
        <span className="ms-2 text-warn">{t('Review caveats and corrections', '查看疑点与更正')}</span>}
    </summary>
    <div className="mt-1.5 grid gap-2 rounded-lg bg-inset p-3">
      {provenance && <p>{t('Reported source', '登记来源')} · {Object.values(provenance).filter(Boolean).join(' · ')}</p>}
      {conditions?.map((text, i) => <p key={i}>{t('Applies when', '适用条件')} · {text}</p>)}
      {doubts?.map((text, i) => <p className="text-warn" key={i}>{t('Open question', '疑点')} · {text}</p>)}
      {[...urls].map(url => <a key={url} className="text-accent-ink hover:underline"
        target="_blank" rel="noopener noreferrer" href={url}>{t('Source URL', '来源网址')} · {url}</a>)}
      {references.map(item => <div key={item.id} className="grid gap-1">
        {materials?.files?.filter(file => file.evidenceId === item.id).map(file =>
          <span key={file.id + file.use}>{file.use === 'input' ? t('Input', '输入') :
            file.use === 'output' ? t('Reference file', '参考文件') : t('Expected reply', '期望正文')} · {file.name}</span>)}
        {materials?.criterionEvidence?.filter(link => link.evidenceIds.includes(item.id)).map(link =>
          <span key={link.criterion}>{t('Criterion', '判项')} · {link.criterion}</span>)}
        <Evidence run={run} evidence={item} />
      </div>)}
      {history.map(item => {
        const replacedBy = replacements.get(item.id);
        const other = item.evidenceId && !ids.has(item.evidenceId) && saved.get(item.evidenceId);
        return <div key={item.id} className="grid gap-1 border-t border-line pt-1.5">
          <strong className={replacedBy ? 'text-muted' : item.relation === 'supports' ? '' : 'text-warn'}>
            #{numbers.get(item.id)} · {item.relation === 'supports' ? t('Support', '支持') :
              item.relation === 'gap' ? t('Evidence gap', '依据缺口') : t('Counterevidence', '反证')}
            {replacedBy && t(' · Replaced by #', ' · 已更正为 #') + numbers.get(replacedBy)}
          </strong>
          <p>{item.claim}</p>
          <p className="whitespace-pre-wrap">{item.rationale}</p>
          {other && <Evidence run={run} evidence={other} />}
        </div>;
      })}
    </div>
  </details>;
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
