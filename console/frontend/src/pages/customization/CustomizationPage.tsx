import { useLayoutEffect, useRef, useState } from 'react';
import { Skeleton } from '../../components/primitives/Feedback';
import { Drawer } from '../../components/patterns/Drawer';
import PageHeader from '../../components/primitives/PageHeader';
import Popover from '../../components/primitives/Popover';
import { SelectChevron } from '../../components/primitives/Select';
import { useConsoleLocation } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import CustomizationComposer, { SubmissionRecovery } from './CustomizationComposer';
import CustomizationRun from './CustomizationRun';
import { runHarnessLabel } from './answerHarness';
import RegistryPanel from './RegistryPanel';
import KnowledgePanel from './KnowledgePanel';
import ServiceError from './ServiceError';
import type { Run, RunSummary, Status } from '../../../../../customization/contract';
import { catalogChanged, customizationHref, problem, runHref, runsPath, stageLabel, statusPath, useCustomizationRun } from './service';
import './customization.css';

function History({ current }: { current?: string }) {
  const { language, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const history = useResource<RunSummary[]>(runsPath, { enabled: open });
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' });
  const rows = history.data ?? [];
  const project = rows.find(run => run.id === current)?.projectId;
  const runs = !project || all ? rows : rows.filter(run => run.projectId === project);
  return <Popover id="customization-history" width={416} align="end" panelClassName="p-2"
    label={<>{current ? t('Project history', '项目历史') : t('Run history', '运行历史')} <SelectChevron /></>}
    open={open} onOpenChange={value => { setOpen(value); if (!value) setAll(false); }}>
    {close => <>
      {project && <div className="mb-1 flex items-center gap-1 border-b border-line pb-2" role="group"
        aria-label={t('History scope', '历史范围')}>
        <button type="button" id="customization-history-project" className="btn btn--sm btn--ghost aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
          aria-pressed={!all} onClick={() => setAll(false)}>{t('This project', '本项目')}</button>
        <button type="button" id="customization-history-all" className="btn btn--sm btn--ghost aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
          aria-pressed={all} onClick={() => setAll(true)}>{t('All projects', '全部项目')}</button>
      </div>}
      {history.loading || history.refreshing ? <Skeleton label={t('Loading runs…', '正在读取运行历史…')} />
        : history.error ? <div className="flex items-center justify-between gap-2 p-2" role="alert">
          {t('Could not load history.', '无法读取运行历史。')}
          <button type="button" className="btn btn--sm" onClick={history.refresh}>{t('Retry', '重试')}</button>
        </div>
        : !runs.length ? <p className="p-3 text-center text-muted">{t('No runs yet.', '还没有运行记录。')}</p>
        : <ul>
          {runs.map(run => <li key={run.id}>
            <a href={runHref(run.id)} onClick={close} aria-current={current === run.id ? 'page' : undefined}
              data-active={run.active || undefined} className="grid min-w-0 grid-cols-1 gap-1 rounded-lg px-3 py-2 text-ink hover:bg-inset hover:no-underline aria-[current=page]:bg-accent-soft">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="me-auto truncate text-sm font-medium">{run.title}</span>
                {current === run.id && <span className="shrink-0 text-xs text-accent-ink">{t('Viewing', '正在查看')}</span>}
                {run.active && <span className="badge badge--ok shrink-0">{t('Selected', '当前采用')}</span>}
              </span>
              <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                <time className="me-auto">{date.format(run.createdAt)}</time>
                {(run.harness || run.harnessVersion) && <span>{runHarnessLabel(run)}</span>}
                {run.revision != null && <span>{t('Requirements v', '需求版本 ')}{run.revision}</span>}
                <span className="font-mono">#{run.id.slice(0, 7)}</span>
                {run.mode === 'offline' && <span className="text-warn">{t('Simulation', '离线模拟')}</span>}
                {run.nextRunId ? <span className="text-accent-ink">
                  {t('Continued in', '已转入')} #{run.nextRunId.slice(0, 7)} →
                </span> : <span>{run.stoppedWithoutTarget ? t('Stopped without selecting a version', '已停止，未锁定版本')
                  : run.versionKind === 'bare' && run.stage === 'unchanged' ? t('Bare candidate assessed', '裸底座候选评测结束')
                    : stageLabel(run.stage, t)}</span>}
              </span>
            </a>
          </li>)}
        </ul>}
    </>}
  </Popover>;
}

function Header({ runId, projectId, harness, offline, onRegistryClose }: {
  runId?: string; projectId?: string; harness?: Run['harness']; offline?: boolean; onRegistryClose?: () => void;
}) {
  const { t } = useI18n();
  const title = t('Customize Harness', '定制 Harness');
  const [panel, setPanel] = useState<'library' | 'knowledge'>();
  const titles = { library: t('Plugin library', '插件管理'), knowledge: t('Methods and experience', '方法与经验') };
  function close() {
    if (panel === 'library') onRegistryClose?.();
    setPanel(undefined);
  }
  return <><PageHeader title={title} badge={offline &&
    <span className="badge badge--warn">{t('Offline simulation', '离线模拟')}</span>}
    actions={<>
      <a className="btn btn--ghost text-muted" href="https://github.com/zjunlp/HarnessGrad/blob/main/docs/customization/README.md"
        target="_blank" rel="noreferrer">{t('Customization guide', '定制指南')}</a>
      {(['library', 'knowledge'] as const).map(name => <button key={name} type="button" className="btn btn--ghost"
        id={'customization-' + name} disabled={!!runId && !projectId} aria-haspopup="dialog" onClick={() => setPanel(name)}>{titles[name]}</button>)}
      {runId && <a className="btn" href={customizationHref}>{t('New customization', '新建定制')}</a>}
      <History current={runId} />
    </>} />
    {panel && <Drawer open id={'customization-' + panel + '-view'} onClose={close} closeLabel={t('Close', '关闭')}
      labelledBy="customization-manager-heading" header={<h2 id="customization-manager-heading" className="text-lg font-semibold">{titles[panel]}</h2>}>
      {panel === 'library' ? <RegistryPanel runId={runId} projectId={projectId} harness={harness} /> : <KnowledgePanel key={runId} runId={runId} />}
    </Drawer>}
  </>;
}

function Session({ id, initial, onCreated }: { id: string; initial?: Run; onCreated: (run: Run) => void }) {
  const { t } = useI18n();
  const session = useCustomizationRun(id, initial);
  return <>
    <Header runId={id} projectId={session.run?.projectId ?? session.run?.id} harness={session.run?.harness} offline={session.run?.mode === 'offline'}
      onRegistryClose={() => { session.refresh(); window.dispatchEvent(new Event(catalogChanged)); }} />
    <SubmissionRecovery parentId={id} />
    {session.error && <ServiceError error={session.error} retry={session.refresh}
      message={problem(session.error, session.run
        ? t('Updates interrupted. Showing the last received result.', '更新中断，当前展示上次收到的结果。')
        : t('Could not load this run.', '无法读取此运行。'))} />}
    {session.run ? <CustomizationRun {...session} run={session.run} onCreated={onCreated} />
      : !session.error && <Skeleton label={t('Opening this run…', '正在读取运行详情…')} className="card" />}
  </>;
}

function Landing({ onCreated }: { onCreated: (run: Run) => void }) {
  const { t } = useI18n();
  const status = useResource<Status>(statusPath, { timeoutMs: 12000 });
  return <>
    <Header offline={status.data?.mode === 'offline'} onRegistryClose={status.refresh} />
    <section id="customization-create" className="m-auto w-full max-w-[760px] py-6">
      <h2 className="text-center text-2xl font-semibold tracking-tight text-balance">
        {t('What would you like your agent to do?', '你想让 Agent 学会什么？')}
      </h2>
      <p className="mt-2 mb-5 text-center text-sm text-balance text-muted">
        {t('Start with a goal. Try the original first, then compare the results before keeping a change.',
          '说说你的目标。先试原版，再看哪些改动值得保留。')}
      </p>
      <CustomizationComposer status={status} onCreated={onCreated} />
    </section>
  </>;
}

export default function CustomizationPage() {
  const id = useConsoleLocation().searchParams.get('run');
  const page = useRef<HTMLDivElement>(null);
  const [created, setCreated] = useState<Run>();
  useLayoutEffect(() => {
    const main = page.current?.closest('main');
    if (main) main.scrollTop = 0;
    if (id !== created?.id) setCreated(undefined);
  }, [id, created?.id]);
  return <div ref={page} className="page page--centered flex min-h-full flex-col">
    {id ? <Session key={id} id={id} initial={id === created?.id ? created : undefined} onCreated={setCreated} />
      : <Landing onCreated={setCreated} />}
  </div>;
}
