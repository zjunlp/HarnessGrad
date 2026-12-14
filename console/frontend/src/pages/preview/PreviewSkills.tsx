import { useState } from 'react';
import { Drawer } from '../../components/patterns/Drawer';
import { Copyable } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { Run, Skill } from '../../../../../customization/contract';
import { AnswerBody, RevisionCases } from './PreviewCases';

export function components(run: Run) {
  return run.skills ?? (run.skill ? [run.skill] : []);
}

export function selectedRevision(run: Run) {
  // The coordinator also moves this pointer during trials. Only a completed
  // selection can identify a candidate as the final one.
  if (run.stage !== 'ready' || !run.selectedAttempt || !run.attempts?.[run.selectedAttempt - 1]) return;
  return run.selectedAttempt;
}

function SkillFiles({ skill, omit }: { skill: Skill; omit?: () => void }) {
  const { t } = useI18n();
  const [path, setPath] = useState('SKILL.md');
  const files = { ...skill.files, 'SKILL.md': skill.markdown };
  const content = path === 'SKILL.md' ? skill.markdown : skill.files?.[path];
  const { origin } = skill;
  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-base font-semibold">{skill.name}</h3>
      {omit && <button type="button" className="btn btn--sm" onClick={omit} aria-haspopup="dialog" data-omit={skill.name}>
        {t('Compare without this component', '移除此组件做对照')}
      </button>}
    </div>
    <p className="text-sm text-muted">{skill.summary}</p>
    {origin && <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs text-muted">
      <dt>{t('Component', '组件')}</dt><dd>{origin.id} {origin.version}</dd>
      {origin.author && <><dt>{t('Author', '作者')}</dt><dd>{origin.author}</dd></>}
      {origin.license && <><dt>{t('License', '许可')}</dt><dd>{origin.license}</dd></>}
      {origin.source && <><dt>{t('Source', '来源')}</dt><dd>{origin.source}</dd></>}
    </dl>}
    <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-3" role="group" aria-label={t('Files', '文件')}>
      {Object.keys(files).sort().map(file => <button type="button" key={file} aria-pressed={path === file}
        onClick={() => setPath(file)} className="btn btn--sm min-w-0 font-mono aria-pressed:bg-accent-soft aria-pressed:text-accent-ink">
        {file}
      </button>)}
      {content !== undefined && <span className="ms-auto text-xs text-muted">
        <Copyable value={content} label={t('Copy', '复制') + ' ' + path}>{t('Copy', '复制')}</Copyable>
      </span>}
    </div>
    <pre className="rounded-lg bg-inset p-3 font-mono text-sm/6 whitespace-pre-wrap">{content}</pre>
  </div>;
}

export default function PreviewSkills({ run, onClose, onOmit }: {
  run: Run; onClose: () => void; onOmit: (name: string) => void;
}) {
  const { t } = useI18n();
  const [revision, setRevision] = useState<number>();
  const [component, setComponent] = useState<string>();
  const attempts = run.attempts ?? [];
  const retained = run.stage === 'unchanged';
  const chosen = selectedRevision(run);
  // When the original is retained, open the last trial for inspection only.
  const current = !retained && run.selectedAttempt && attempts[run.selectedAttempt - 1]
    ? run.selectedAttempt : attempts.length;
  const index = revision ?? current - 1;
  const attempt = attempts[index];
  const skills = attempt?.skills ?? components(run);
  const selected = skills.find(item => item.name === component) ?? skills[0];
  const delivered = chosen ?? (run.selectedAttempt == null ? attempts.length : undefined);
  const canOmit = run.stage === 'ready' && index + 1 === delivered && components(run).length > 1;
  const prompt = run.comparisons?.find(row => row.kind === 'development' || row.kind === 'ablation')?.check.prompt ?? run.trial;
  return <Drawer open onClose={onClose} id="preview-skill-view" labelledBy="preview-skill-heading"
    header={<h2 id="preview-skill-heading" className="text-base font-semibold">
      {retained ? t('Trial candidates', '试过的候选版本') : t('Changes and files', '改动与文件')}
    </h2>}
    closeLabel={t('Close', '关闭')}
    bodyKey={index}
    headerActions={attempts.length > 1 && <Select id="preview-attempt" className="input text-sm"
      aria-label={t('Candidate revision', '候选版本')} value={index} onValueChange={value => setRevision(Number(value))}
      options={attempts.map((_, i) => ({
        value: i, label: t(`Revision ${i + 1}`, `第 ${i + 1} 版`),
        detail: chosen === i + 1 && !run.reuseSkill ? t('Selected by agent', '主 Agent 选中') : undefined,
      }))} />}>
    <div className="grid min-w-0 gap-4 [overflow-wrap:anywhere]">
      {retained && <p className="text-sm text-muted">
        {t('Original retained. No candidate was packaged.', '本次保留原版，候选版本均未打包。')}
      </p>}
      {attempt && <section className="grid gap-2 rounded-lg bg-inset p-3">
        <h3 className="font-semibold">{t('Reason for the change', '改动依据')}</h3>
        <p className="text-sm/6 whitespace-pre-wrap">{attempt.reason}</p>
        {attempt.changes.length > 0 && <ul className="grid list-disc gap-1 ps-5 text-sm text-muted">
          {attempt.changes.map((change, i) => <li key={i}>{change}</li>)}
        </ul>}
        {!attempt.comparisons?.length && attempt.answer && <details key={index}>
          <summary className="text-accent-ink">{t('Development result for this revision', '本版开发试用结果')}</summary>
          {prompt && <p className="my-2 rounded-lg bg-panel p-2 text-sm/6 whitespace-pre-wrap">{prompt}</p>}
          <AnswerBody answer={attempt.answer} verdict={attempt.verdict} />
        </details>}
      </section>}
      {!!attempt?.comparisons?.length && <RevisionCases run={run} rows={attempt.comparisons} />}
      {skills.length > 1 && <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('Components', '组件')}>
        {skills.map(item => <button key={item.name} type="button" onClick={() => setComponent(item.name)}
          aria-pressed={item === selected} className="btn text-sm aria-pressed:bg-accent-soft aria-pressed:text-accent-ink">
          {item.name}
        </button>)}
      </div>}
      {selected && <SkillFiles key={index + '/' + selected.name} skill={selected}
        omit={canOmit ? () => onOmit(selected.name) : undefined} />}
    </div>
  </Drawer>;
}
