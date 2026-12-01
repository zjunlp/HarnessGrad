(function(root) {
  'use strict';
  const review = typeof module !== 'undefined' && module.exports ? require('./personal-review') : root.HGPersonalReview;
  const active = new Set(['collecting', 'planning', 'proposing', 'checking']);
  const messages = {
    collecting: '正在读取项目指令', planning: '正在根据反馈制定计划',
    proposing: '正在生成候选', checking: '正在复核原文件并生成 Diff',
    ready: '提案已生成 · 未应用、未复测', needs_input: '需要补充信息',
    no_change: '目前无需修改', failed: '未生成提案', interrupted: '任务已中断，尚未生成提案',
    cancelled: '任务已取消 · 未修改项目'
  };
  const errors = {
    unavailable: '当前平台无法安全读取项目指令。',
    invalid_path: '请确认项目根目录有普通的 AGENTS.md 文件。',
    refused: '项目指令读取被拒绝。请确认文件路径、权限以及是否存在链接。',
    stale_snapshot: '生成期间原文件发生变化，请核对文件后提交新反馈。',
    unsupported_surface: '选定的项目文件不在当前支持范围内。',
    proposal_failed: '请检查项目文件和模型配置，再提交新的反馈。',
    proposal_busy: '小绿正在处理另一条反馈，稍后可从这条记录开始生成。',
    proposal_unconfigured: '本地服务未配置提案生成。',
    proposal_unavailable: '当前平台不支持安全读取项目指令。',
    proposal_inactive: '本地服务正在停止。',
    clarification_exhausted: '本次补充机会已用完。可以补齐信息后提交新反馈。',
    proposal_reply_unavailable: '这条问题暂不可回复。',
    proposal_reply_conflict: '这条问题已有不同的回复，原回复已保留。',
    proposal_cancel_unavailable: '未找到可取消的任务。'
  };

  function lastEventId(frames, prior) {
    let current = prior;
    for (const match of frames.matchAll(/^id: (\d+)\r?$/gm)) {
      const next = Number(match[1]);
      if (Number.isSafeInteger(next) && next > current) current = next;
    }
    return current;
  }

  function create({read, start, reply, cancel, updates, render, reviewApi,
    reviewWait = () => new Promise(resolve => setTimeout(resolve, 1500)),
    wait = () => new Promise(resolve => setTimeout(resolve, 350))}) {
    let version = 0, controller;
    let pendingReply;
    function stop() { version++; controller?.abort(); }
    function reset() { stop(); pendingReply = undefined; render(null); }
    async function open(project, feedback, action, initial = null, initialReview = null) {
      const current = ++version;
      controller?.abort();
      const abort = controller = new AbortController();
      let proposal = initial, after = 0, readFailures = 0;
      const display = (extra = {}) => render({project, feedback, proposal, ...extra});
      display({loading: true, review: initialReview});
      try {
        ({proposal} = await action(project, feedback, abort.signal));
        while (current === version) {
          if (proposal?.feedback_id && proposal.feedback_id !== feedback) {
            proposal = null;
            throw Error('提案回执与当前反馈不匹配。');
          }
          display();
          if (!active.has(proposal?.status)) break;
          if (updates) {
            try {
              after = lastEventId(await updates(project, feedback, after, abort.signal), after);
            } catch (_) { await wait(); }
          } else await wait();
          if (current !== version) break;
          try {
            ({proposal} = await read(project, feedback, abort.signal));
            readFailures = 0;
          } catch (error) {
            if (++readFailures >= 3) throw error;
            await wait();
          }
        }
        if (current === version && review.linkedJob(proposal?.result) && reviewApi) {
          await review.watch({api: reviewApi, project, result: proposal.result, signal: abort.signal,
            wait: reviewWait, display: value => { if (current === version) display({review: value}); }});
        }
      } catch (error) {
        if (current === version) display({error: errors[error.code] || error.message, review: initialReview});
      }
    }
    async function answerReview(project, feedback, proposal, question, answer, currentReview) {
      const job = review.linkedJob(proposal.result);
      const local = Boolean(proposal.result.evolution_job);
      const key = JSON.stringify([job, question, answer]);
      if (!pendingReply || pendingReply.key !== key) pendingReply = {key, id: 'reply_' + root.crypto.randomUUID()};
      await open(project, feedback, async (_id, _feedback, signal) => {
        if (job.project_id !== project || job.profile_id !== 'default') throw Error('任务归属不匹配。');
        const payload = {question_id: question, answer};
        if (!local) payload.idempotency_key = pendingReply.id;
        const view = await reviewApi(review.paths(job, local).task + '/reply', payload, {signal});
        if (!review.sameJob(view?.job, job)) throw Error('回复回执的任务归属不匹配。');
        if (!signal.aborted) pendingReply = undefined;
        return {proposal};
      }, proposal, currentReview);
    }
    return {reset, stop, answerReview, show: (project, feedback, generate = false) => open(project, feedback, generate ? start : read),
      reply: (project, feedback, question, answer, current) => open(project, feedback,
        (id, receipt, signal) => reply(id, receipt, question, answer, signal), current),
      cancel: (project, feedback, current) => open(project, feedback, cancel, current)};
  }

  function describe(proposal) {
    if (!proposal) return {message: '反馈已保存，尚未开始生成提案。'};
    const {status, result} = proposal;
    const question = status === 'needs_input' ? result?.question_id || '' : '';
    const waiting = Boolean(question);
    const legacy = status === 'needs_input' && !waiting;
    return {message: legacy ? '这条提案已结束，无法继续回复' : (messages[status] || '提案状态暂不可用'),
      detail: status === 'cancelled' ? '这条反馈已保留，未生成 Diff。'
        : [errors[result?.code], result?.question].filter(Boolean).join(' '),
      path: result?.paths?.join('、') || '', diff: result?.diff || '', fixture: result?.fixture === true,
      question, cancellable: active.has(status) || waiting};
  }

  function summarizeDiff(diff) {
    const summary = [];
    let remaining = 0;
    for (const line of diff.split(/\r?\n/)) {
      const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        remaining = Number(hunk[1] ?? 1);
      } else if (remaining && (line[0] === ' ' || line[0] === '+')) {
        remaining--;
        const text = line.slice(1).trim();
        if (line[0] === '+' && text) {
          summary.push(text.replace(/^[-*+]\s+/, ''));
          if (summary.length === 3) break;
        }
      }
    }
    return summary;
  }

  const exported = {create, describe, lastEventId, summarizeDiff, renderReview: review.render,
    linkedJob: review.linkedJob, initialReview: review.initialReview};
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.HGPersonalProposal = exported;
})(typeof window === 'undefined' ? globalThis : window);
