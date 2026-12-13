import { memo, useState, type ReactNode } from 'react';
import { Timeline, TimelineChip, TimelineItem, type TimelineTone } from '../../components/primitives/Timeline';
import { commandView } from './command';
import { display, jsonText, scoreText, type TraceEvent, type TraceRecord, type Translate } from './model';

const fields = ['type', 'event', 'role', 'tool', 'status', 'message', 'text', 'error'];
const recordLabels: Record<string, [string, string]> = {
  command: ['Command', '执行命令'], reply: ['Model reply', '模型回复'],
  identity: ['Run configuration', '运行配置'], env: ['Environment state', '环境状态'],
  meta: ['Run information', '运行信息'], raw: ['Unrecognized raw record', '未识别的原始记录'],
  structured: ['Other record', '其他记录'],
};

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function Output({ text, chars, t, code = false }: {
  text: string; chars?: unknown; t: Translate; code?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.split('\n').length;
  const clamped = lines > 14 && !expanded;
  return <>
    <pre className={'out obs-output' + (code ? ' trace-code' : '')}
      data-clamped={lines > 14} data-full={expanded || undefined}
      style={{ maxHeight: clamped ? '21rem' : 'none' }}>{text}</pre>
    {clamped && <button className="btn btn--sm" type="button" data-expand
      onClick={() => setExpanded(true)}>
      {t('Expand all', '展开全部')} ({lines} {t('lines', '行')}{chars != null ? ', ' + display(chars) + ' ' + t('characters', '字符') : ''})
    </button>}
  </>;
}

function TraceBody({ event, t }: { event: TraceEvent; t: Translate }) {
  let content: ReactNode;
  switch (event.kind) {
    case 'command': {
      const command = commandView(event.command);
      content = <div className="cmd space-y-2">
        <div className="cmd-line font-mono break-all"><span aria-hidden="true">$ </span>
          {command.parsed ? command.prefix.join(' ') : command.raw}</div>
        {command.parsed && <>
          <p className="field__hint">{t('--code argument (decoded for display)', '--code 参数（按引号解码显示）')}</p>
          <Output text={command.code} t={t} code />
          {command.suffix.length > 0 && <p className="field__hint">{t('Remaining arguments', '后续参数')} {jsonText(command.suffix)}</p>}
          <details><summary>{t('View original command', '查看原始命令')} ({command.raw.length} {t('characters', '字符')})</summary>
            <Output text={command.raw} t={t} />
          </details>
        </>}
        <div className="flex flex-wrap gap-3 text-xs">
          <span className={event.exit === 0 ? 'obs-good' : event.exit == null ? 'field__hint' : 'obs-bad'}>exit {display(event.exit) || '—'}</span>
          {event.command_ms != null && <span>{display(event.command_ms)} ms</span>}
        </div>
        <Output text={display(event.output)} chars={event.output_chars} t={t} />
        {event.truncated === true && <p className="field__hint">{t('Output truncated. Original character count', '输出已截断，原文字符数')} {display(event.output_chars) || '—'}</p>}
      </div>;
      break;
    }
    case 'reply': {
      let text = display(event.text);
      try { text = jsonText(JSON.parse(text)); } catch { /* Preserve original reply. */ }
      content = <div className="space-y-2">
        {event.model_ms != null && <p className="field__hint">{display(event.model_ms)} ms</p>}
        <pre className="reply obs-output">{text}</pre>
      </div>;
      break;
    }
    case 'identity':
      content = <pre className="out obs-output">{jsonText(event.config ?? {})}</pre>;
      break;
    case 'env':
      content = <div className="env flex flex-wrap items-baseline gap-x-2" data-solved={event.solved === true}>
        <span>{t('Environment step', '环境步数')} {display(event.env_step) || '—'}</span>
        {event.solved === true && <span className="text-xs font-medium text-ok">{t('Solved', '已完成')}</span>}
      </div>;
      break;
    case 'meta':
      content = <div className="env">{display(event.label)} {display(event.value)}</div>;
      break;
    case 'raw':
    case 'structured':
    default: {
      const raw = event.kind === 'raw';
      const value = Object.hasOwn(event, 'json') ? event.json : Object.hasOwn(event, 'value') ? event.value : event;
      const text = raw ? display(event.text ?? event.raw ?? event.line) : jsonText(value);
      const obj = asObject(value);
      const important = fields.filter(key => ['string', 'number', 'boolean'].includes(typeof obj[key]));
      content = <div className="cmd">
        {important.map(key => <p key={key} className="break-words"><strong>{key}</strong> {display(obj[key])}</p>)}
        <details open={important.length === 0 || undefined}>
          <summary>{raw ? t('View original text', '查看原始文本') : t('View original data', '查看原始数据')}
            {event.line != null && <span className="ms-2 text-xs text-muted">{t('Line', '行')} {display(event.line)}</span>}
          </summary>
          <Output text={text} t={t} />
        </details>
      </div>;
    }
  }
  return <div className="space-y-2 px-3 pb-3" data-event-body="">
    {content}
    {event.kind !== 'command' && (event.truncated === true || event.note != null && event.note !== '') &&
      <p className="field__hint">{event.truncated === true && (t('Content truncated', '内容已截断') + ' ')}{display(event.note)}</p>}
  </div>;
}

function EventCard({ event, index, t }: { event: TraceEvent; index: number; t: Translate }) {
  const [opened, setOpened] = useState(false);
  const label = recordLabels[event.kind || ''] || recordLabels.structured;
  const number = event.step == null ? t('Record', '记录') + ' ' + (index + 1) : t('Step', '步骤') + ' ' + display(event.step);
  const metadata = asObject(event.value);
  let outcome = display(metadata.type || metadata.event || metadata.tool || metadata.role);
  let tone: TimelineTone = 'muted';
  if (event.kind === 'command') {
    outcome = event.exit === 0 ? t('Succeeded', '成功') : event.exit == null
      ? t('Exit status unknown', '退出状态未知') : t('Exit code', '退出码') + ' ' + display(event.exit);
    if (event.exit != null) tone = event.exit === 0 ? 'ok' : 'bad';
  } else if (event.kind === 'env' && event.solved === true) {
    outcome = t('Solved', '已完成');
    tone = 'ok';
  }
  return <TimelineItem tone={tone}>
    <details className="trace-event obs-event" data-event={index} onToggle={e => {
      if (e.currentTarget.open) setOpened(true);
    }}>
      <summary className="trace-event__summary">
        <span className="trace-event__heading">
          <TimelineChip>{number}</TimelineChip>
          <strong>{event.kind === 'meta' && event.label ? display(event.label) : t(...label)}</strong>
          {outcome && <TimelineChip tone={tone}>{outcome}</TimelineChip>}
        </span>
        <svg className="trace-event__chevron" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
          <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </summary>
      {opened && <TraceBody event={event} t={t} />}
    </details>
  </TimelineItem>;
}

export function TraceSummary({ record, t, id }: { record: TraceRecord; t: Translate; id?: string }) {
  return <header id={id} className="space-y-2 break-words">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="tid font-mono">{record.task_id ?? '—'}</strong>
      <span className="chip">trial {record.trial ?? '—'}</span>
      <span className={'chip ' + (record.score === 1 ? 'obs-good' : record.score === 0 ? 'obs-bad' : '')}>
        {t('Score', '得分')} {scoreText(record.score)}</span>
      {record.verdict_kind && <span className="chip">{record.verdict_kind}</span>}
    </div>
    {record.detail && <p className="detail whitespace-pre-wrap">{record.detail}</p>}
  </header>;
}

export const TraceTimeline = memo(function TraceTimeline({ record, t }: { record: TraceRecord; t: Translate }) {
  const events = record.events ?? [];
  return <div className="space-y-2">
    {(record.truncated || record.note) && <p className="field__hint">
      {record.truncated && t('Trace truncated', '轨迹已截断')} {record.note}</p>}
    {events.length > 0
      ? <Timeline className="trace-timeline" aria-label={t('Trace events', '轨迹事件')}>
        {events.map((event, index) => <EventCard key={index} event={event} index={index} t={t} />)}
      </Timeline>
      : <p className="field__hint">{t('No events recorded.', '未记录步骤。')}</p>}
  </div>;
});
