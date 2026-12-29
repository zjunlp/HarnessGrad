import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import { TryoutAudit, type TryoutEvidence } from './TryoutAudit';
import type { Answer } from '../../../../../customization/contract';
import { Uncollected } from './Uncollected';

type Attempt = {
  id: string;
  prompt: string;
  state: 'running' | 'completed' | 'interrupted' | 'failed';
  startedAt: number;
  pair?: { side: 'delivered' | 'bare'; other: string };
};

type Selected = Attempt & TryoutEvidence & {
  browser: boolean;
  standalone?: true;
  pathsShown?: boolean;
  activity?: string;
  message?: string;
  output?: string;
  files: { path: string; size: number }[];
  missing?: string[];
  open?: true;
  collectionUnavailable?: true;
  artifactOmissions?: Answer['artifactOmissions'];
  extraFiles?: number;
  executing?: boolean;
  notStarted?: boolean;
  elapsedMs?: number;
  model?: string;
  harnessVersion?: string;
};

export type TryoutStatus = {
  state: 'ready' | 'unavailable';
  code?: string;
  model?: string;
  modelRevision?: string;
  comparison?: import('../../../../../customization/src/delivery-contract').DeploymentComparison;
  modelEndpoint?: 'loopback' | 'remote';
  archiveSha256: string;
  browserAvailable: boolean;
  active?: string;
  attempts: Attempt[];
  selected?: Selected;
  peer?: Selected;
};

// Never group identical prompts or timestamps. Either side can be the first
// row returned by the server, including when reopening an older comparison.
function pairOf<T extends Attempt>(item: T, other?: T): [T, T] | undefined {
  if (!item.pair || !other?.pair || item.id !== other.pair.other || other.id !== item.pair.other ||
    item.pair.side === other.pair.side) return;
  return item.pair.side === 'delivered' ? [item, other] : [other, item];
}

function historyRows(attempts: Attempt[]) {
  const byId = new Map(attempts.map(item => [item.id, item]));
  const rows: [Attempt, Attempt?][] = [];
  for (const row of attempts) {
    const pair = row.pair && pairOf(row, byId.get(row.pair.other));
    if (!pair) rows.push([row]);
    else if (row === pair[0]) rows.push(pair);
  }
  return rows;
}

function useLabels() {
  const { t } = useI18n();
  return {
    delivered: t('Delivery package', '交付包'),
    bare: t('Without plugin', '无插件底座'),
    running: t('Running', '运行中'), waiting: t('Waiting', '等待中'),
    completed: t('Finished', '已结束'), failed: t('Failed', '运行失败'), interrupted: t('Interrupted', '已中断'),
  };
}

function TryoutState({ item }: { item: Selected }) {
  const { t, language } = useI18n();
  const labels = useLabels();
  const waiting = item.pair && item.state === 'running' && !item.executing;
  const ms = item.notStarted ? undefined : item.elapsedMs;
  return <>
    <span role="status" className={item.state === 'failed' ? 'badge badge--bad' : item.state === 'running' && !waiting
      ? 'badge badge--accent' : 'badge'}>
      {item.pair && <span className="sr-only">{labels[item.pair.side]} </span>}
      {item.notStarted ? t('Not started', '未启动') : waiting ? labels.waiting : labels[item.state]}
    </span>
    {ms != null && <span className="tabular-nums">{t('Elapsed ', '耗时 ')}
      {ms < 1000 ? ms + t(' ms', ' 毫秒')
        : (ms / 1000).toLocaleString(language, { maximumFractionDigits: 1 }) + t(' s', ' 秒')}</span>}
  </>;
}

function TryoutModel({ item }: { item: Selected }) {
  const { t } = useI18n();
  return <>
    {item.model && <span>{t('Model ', '答题模型 ')}{item.model}</span>}
    {item.harnessVersion && <span>{t('Harness version ', '底座版本 ')}{item.harnessVersion}</span>}
  </>;
}

function TryoutProgress({ item, prefix }: { item: Selected; prefix: string }) {
  return <>
    {!item.notStarted && item.activity && <p id={prefix + '-activity'} role="status" className="whitespace-pre-wrap text-muted">{item.activity}</p>}
    {item.message && <p className="whitespace-pre-wrap text-warn">{item.message}</p>}
  </>;
}

function TryoutReply({ item, prefix }: { item: Selected; prefix: string }) {
  const { t } = useI18n();
  const Heading = prefix === 'tryout' ? 'h3' : 'h4';
  if (item.state !== 'completed' || item.notStarted) return null;
  if (!item.output) return prefix !== 'tryout'
    ? <p className="text-xs text-muted md:row-start-3">{t('No text reply.', '没有文字答复。')}</p> : null;
  return <div className={prefix !== 'tryout' ? 'min-w-0 md:row-start-3' : 'min-w-0'}>
    <Heading className="mb-2 font-semibold">{t('Reply', '答复正文')}</Heading>
    <pre id={prefix + '-output'} className="whitespace-pre-wrap rounded-lg bg-inset p-4 font-sans leading-6">{item.output}</pre>
  </div>;
}

function TryoutFiles({ item, path, prefix }: { item: Selected; path: string; prefix: string }) {
  const { t, language } = useI18n();
  const labels = useLabels();
  if (item.notStarted || item.state !== 'completed' ||
      (!item.open && !item.collectionUnavailable && !item.files.length && !item.missing?.length && !item.extraFiles)) return null;
  const Heading = prefix === 'tryout' ? 'h3' : 'h4';
  return <div id={prefix + '-files'} className="grid min-w-0 gap-2">
    <Heading className="font-semibold">{t('Files', '文件')}</Heading>
    {item.collectionUnavailable ? <p className="text-xs text-warn">{t('File collection unavailable', '缺少文件采集记录')}</p>
      : item.open && !item.files.length && <p className="text-xs text-muted">{t('No files collected', '未收取到文件')}</p>}
    {item.files.map(file => <a key={file.path} download
      href={path + '/download?' + new URLSearchParams({ attempt: item.id, path: file.path })}
      className="flex min-w-0 items-center gap-2 rounded-lg border border-line px-3 py-2 text-accent-ink hover:bg-inset">
      <span>{item.pair && <span className="sr-only">{labels[item.pair.side]} </span>}{t('Download ', '下载 ')}{file.path}</span>
      <span className="ms-auto shrink-0 text-xs text-muted">{file.size.toLocaleString(language)} B</span>
    </a>)}
    {item.missing?.map(file => <p key={file} className="text-xs text-warn">{t('Missing file ', '未生成文件 ')}{file}</p>)}
    <Uncollected count={item.extraFiles} reasons={item.artifactOmissions} />
  </div>;
}

function TryoutSide({ item, path, sharedModel }: { item: Selected; path: string; sharedModel: boolean }) {
  const { t } = useI18n();
  const labels = useLabels();
  const side = item.pair!.side;
  const next = side === 'delivered' ? 'bare' : 'delivered';
  const prefix = 'tryout-' + side;
  function jump() {
    const heading = document.getElementById('tryout-' + next + '-heading');
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: 'start' });
  }
  return <section id={prefix} data-side={side} data-state={item.state} aria-labelledby={prefix + '-heading'}
    className="grid min-w-0 content-start items-start gap-4 border-t border-line pt-4 md:row-span-3 md:grid-rows-subgrid">
    <div className="grid min-w-0 gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted">
        <h3 tabIndex={-1} id={prefix + '-heading'} className="scroll-mt-4 text-base font-semibold text-ink">{labels[side]}</h3>
        <TryoutState item={item} />
        <button type="button" className="ms-auto text-accent-ink md:hidden" onClick={jump}>
          {t('View ', '查看')}{labels[next]}</button>
      </div>
      {!sharedModel && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted"><TryoutModel item={item} /></div>}
      <TryoutProgress item={item} prefix={prefix} />
    </div>
    <div className="grid min-w-0 gap-4 empty:hidden">
      <TryoutFiles item={item} path={path} prefix={prefix} />
      {!item.standalone && !item.notStarted && item.state !== 'running' &&
        <TryoutAudit item={item} completed={item.state === 'completed'} prefix={prefix} />}
    </div>
    <TryoutReply item={item} prefix={prefix} />
  </section>;
}

export function TryoutHistory({ data, path, busy, select }: {
  data: TryoutStatus; path: string; busy: boolean; select: (id: string) => void;
}) {
  const { t, language } = useI18n();
  const labels = useLabels();
  const selected = data.selected;
  if (!data.attempts.length || !selected)
    return <p className="py-5 text-center text-muted">{t('No simulations yet.', '暂无试用记录。')}</p>;
  const pair = pairOf(selected, data.peer);
  const item = pair?.[0] ?? selected;
  const completed = item.state === 'completed';
  const state = pair?.some(row => row.state === 'running') ? 'running'
    : pair && pair[1].state !== item.state ? 'mixed' : item.state;
  const sharedModel = !!pair && pair[0].model === pair[1].model && pair[0].harnessVersion === pair[1].harnessVersion;
  const options = historyRows(data.attempts).map(([row, other]) => {
    // Attempt summaries only say whether the group is active. Only the
    // selected records identify which harness is actually executing.
    const status = !other || other.state === row.state ? labels[row.state]
      : row.state === 'running' || other.state === 'running' ? labels.running
      : labels.delivered + ' ' + labels[row.state] + ' / ' + labels.bare + ' ' + labels[other.state];
    return {
      value: row.id, label: (other ? t('Comparison ', '同题对照 ') : '') + new Date(row.startedAt).toLocaleString(language),
      detail: status + '  ' + row.prompt,
    };
  });
  return <article className="grid min-w-0 gap-5" id="tryout-result" data-state={state}>
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted">
      <Select id="tryout-history" className="input min-w-0 max-w-full sm:w-fit" aria-label={t('Simulation history', '试用记录')}
        value={item.id} disabled={busy} onValueChange={select} options={options} detailsInMenu />
      {!pair && <TryoutState item={item} />}
      <span>{item.standalone ? t('Standalone task', '独立任务') : item.browser ? t('Browser page', '浏览器页面') : t('Local service', '本地交互服务')}</span>
      {!pair && <TryoutModel item={item} />}
      {pair ? <span className="sm:ms-auto">{t('Compare the results yourself. No automatic ranking.', '请自行对照结果，试用不自动判优。')}</span>
        : completed && <span className="sm:ms-auto">{t(
          'Review the results yourself. Simulations are not graded.', '试用不做验收评分，请自行核对结果。')}</span>}
    </div>
    <div className="grid min-w-0 gap-1.5">
      <h3 className="font-semibold">{t('Task', '试用任务')}</h3>
      <p className="whitespace-pre-wrap leading-6">{item.prompt}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted empty:hidden">
        {sharedModel && <TryoutModel item={item} />}
        {item.pathsShown !== undefined && <span>{item.pathsShown
          ? t('The retrieval list was included in the request.', '已将取回文件清单附在请求中')
          : t('The retrieval list was used for collection only.', '取回文件清单仅用于收集文件')}</span>}
      </div>
      {!pair && item.pair && <p className="text-warn">{labels[item.pair.side]} {t('The other result is unavailable.', '另一侧记录不可用。')}</p>}
      {!pair && <TryoutProgress item={item} prefix="tryout" />}
    </div>
    {pair ? <div className="grid min-w-0 gap-x-6 gap-y-4 md:grid-cols-2">
      {pair.map(side => <TryoutSide key={side.id} item={side} path={path} sharedModel={sharedModel} />)}
    </div> : <div className={item.output ? 'grid min-w-0 items-start gap-6 md:grid-cols-[minmax(0,1fr)_minmax(16rem,34%)]' : ''}>
      <TryoutReply item={item} prefix="tryout" />
      <div className="grid min-w-0 gap-5">
        <TryoutFiles item={item} path={path} prefix="tryout" />
        {!item.standalone && !item.notStarted && item.state !== 'running' && <TryoutAudit key={item.id} item={item} completed={completed} />}
      </div>
    </div>}
  </article>;
}
