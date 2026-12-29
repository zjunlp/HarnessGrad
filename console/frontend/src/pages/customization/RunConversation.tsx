import { useEffect, useRef, useState } from 'react';
import type { Run } from '../../../../../customization/contract';
import type { ProjectMessage } from '../../../../../customization/src/project-contract';
import { useI18n } from '../../core/preferences';
import { useNavigationGuard } from '../../core/navigation';
import { canMessage, canResume } from './customizationState';
import { problem, runHref, type MessageOptions } from './service';

export type SendMessage = (text: string, signal: AbortSignal, options?: MessageOptions) => Promise<void>;

type Withdraw = (messageId: string) => void;

function Message({ message, current, withdraw }: { message: ProjectMessage; current: string; withdraw?: Withdraw }) {
  const { t, language } = useI18n();
  const { state, text, reply, createdAt, runId, revision, allowOutboundSearch, resolvesClarification, afterClosingCutoff } = message;
  const source = message.originRunId ?? runId;
  const status = {
    received: t('Received', '已收到'), read: t('Delivered to lead agent', '已交给主 Agent'),
    applied: t('Applied to this decision', '已说明处理方式'), answered: t('Answered', '已回复'),
  }[state === 'read' && !message.delivery ? 'received' : state];
  return <article className="grid min-w-0 gap-1 rounded-lg bg-inset p-3" data-message-state={state}>
    <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
      <strong>{t('You', '你')}</strong>
      {message.sequence !== undefined && <span>#{message.sequence}</span>}
      <code>{message.id}</code>
      <time>{new Date(createdAt).toLocaleString(language)}</time>
      {source && source !== current && <a href={runHref(source)}>{t('Sent in run', '发送于运行')} #{source.slice(0, 7)}</a>}
      {message.withdrawnAt === undefined && allowOutboundSearch && <span className="text-accent-ink">{t('Outbound search clue', '可联网研究线索')}</span>}
      {message.withdrawnAt === undefined && message.packageLookup && <span>{message.packageLookup.allowed
        ? t('Package lookup approved for that run', '已同意该次查包')
        : t('Package lookup declined', '未同意查包')}</span>}
      {resolvesClarification === false && <span>{t('Background note', '仅背景说明')}</span>}
      {afterClosingCutoff && <span className="text-warn">{t('Follow-up only, excluded from this version', '仅作后续请求，未计入本版')}</span>}
      <span role="status" className="ms-auto text-accent-ink">
        {message.withdrawnAt !== undefined ? t('Withdrawn', '已撤回') : status}
        {revision != null && ' · ' + t('Requirements v', '需求版本 ') + revision}
      </span>
      {withdraw && message.withdrawnAt === undefined && <button type="button" className="btn btn--sm"
        aria-label={t('Withdraw message', '撤回来信') + ' ' + (message.sequence ?? message.id)}
        onClick={() => withdraw(message.id)}>{t('Withdraw', '撤回')}</button>}
    </div>
    {message.pendingReason && <p className="text-warn">{message.pendingReason}</p>}
    {message.inReplyTo && <p className="whitespace-pre-wrap text-muted">{t('In reply to', '答复问题')} · {message.inReplyTo}</p>}
    <p className="max-h-40 overflow-auto whitespace-pre-wrap">{text}</p>
    {message.influencedDecision && <p className="whitespace-pre-wrap text-muted">
      <strong>{t('Effect on this work', '对工作的影响')}</strong> {message.influencedDecision}
    </p>}
    {message.previousReplies?.map((entry, index) => <p key={index} className="whitespace-pre-wrap text-muted">
      <strong>{t('Earlier reply', '早前回复')}</strong> {entry.reply}
      {entry.influencedDecision && <span className="block">{t('Effect on this work', '对工作的影响')} {entry.influencedDecision}</span>}
    </p>)}
    {reply && <p className="max-h-40 overflow-auto border-t border-line pt-2 whitespace-pre-wrap">
      <strong className="me-2 text-xs text-muted">{t('Customization agent', '定制 Agent')}</strong>{reply}
    </p>}
  </article>;
}

export function RunConversation({ run, sendMessage, withdraw }: { run: Run; sendMessage: SendMessage; withdraw?: Withdraw }) {
  const { t } = useI18n();
  const request = useRef<AbortController | null>(null);
  const [text, setText] = useState('');
  const [allowOutboundSearch, setAllowOutboundSearch] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const busy = sending;
  const { revision, previousRunId, nextRunId, messages = [] } = run.conversation ?? {};
  const waiting = run.stage === 'waiting';
  const canAnswer = waiting && run.replyMode === 'message' && !!run.questionId;
  const pending = messages.filter(m => m.runId === run.id && !m.afterClosingCutoff && m.withdrawnAt === undefined &&
    (m.state === 'received' || m.state === 'read'));
  const researchOff = run.researchScope?.mode === 'off' || run.outboundPolicy?.research === false;
  const locked = run.conversation?.closingCutoffSequence !== undefined;
  const open = canMessage(run);
  const paused = canResume(run) || run.stage === 'pausing';
  const latest = messages.at(-1);
  useNavigationGuard(text || busy ? () => sending
    ? t('Still sending your message. Leave this page?', '消息正在发送，确定离开此页吗？')
    : t('Discard the unsent message?', '要放弃未发送的消息吗？') : null);
  useEffect(() => () => request.current?.abort(), []);
  if (!open && !latest && !previousRunId && !nextRunId && revision == null && !text) return null;

  async function submit(answer = false, allowPackageLookup = false) {
    if (answer && !canAnswer) return;
    const message = answer && run.packageLookup && !text.trim()
      ? allowPackageLookup ? t('Allow this package lookup.', '同意本次查包。') : t('Continue without this lookup.', '请在不联网查这组包的情况下继续。')
      : text;
    if (!open || busy || run.stage === 'pausing' || !message.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setSending(true);
    setError('');
    const timer = window.setTimeout(() => controller.abort(), 30000);
    const options: MessageOptions = {
      ...(!researchOff && allowOutboundSearch && { allowOutboundSearch: true }),
      ...(allowPackageLookup && { allowPackageLookup: true }),
      ...(answer ? { resolvesClarification: true, questionId: run.questionId }
        : waiting && { resolvesClarification: false }),
    };
    try {
      await sendMessage(message, controller.signal, options);
      setText('');
      setAllowOutboundSearch(false);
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
      {locked && <span className="text-xs text-muted">{t('Message cutoff', '本版消息截止序号')} #{run.conversation?.closingCutoffSequence}</span>}
      {!!pending.length && <span className="text-xs text-muted" role="status">
        {t('Awaiting delivery', '待送达')} {pending.filter(m => m.delivery !== 'delivered').length}
        {' · '}{t('Delivered, awaiting handling', '已送达，待处理')} {pending.filter(m => m.delivery === 'delivered').length}
      </span>}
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
        {messages.slice(0, -1).map(item => <Message key={item.id} current={run.id} message={item} withdraw={withdraw} />)}
      </div>
    </details>}
    {latest && <Message key={latest.id} current={run.id} message={latest} withdraw={withdraw} />}
    {(open || !!text) && <form className="grid min-w-0 gap-2" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <textarea id="customization-message" className="textarea min-w-0 flex-[1_1_20rem] bg-inset text-sm" rows={waiting ? 2 : 1}
          aria-label={open ? t('Message to the customization agent', '给定制 Agent 的消息') : t('Unsent text', '未发送的文字')}
          aria-describedby="customization-message-note" placeholder={locked
            ? t('Leave a follow-up for a later version', '为后续版本留言')
            : waiting
            ? t('Add context, ask about progress or reply', '补充背景、询问进展或答复问题')
            : run.commissionProgress?.requirements.length
              ? t('Ask about progress or adjust tests', '询问进展、调整评测范围或数量')
            : t('Ask a question or update your requirements', '询问进展、补充资料或修改需求')}
          value={text} readOnly={busy || !open} onChange={event => { setText(event.currentTarget.value); setAllowOutboundSearch(false); setError(''); }} />
        {open && <>
          <button id="customization-send" type="submit" className="btn btn--sm" disabled={busy || run.stage === 'pausing' || !text.trim()}>
            {sending ? t('Sending…', '发送中…') : waiting ? t('Send note', '发送留言') : t('Send', '发送')}
          </button>
          {canAnswer && !run.packageLookup && <button type="button" className="btn btn--sm btn--primary" onClick={() => void submit(true)}
            disabled={busy || !text.trim()}>{t('Reply and continue', '答复问题并继续')}</button>}
        </>}
      </div>
      {canAnswer && run.packageLookup && <div className="grid gap-2 rounded-lg bg-inset p-3">
        <p className="[overflow-wrap:anywhere]">
          {run.packageLookup.purpose === 'analysis' ? t('Research analysis', '研究分析') : t('Answer plugin', '答题插件')}
          {' · '}<code>{run.packageLookup.packages.join(' · ')}</code>
        </p>
        <p className="text-xs text-muted">
          {t('For this run only, look up and download these packages and their dependencies from ',
            '仅限本次委托，查询并下载这组包及其间接依赖。接收站点 ')}{run.packageLookup.hosts.join(', ')}
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void submit(true, true)}>
            {t('Allow lookup and continue', '允许查包并继续')}
          </button>
          <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void submit(true)}>
            {t('Decline and continue', '拒绝查包并继续')}
          </button>
        </div>
      </div>}
      {open && <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        <label className="inline-flex items-center gap-1.5">
          <input type="checkbox" id="customization-message-outbound" disabled={busy || researchOff}
            checked={!researchOff && allowOutboundSearch}
            onChange={event => setAllowOutboundSearch(event.currentTarget.checked)} />
          {t('Allow using this message as an outbound research clue', '允许将本条消息用作联网研究线索')}
        </label>
        {researchOff ? t('Research is off', '已关闭联网研究') : run.researchScope?.reason}
      </div>}
      <p className="text-xs text-muted" id="customization-message-note">
        {!open ? t('This run is closed. Copy any unsent text before leaving.', '本次运行已结束，可在离开前复制未发送的文字。')
          : <>
            {paused && t('Processed after resume. ', '恢复运行后处理。')}
            {allowOutboundSearch && !researchOff && t('This permission covers this message only. A search query may include your text. ',
              '此项只授权本条来信，检索词可能包含原文。')}
            {locked ? t('This version is fixed. Your message will be recorded for follow-up only. ', '本版已锁定。留言仅作后续请求，不影响本版。') : waiting
              ? canAnswer ? t('A note keeps the pending question open. Reply and continue resumes this run. ', '留言不会解除等待。答复当前问题后才继续。')
                : t('Notes keep this run on hold. Submit the revision in the editor to continue. ', '留言不会启动任务。请在编辑器中确认修订。')
              : t('Messages go to the lead agent in order. ', '主 Agent 将按序收到来信。')}
            {t('Visible to the lead and review agents using ', '主 Agent 和验收 Agent 可见，使用模型 ')}<strong>{run.planner}</strong>
            {t('. Use the material settings for files and restricted sources. Withdrawal stops future use. Sent requests may already have been received.',
              '。文件和受限材料请从材料设置提交。撤回会停止后续使用，已发出的请求可能已送达。')}
          </>}
      </p>
      {error && <p className="error" role="alert">{error}</p>}
    </form>}
  </section>;
}
