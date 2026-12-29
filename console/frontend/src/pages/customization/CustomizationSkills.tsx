import { attachmentPreview } from './fileTransport.ts';
import { useState } from 'react';
import { Drawer } from '../../components/patterns/Drawer';
import { Copyable } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { Run, Skill } from '../../../../../customization/contract';
import { AnswerBody, RevisionCases } from './CustomizationCases';
import { SourceLabel, SourcePath } from './CustomizationCatalog';
import { requiredBy } from './customizationInput';
import { componentLabel, components, componentUsage, groupComponents, licenseLabel } from './componentTypes';
import PluginHeading from './PluginHeading';
import { startingVersionOnly } from './caseLinks';
import { harnessName } from './answerHarness';
import { ResearchLinks } from './CustomizationFindings';

export function selectedRevision(run: Run) {
  // The coordinator also moves this pointer during trials. Only a completed
  // selection can identify a candidate as the final one.
  const selected = run.stage === 'ready' || (run.stage === 'unchanged' && run.versionKind === 'bare');
  if (!selected || run.stoppedWithoutTarget || !run.selectedAttempt || !run.attempts?.[run.selectedAttempt - 1]) return;
  return run.selectedAttempt;
}

function SkillFiles({ skill, dependencies, omit }: { skill: Skill; dependencies: string[]; omit?: () => void }) {
  const { t } = useI18n();
  const { derivedFrom, runtime, requires, entry, history } = skill;
  const [path, setPath] = useState(() => (skill.kind === 'reference' || skill.kind === 'template') &&
    entry && Object.hasOwn(skill.files ?? {}, entry) ? entry : 'SKILL.md');
  const files = { ...skill.files, 'SKILL.md': skill.markdown };
  const content = path === 'SKILL.md' ? skill.markdown : skill.files?.[path];
  const encoding = skill.fileEncodings?.[path];
  const origin = skill.origin ?? derivedFrom;
  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-base font-semibold">{skill.name}
        <span className="badge ms-2">{componentLabel(skill.kind, t)}</span>
      </h3>
      {omit && !dependencies.length && <button type="button" className="btn btn--sm" onClick={omit} aria-haspopup="dialog" data-omit={skill.name}>
        {t('Compare without this component', '移除此组件做对照')}
      </button>}
    </div>
    <p className="text-sm text-muted">{skill.summary}</p>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs text-muted">
      <dt>{t('Usage', '使用方式')}</dt><dd>{componentUsage(skill.kind, t)}</dd>
      <dt>{t('Source', '来源')}</dt>
      <dd>{origin ? <><SourceLabel origin={origin} /> <SourcePath origin={origin} /></> : t('No catalog reference', '无目录引用')}</dd>
      {origin && <><dt>{derivedFrom && !skill.origin ? t('Derived from', '改编自') : t('Component ID', '组件标识')}</dt>
        <dd>{origin.id}{!origin.id.endsWith('@' + origin.version) && ' ' + origin.version}</dd></>}
      {derivedFrom && skill.origin && <><dt>{t('Derived from', '改编自')}</dt><dd>{derivedFrom.id} <SourcePath origin={derivedFrom} /></dd></>}
      {origin?.author && <><dt>{t('Author', '作者')}</dt><dd>{origin.author}</dd></>}
      {origin?.license && <><dt>{t('License', '许可')}</dt><dd>{licenseLabel(origin.license, t)}</dd></>}
      {origin?.upstreamId && <><dt>{t('Upstream component', '上游组件')}</dt><dd>{origin.upstreamId}</dd></>}
      {entry && <><dt>{t('Entry file', '入口文件')}</dt><dd>
        <button type="button" className="font-mono text-accent-ink" disabled={!Object.hasOwn(files, entry)}
          onClick={() => setPath(entry)}>{entry}</button>
      </dd></>}
      {runtime && <><dt>{t('Runtime', '运行环境')}</dt><dd>
        {[runtime.harness && harnessName(runtime.harness), runtime.python && 'Python ' + runtime.python,
          ...(runtime.packages ?? [])].filter(Boolean).join(', ')}
      </dd></>}
      {!!requires?.length && <><dt>{t('Dependencies', '依赖组件')}</dt>
        <dd>{requires.map(dep => <div key={dep.name} title={dep.sha256}>{dep.name} {dep.optional ? t('(optional)', '（可选）') : ''}</div>)}</dd></>}
      {!!dependencies.length && <><dt>{t('Required by', '不可单独移除')}</dt>
        <dd>{dependencies.join(', ')} {t('requires this component.', '依赖此组件。')}</dd></>}
    </dl>
    {!!history?.length && <details className="text-xs text-muted">
      <summary className="cursor-pointer text-accent-ink">{t('Component history', '组件历史')} {history.length}</summary>
      {history.map((row, i) => <p className="mt-1" key={i}>{row.name} <code>{row.sha256}</code> {row.summary}</p>)}
    </details>}
    <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-3" role="group" aria-label={t('Files', '文件')}>
      {Object.keys(files).sort().map(file => <button type="button" key={file} aria-pressed={path === file}
        onClick={() => setPath(file)} className="btn btn--sm min-w-0 font-mono aria-pressed:bg-accent-soft aria-pressed:text-accent-ink">
        {file}
      </button>)}
      {content !== undefined && !encoding && <span className="ms-auto text-xs text-muted">
        <Copyable value={content} label={t('Copy', '复制') + ' ' + path}>{t('Copy', '复制')}</Copyable>
      </span>}
    </div>
    <pre className="rounded-lg bg-inset p-3 font-mono text-sm/6 whitespace-pre-wrap break-all">
      {content !== undefined && attachmentPreview(content, encoding)}
    </pre>
  </div>;
}

export default function CustomizationSkills({ run, onClose, onOmit, initialRevision }: {
  run: Run; onClose: () => void; onOmit: (name: string) => void; initialRevision?: number;
}) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(initialRevision ? initialRevision - 1 : undefined);
  const [component, setComponent] = useState<string>();
  const attempts = run.attempts ?? [];
  const retained = startingVersionOnly(run) || run.stoppedWithoutTarget;
  const chosen = selectedRevision(run);
  // When the original is retained, open the last trial for inspection only.
  const focus = run.selectedAttempt ?? run.editingAttempt;
  const current = !retained && focus && attempts[focus - 1] ? focus : attempts.length;
  const index = revision ?? current - 1;
  const attempt = attempts[index];
  const skills = attempt?.skills ?? components(run);
  const groups = groupComponents(skills, item => item.plugin);
  const selected = skills.find(item => item.name === component) ?? skills[0];
  const delivered = chosen;
  const canOmit = run.stage === 'ready' && (!attempts.length || index + 1 === delivered) && components(run).length > 1;
  const prompt = run.comparisons?.find(row => row.kind === 'development' || row.kind === 'ablation')?.check.prompt ?? run.trial;
  return <Drawer open onClose={onClose} id="customization-skill-view" labelledBy="customization-skill-heading"
    header={<h2 id="customization-skill-heading" className="text-base font-semibold">
      {retained ? t('Trial candidates', '试过的候选版本') : t('Changes and files', '改动与文件')}
    </h2>}
    closeLabel={t('Close', '关闭')}
    bodyKey={index}
    headerActions={attempts.length > 1 && <Select id="customization-attempt" className="input text-sm"
      aria-label={t('Candidate revision', '候选版本')} value={index} onValueChange={value => setRevision(Number(value))}
      options={attempts.map((_, i) => ({
        value: i, label: t(`Revision ${i + 1}`, `第 ${i + 1} 版`),
        detail: chosen === i + 1 && !run.reuseSkill ? t('Selected by agent', '主 Agent 选中') : undefined,
      }))} />}>
    <div className="grid min-w-0 gap-4 [overflow-wrap:anywhere]">
      {run.stoppedWithoutTarget && <p className="text-sm text-muted">{t('No version selected. Earlier trials are shown below.', '未锁定版本，以下为已有试用记录。')}</p>}
      {startingVersionOnly(run) && <p className="text-sm text-muted">
        {t('The starting version was retained. No candidate was packaged.', '本次保留起始版本，未打包候选版本。')}
      </p>}
      {attempt && <section className="grid gap-2 rounded-lg bg-inset p-3">
        <h3 className="font-semibold">{t('Reason for the change', '改动依据')}</h3>
        <p className="text-sm/6 whitespace-pre-wrap">{attempt.reason}</p>
        {attempt.changes.length > 0 && <ul className="grid list-disc gap-1 ps-5 text-sm text-muted">
          {attempt.changes.map((change, i) => <li key={i}>{change}</li>)}
        </ul>}
        {attempt.citations?.map((citation, i) => {
          const evidence = run.evidence?.find(entry => entry.id === citation.evidenceId);
          return <details key={i} className="text-sm">
            <summary>{citation.component} — {citation.claim}</summary>
            <strong>{evidence?.title}</strong>
            <p className="whitespace-pre-wrap">{evidence?.excerpt}</p>
            {evidence && <ResearchLinks run={run} evidenceIds={[evidence.id]} claim={citation.claim} />}
          </details>;
        })}
        {!attempt.comparisons?.length && attempt.answer && <details key={index}>
          <summary className="text-accent-ink">{t('Development result for this revision', '本版开发试用结果')}</summary>
          {prompt && <p className="my-2 rounded-lg bg-panel p-2 text-sm/6 whitespace-pre-wrap">{prompt}</p>}
          <AnswerBody answer={attempt.answer} verdict={attempt.verdict} skills={skills} />
        </details>}
      </section>}
      {!!attempt?.comparisons?.length && <RevisionCases run={run} rows={attempt.comparisons} skills={skills} />}
      {(skills.length > 1 || selected?.plugin) && <div className="flex flex-wrap gap-2" role="group" aria-label={t('Components', '组件')}>
        {groups.map(({ plugin, items }) => <div key={items[0].name} className={plugin ? 'grid w-full min-w-0 gap-2' : 'contents'}>
          {plugin && <PluginHeading plugin={plugin} />}
          {skills.length > 1 && <div className={plugin ? 'flex min-w-0 flex-wrap gap-2' : 'contents'}>
            {items.map(item => <button key={item.name} type="button" onClick={() => setComponent(item.name)}
              data-kind={item.kind ?? 'skill'} aria-pressed={item === selected}
              className="btn min-w-0 text-sm aria-pressed:bg-accent-soft aria-pressed:text-accent-ink">
              {item.name}<span className="ms-1 text-xs text-muted">{componentLabel(item.kind, t)}</span>
            </button>)}
          </div>}
        </div>)}
      </div>}
      {!selected && <p className="text-sm text-muted">{t('No component files in this revision.', '此版本没有组件文件。')}</p>}
      {selected && <SkillFiles key={index + '/' + selected.name} skill={selected} dependencies={requiredBy(skills, selected.name)}
        omit={canOmit ? () => onOmit(selected.name) : undefined} />}
    </div>
  </Drawer>;
}
