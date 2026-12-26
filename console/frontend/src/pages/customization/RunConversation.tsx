import { useEffect, useRef, useState } from 'react';
import type { Run } from '../../../../../customization/contract';
import type { ProjectMessage } from '../../../../../customization/src/project-contract';
import { useI18n } from '../../core/preferences';
import { useNavigationGuard } from '../../core/navigation';
import { readTextFile } from './CustomizationFields';
import { canMessage, canResume } from './customizationState';
import { problem, runHref, type MessageOptions } from './service';

export type SendMessage = (text: string, signal: AbortSignal, options?: MessageOptions) => Promise<void>;

function Message({ message, current }: { message: ProjectMessage; current: string }) {
  const { t, language } = useI18n();
  const { state, text, reply, createdAt, runId, revision, allowOutboundSearch, resolvesClarification, afterClosingCutoff } = message;
  const status = {
    received: t('Received', '已收到'), read: t('Delivered to lead agent', '已交给主 Agent'),
    applied: t('Applied', '已生效'), answered: t('Answered', '已回复'),
  }[state];
  return <article className="grid min-w-0 gap-1 rounded-lg bg-inset p-3" data-message-state={state}>
    <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
      <strong>{t('You', '你')}</strong>
      <time>{new Date(createdAt).toLocaleString(language)}</time>
      {runId && runId !== current && <a href={runHref(runId)}>{t('Sent in run', '发送于运行')} #{runId.slice(0, 7)}</a>}
      {allowOutboundSearch && <span className="text-accent-ink">{t('Outbound search clue', '可联网研究线索')}</span>}
      {resolvesClarification === false && <span>{t('Background note', '仅背景说明')}</span>}
      {afterClosingCutoff && <span className="text-warn">{t('Follow-up only, excluded from this version', '仅作后续请求，未计入本版')}</span>}
      <span role="status" className="ms-auto text-accent-ink">
        {status}{revision != null && ' · ' + t('Requirements v', '需求版本 ') + revision}
      </span>
    </div>
    {message.inReplyTo && <p className="whitespace-pre-wrap text-muted">{t('In reply to', '答复问题')} · {message.inReplyTo}</p>}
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
  const [allowOutboundSearch, setAllowOutboundSearch] = useState(false);
  const [backgroundOnly, setBackgroundOnly] = useState(false);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState(false);
  const busy = reading || sending;
  const { revision, previousRunId, nextRunId, messages = [] } = run.conversation ?? {};
  const waiting = run.stage === 'waiting';
  const locked = run.conversation?.closingCutoffSequence !== undefined;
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
    if (result.text) {
      setAllowOutboundSearch(false);
      setText(value => (value ? value + '\n\n' : '') + result.text);
    }
    setReading(false);
  }

  async function submit() {
    if (!open || busy || run.stage === 'pausing' || !text.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setSending(true);
    setError('');
    const timer = window.setTimeout(() => controller.abort(), 30000);
    const options: MessageOptions = {
      ...(allowOutboundSearch && { allowOutboundSearch: true }),
      ...(waiting && backgroundOnly && { resolvesClarification: false }),
    };
    try {
      await sendMessage(text, controller.signal, options);
      setText('');
      setAllowOutboundSearch(false);
      setBackgroundOnly(false);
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
          aria-describedby="customization-message-note" placeholder={locked
            ? t('Leave a follow-up for a later version', '为后续版本留言')
            : waiting
            ? backgroundOnly ? t('Add background context or ask about progress', '补充背景说明或询问当前进度')
              : t('Answer the question above', '回复上面的问题')
            : run.trialPlan || run.acceptance?.casePlan
              ? t('Ask about progress or adjust tests', '询问进展、调整评测范围或数量')
            : t('Ask a question or update your requirements', '询问进展、补充资料或修改需求')}
          value={text} readOnly={busy || !open} onChange={event => { setText(event.currentTarget.value); setAllowOutboundSearch(false); setError(''); }} />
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
            {sending ? t('Sending…', '发送中…') : waiting
              ? backgroundOnly ? t('Send note', '发送说明') : t('Reply and continue', '回复并继续')
              : t('Send', '发送')}
          </button>
        </>}
      </div>
      {open && <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        <label className="inline-flex items-center gap-1.5">
          <input type="checkbox" id="customization-message-outbound" disabled={busy}
            checked={allowOutboundSearch}
            onChange={event => setAllowOutboundSearch(event.currentTarget.checked)} />
          {t('Allow using this message as an outbound research clue', '允许将本条消息用作联网研究线索')}
        </label>
        {waiting && <label className="inline-flex items-center gap-1.5">
          <input type="checkbox" id="customization-message-background" disabled={busy}
            checked={backgroundOnly}
            onChange={event => setBackgroundOnly(event.currentTarget.checked)} />
          {t('Background note only (keep waiting for clarification)', '仅补充背景或询问进度（保持等待澄清）')}
        </label>}
      </div>}
      <p className="text-xs text-muted" id="customization-message-note">
        {!open ? t('This run is closed. Copy any unsent text before leaving.', '本次运行已结束，可在离开前复制未发送的文字。')
          : <>
            {paused && t('Processed after resume. ', '恢复运行后处理。')}
            {allowOutboundSearch && t('Only this message may be sent to clean outbound search (other messages and attachments stay internal). ',
              '仅本条消息可供独立联网检索会话用于查资料与找插件，其他消息与附件保持内部隔离。')}
            {locked ? t('This version is fixed. Your message will be recorded for follow-up only. ', '本版已锁定。来信仅作后续请求，不影响本版。') : waiting
              ? backgroundOnly
                ? t('Recorded without resuming until you answer the clarification question. ', '仅记录说明，不解除当前待澄清问题。')
                : t('Replying addresses the pending clarification and resumes progress. ', '回复后将解除当前待澄清状态并继续推进。')
              : t('Ordinary notes go directly to the lead agent; formal baseline/harness/criteria changes open a new version. ',
                '普通补充直接交给主 Agent；变更受测底座、基线或正式判据时另开新版本。')}
            {t('The agent can read this message. Keep user-only verification inputs out.', '定制 Agent 可读，请勿在此填写仅供用户核验的材料。')}
          </>}
      </p>
      {error && <p className="error" role="alert">{error}</p>}
    </form>}
  </section>;
}
