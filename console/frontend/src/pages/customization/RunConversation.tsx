import { useEffect, useRef, useState } from 'react';
import type { Run } from '../../../../../customization/contract';
import type { ProjectMessage } from '../../../../../customization/src/project-contract';
import { useI18n } from '../../core/preferences';
import { useNavigationGuard } from '../../core/navigation';
import { readTextFile } from './CustomizationFields';
import { canMessage, canResume } from './customizationState';
import { problem, runHref } from './service';

export type SendMessage = (text: string, signal: AbortSignal) => Promise<void>;

function Message({ message, current }: { message: ProjectMessage; current: string }) {
  const { t, language } = useI18n();
  const { state, text, reply, createdAt, runId, revision } = message;
  const status = {
    received: t('Delivered', '已送达'), read: t('Processing', '处理中'),
    applied: t('Applied', '已生效'), answered: t('Answered', '已回复'),
  }[state];
  return <article className="grid min-w-0 gap-1 rounded-lg bg-inset p-3" data-message-state={state}>
    <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
      <strong>{t('You', '你')}</strong>
      <time>{new Date(createdAt).toLocaleString(language)}</time>
      {runId && runId !== current && <a href={runHref(runId)}>{t('Sent in run', '发送于运行')} #{runId.slice(0, 7)}</a>}
      <span role="status" className="ms-auto text-accent-ink">
        {status}{revision != null && ' · ' + t('Requirements v', '需求版本 ') + revision}
      </span>
    </div>
    <p className="max-h-40 overflow-auto whitespace-pre-wrap">{text}</p>
    {reply && <p className="max-h-40 overflow-auto border-t border-line pt-2 whitespace-pre-wrap">
      <strong className="me-2 text-xs text-muted">{t('Customization agent', '定制 Agent')}</strong>{reply}
    </p>}
  </article>;
}

export function RunConversation({ run, sendMessage }: { run: Run; sendMessage: SendMessage }) {
  const { t } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState(false);
  const busy = reading || sending;
  const { revision, previousRunId, nextRunId, messages = [] } = run.conversation ?? {};
  const waiting = run.stage === 'waiting';
  const open = canMessage(run);
  const paused = canResume(run) || run.stage === 'pausing';
  const latest = messages.at(-1);
  useNavigationGuard(text || busy ? () => sending
    ? t('Still sending your message. Leave this page?', '消息正在发送，确定离开此页吗？')
    : t('Discard the unsent message?', '要放弃未发送的消息吗？') : null);
  useEffect(() => () => request.current?.abort(), []);
  if (!open && !latest && !previousRunId && !nextRunId && revision == null && !text) return null;

  async function append(file: File) {
    setReading(true);
    const result = await readTextFile(file, t);
    setError(result.error ?? '');
    if (result.text) setText(value => (value ? value + '\n\n' : '') + result.text);
    setReading(false);
  }

  async function submit() {
    if (!open || busy || run.stage === 'pausing' || !text.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setSending(true);
    setError('');
    const timer = window.setTimeout(() => controller.abort(), 30000);
    try {
      await sendMessage(text, controller.signal);
      setText('');
    } catch (reason) {
      setError(problem(reason, t('Could not confirm delivery. Check the history before retrying.',
        '未能确认消息送达，请查看记录后重试。')));
    } finally {
      window.clearTimeout(timer);
      request.current = null;
      setSending(false);
    }
  }

  return <section id="customization-conversation" className="grid min-w-0 gap-2 border-t border-line pt-3 text-sm"
    aria-label={t('Conversation and requirements', '对话与需求版本')}>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {revision != null && <strong>{t('Requirements v', '需求版本 ')}{revision}</strong>}
      {previousRunId && <a href={runHref(previousRunId)} className="text-xs">
        {t('Previous requirements', '上一版需求')} #{previousRunId.slice(0, 7)}
      </a>}
      {nextRunId && <a id="customization-next-run" href={runHref(nextRunId)} className="btn btn--primary btn--sm ms-auto">
        {t('Continue in new run', '前往新版本继续')} #{nextRunId.slice(0, 7)} →
      </a>}
    </div>
    {messages.length > 1 && <details className="customization-goal-details">
      <summary className="text-xs text-muted">{t('Earlier messages', '更早的对话')} {messages.length - 1}</summary>
      <div className="mt-2 grid max-h-80 gap-2 overflow-auto">
        {messages.slice(0, -1).map(item => <Message key={item.id} current={run.id} message={item} />)}
      </div>
    </details>}
    {latest && <Message key={latest.id} current={run.id} message={latest} />}
    {(open || !!text) && <form className="grid min-w-0 gap-2" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <textarea id="customization-message" className="textarea min-w-0 flex-[1_1_20rem] bg-inset text-sm" rows={waiting ? 2 : 1}
          aria-label={open ? t('Message to the customization agent', '给定制 Agent 的消息') : t('Unsent text', '未发送的文字')}
          aria-describedby="customization-message-note" placeholder={waiting ? t('Answer the question above', '回复上面的问题')
            : run.trialPlan || run.acceptance?.casePlan
              ? t('Ask about progress or adjust tests', '询问进展、调整评测范围或数量')
            : t('Ask a question or update your requirements', '询问进展、补充资料或修改需求')}
          value={text} readOnly={busy || !open} onChange={event => { setText(event.currentTarget.value); setError(''); }} />
        {open && <>
          <input hidden type="file" ref={picker} accept=".txt,.md,.markdown,.csv" disabled={busy}
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void append(file);
            }} />
          <button type="button" className="btn btn--sm" disabled={busy} onClick={() => picker.current?.click()}>
            {reading ? t('Reading…', '读取中…') : t('Append text file', '追加文本文件')}
          </button>
          <button id="customization-send" type="submit" className="btn btn--sm btn--primary" disabled={busy || run.stage === 'pausing' || !text.trim()}>
            {sending ? t('Sending…', '发送中…') : waiting ? t('Reply and continue', '回复并继续') : t('Send', '发送')}
          </button>
        </>}
      </div>
      <p className="text-xs text-muted" id="customization-message-note">
        {!open ? t('This run is closed. Copy any unsent text before leaving.', '本次运行已结束，可在离开前复制未发送的文字。')
          : <>
            {paused && t('Processed after resume. ', '恢复运行后处理。')}
            {waiting ? t('Replying starts a new run in this project. ', '回复后会在本项目中继续新一轮运行。')
              : t('A requirements change creates a new version. ', '修改需求会生成新版本。')}
            {t('The agent can read this message. Keep validation answers out.', '定制 Agent 可读，请勿填写验收答案。')}
          </>}
      </p>
      {error && <p className="error" role="alert">{error}</p>}
    </form>}
  </section>;
}
