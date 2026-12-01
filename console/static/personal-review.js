(function(root) {
  'use strict';
  const pending = new Set(['created', 'collecting', 'reproducing', 'baseline_ready', 'proposing', 'validating', 'retesting']);
  const labels = {
    needs_input: '等待补充信息', not_reproduced: '原版本未复现问题', not_comparable: '两次运行不可比',
    retest_passed: '复测通过', retest_failed: '候选复测失败', no_change: '无需修改',
    failed: '审核失败', interrupted: '审核已中断', cancelled: '审核已取消'
  };
  const reasons = {
    missing_evidence: '缺少判定所需的证据', execution_timeout: '运行超时', scenario_mismatch: '两次运行的场景或输入不一致',
    stale_snapshot: '文件快照已变化', unstable_result: '多次尝试的结果不一致', budget_exhausted: '任务预算已用完',
    runner_unavailable: '运行器不可用', scenario_unavailable: '场景不可用', candidate_failed: '候选未达到场景要求',
    baseline_passed: '原版本已满足要求', invalid_conditions: '验收条件超出复测支持的范围'
  };
  class ReviewMismatch extends Error {}
  function check(valid) {
    if (!valid) throw new ReviewMismatch('回执与当前任务或冻结版本不匹配，请重新查看。');
  }
  function id(value) {
    check(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value));
    return encodeURIComponent(value);
  }
  function sameJob(actual, expected) {
    return actual?.job_id === expected.job_id && actual?.project_id === expected.project_id &&
      actual?.profile_id === expected.profile_id;
  }
  function paths(job, local = false) {
    if (local) return {task: 'projects/' + id(job.project_id) + '/evolution/' + id(job.job_id)};
    const scope = 'evolution/v1/profiles/' + id(job.profile_id) + '/projects/' + id(job.project_id);
    return {scope, task: scope + '/jobs/' + id(job.job_id)};
  }
  function linkedJob(result) { return result?.evolution_job ?? result?.job_ref; }
  function reason(code) { return reasons[code] || (typeof code === 'string' ? code : ''); }
  function initialReview(proposal) {
    if (linkedJob(proposal?.result)) return {title: '正在读取审核任务…'};
    if (proposal?.status !== 'ready') return null;
    const saved = proposal.result?.evolution_review;
    if (saved?.status === 'unmeasured') return {title: '本次提案未复测', reason: reason(saved.reason_code)};
    return {title: '这份历史提案尚无关联审核任务'};
  }
  function supportsRetestPass(run) {
    const candidate = run.phase === 'candidate';
    if (run.judge_result !== (candidate ? 'met' : 'not_met')) return false;
    if (run.scenario_id !== 'python-related-tests') return true;
    return Number.isInteger(run.exit_code) && ((run.exit_code === 0) === candidate);
  }
  function verdict(view, report, runs) {
    if ([view.reason_code, report?.reason_code].includes('execution_timeout') ||
        runs.some(row => row.status === 'timeout' || row.reason_code === 'execution_timeout')) return '运行超时';
    if (report?.verdict === 'retest_passed' && runs.every(row => row.scenario_id === 'python-related-tests'))
      return '复测通过 · 已验证指令文本';
    if (report) return labels[report.verdict] || '报告结论待确认';
    if (pending.has(view.status) || view.status === 'retest_passed') return '等待复测报告';
    return labels[view.status] || '审核状态待确认';
  }

  async function localDetails(api, job, view, result, signal) {
    const {task} = paths(job, true);
    const review = {job, canResume: pending.has(view.status), title: verdict(view, null, []), reason: reason(view.reason_code),
      original: result.original_text, adoption: '尚无采用回执'};
    if (view.status === 'needs_input' && view.question_id) {
      const question = await api(task + '/questions/' + id(view.question_id), undefined, {signal});
      check(sameJob(question?.job, job) && question.question_id === view.question_id);
      review.question = question;
    }
    if (!view.comparison_ref) return review;
    const report = await api(task + '/comparisons/' + id(view.comparison_ref), undefined, {signal});
    check(sameJob(report?.job, job) && report.comparison_ref === view.comparison_ref &&
      report.status === view.status && view.candidate_id && report.candidate_id === view.candidate_id &&
      result.snapshot_sha256 && report.snapshot_sha256 === result.snapshot_sha256 &&
      result.candidate_sha256 && report.candidate_sha256 === result.candidate_sha256);
    const runs = ['baseline', 'candidate'].map(phase => {
      const run = report[phase];
      check(run?.phase === phase && run.run_ref && report.scenario_id && run.scenario_id === report.scenario_id);
      const executed = Number.isInteger(run.exit_code) && run.timed_out === false && !run.reason_code;
      return {...run, status: run.timed_out ? 'timeout' : (executed ? 'executed' : 'failed'),
        judge_result: executed ? (run.exit_code === 0 ? 'met' : 'not_met') : 'unknown',
        log: {text: [run.stdout, run.stderr].filter(Boolean).join('\n'), truncated: run.output_truncated}};
    });
    const [before, after] = runs;
    check(before.run_ref !== after.run_ref);
    if (report.status === 'retest_passed') {
      check(report.comparable === true && before.judge_result === 'not_met' && after.judge_result === 'met' &&
        before.source_unchanged === true && after.source_unchanged === true && Array.isArray(before.command) &&
        before.command.length && JSON.stringify(before.command) === JSON.stringify(after.command));
    }
    const summary = {...report, report_ref: report.comparison_ref, verdict: report.status, fixture: result.fixture};
    return {...review, title: verdict(view, summary, runs), reason: reason(report.reason_code || view.reason_code),
      runs, report: summary};
  }

  async function details(api, job, view, result, signal) {
    const {scope, task} = paths(job);
    const get = path => {
      signal.throwIfAborted();
      return api(path, undefined, {signal});
    };
    async function artifact(ref, kind) {
      const item = await get(scope + '/artifacts/' + id(ref) + '?kind=' + kind);
      check(item?.ref === ref && item.kind === kind);
      return item;
    }
    let original, candidate, report, question, adoption = '尚无采用回执';
    const runs = [];
    if (view.candidate_id) {
      candidate = await get(task + '/candidates/' + id(view.candidate_id));
      check(sameJob(candidate?.job, job) && candidate.candidate_id === view.candidate_id &&
        typeof result.snapshot_sha256 === 'string' && candidate.snapshot_sha256 === result.snapshot_sha256);
      if (result.candidate_sha256) check(result.candidate_sha256 === candidate.candidate_sha256);
      else check(candidate.diff_ref);
      const snapshot = await artifact(candidate.snapshot_ref, 'virtual_snapshot');
      check(snapshot.sha256 === candidate.snapshot_sha256 && !snapshot.truncated);
      original = snapshot.payload?.files?.['instruction.md'];
      check(typeof original === 'string');
      if (typeof result.original_text === 'string') check(original === result.original_text);
      if (!result.candidate_sha256) {
        const diff = await artifact(candidate.diff_ref, 'diff');
        check(!diff.truncated && diff.payload?.text === result.diff);
      }
    }
    if (view.question_id && view.status === 'needs_input') {
      question = await get(task + '/questions/' + id(view.question_id));
      check(question?.question_id === view.question_id && (!question.job || sameJob(question.job, job)));
    }
    if (view.comparison_ref) {
      report = await get(task + '/reports/' + id(view.comparison_ref));
      check(sameJob(report?.job, job) && report.report_ref === view.comparison_ref &&
        (!report.candidate_id || report.candidate_id === view.candidate_id) &&
        (!report.candidate_sha256 || report.candidate_sha256 === candidate?.candidate_sha256) &&
        view.status === report.verdict);
      const seen = new Set();
      for (const phase of ['baseline', 'candidate']) {
        const refs = report[phase + '_run_refs'];
        check(Array.isArray(refs) && refs.length <= 3);
        for (const ref of refs) {
          check(!seen.has(ref)); seen.add(ref);
          const run = await get(task + '/runs/' + id(ref));
          check(sameJob(run?.job, job) && run.run_ref === ref && run.phase === phase &&
            run.snapshot_sha256 === result.snapshot_sha256 && run.fixture === report.fixture);
          let log;
          if (run.log_ref) {
            const item = await artifact(run.log_ref, 'run_log');
            check(typeof item.payload?.text === 'string');
            log = {text: item.payload.text, truncated: item.truncated || run.log_truncated};
          }
          runs.push({...run, log});
        }
      }
      if (report.verdict === 'retest_passed') {
        const first = runs[0];
        check(candidate && report.candidate_id === candidate.candidate_id && report.comparable === true &&
          ![view.reason_code, report.reason_code].includes('execution_timeout') &&
          report.baseline_run_refs.length && report.candidate_run_refs.length &&
          runs.every(row => row.status === 'executed' && row.reason_code !== 'execution_timeout' && supportsRetestPass(row) &&
            row.scenario_id && row.scenario_sha256 &&
            row.scenario_id === first.scenario_id && row.scenario_sha256 === first.scenario_sha256 &&
            Array.isArray(row.command) && row.command.length &&
            JSON.stringify(row.command) === JSON.stringify(first.command) &&
            (row.phase !== 'candidate' || row.prepared_sha256 &&
              [candidate.candidate_sha256, result.prepared_sha256].includes(row.prepared_sha256))));
      }
    }
    const versionRef = result.version_receipt_ref || view.version_receipt_ref;
    if (versionRef) {
      const receipt = await get(task + '/receipts/' + id(versionRef));
      check(sameJob(receipt?.operation?.job, job) && receipt.receipt_ref === versionRef &&
        candidate && receipt.candidate_id === candidate.candidate_id && receipt.candidate_sha256 === candidate.candidate_sha256);
      const entry = receipt.entries?.length === 1 && receipt.entries[0];
      const states = {applied: '已采用', rolled_back: '已回退', unchanged: '未改动', conflict: '采用时发生冲突', failed: '采用失败'};
      adoption = candidate.target_ids?.includes(entry?.target_id) && states[entry.status] || '采用回执待核对';
    }
    return {job, title: verdict(view, report, runs), reason: reason(report?.reason_code || view.reason_code),
      original: original ?? result.original_text, report, runs, question, adoption};
  }

  async function watch({api, project, result, signal, display, wait}) {
    const job = linkedJob(result);
    let after = 0, previous = '', pageFailures = 0, readFailures = 0;
    try {
      check(job.project_id === project && job.profile_id === 'default');
      const local = Boolean(result.evolution_job);
      const {task} = paths(job, local);
      while (!signal.aborted) {
        let view;
        try {
          view = await api(task, undefined, {signal});
          readFailures = 0;
        } catch (error) {
          if (signal.aborted || ++readFailures >= 3) throw error;
          await wait();
          continue;
        }
        check(sameJob(view?.job, job));
        const signature = JSON.stringify(view);
        if (signature !== previous) {
          const current = await (local ? localDetails : details)(api, job, view, result, signal);
          if (signal.aborted) return;
          display(current); previous = signature;
        }
        if (!pending.has(view.status) && !(view.status === 'retest_passed' && !view.comparison_ref)) return;
        await wait();
        if (signal.aborted) return;
        try {
          const page = await api(task + '/events?after=' + after, undefined, {signal});
          let cursor = after;
          check(Array.isArray(page.events));
          for (const event of page.events) {
            check(sameJob(event?.job, job) && Number.isSafeInteger(event.seq) && event.seq > cursor);
            cursor = event.seq;
          }
          check(page.next_after === cursor);
          after = cursor; pageFailures = 0;
        } catch (error) {
          // A dropped event page leaves its cursor intact. Read the job again on reconnect.
          if (error instanceof ReviewMismatch || ++pageFailures >= 3) throw error;
        }
      }
    } catch (error) {
      if (!signal.aborted) display({job: job.project_id === project && job.profile_id === 'default' ? job : null,
        title: '复测报告暂不可用', error: error.message || '暂时无法读取复测报告。'});
    }
  }

  function render(doc, review) {
    const el = name => doc.getElementById('review-' + name);
    el('section').hidden = !review;
    if (!review) return;
    el('title').textContent = review.title;
    el('detail').textContent = [review.reason, review.error].filter(Boolean).join(' · ');
    el('detail').hidden = !el('detail').textContent;
    el('refs').hidden = !review.job;
    el('refs').textContent = review.job ? [review.job.project_id, review.job.job_id, review.report?.report_ref].filter(Boolean).join(' / ') : '';
    el('adoption').textContent = review.adoption || '';
    el('fixture').hidden = review.report?.fixture !== true;
    el('original').hidden = typeof review.original !== 'string';
    el('source').textContent = review.original ?? '';
    const question = review.question;
    el('prompt').textContent = question?.prompt || '';
    el('prompt').hidden = !question?.prompt;
    const block = (tag, text) => {
      const element = doc.createElement(tag);
      element.textContent = text;
      return element;
    };
    el('runs').replaceChildren();
    if (!review.report) return;
    const judges = {met: '满足要求', not_met: '未满足要求', unknown: '未判定'};
    for (const phase of ['baseline', 'candidate']) {
      const section = doc.createElement('section');
      section.append(block('h4', phase === 'baseline' ? '原版本运行' : '候选运行'));
      const rows = review.runs.filter(row => row.phase === phase);
      if (!rows.length) section.append(block('p', '没有运行记录'));
      for (const row of rows) {
        if (rows.length > 1) section.append(block('strong', '第 ' + row.attempt + ' 次尝试'));
        section.append(block('p', [row.scenario_id || '场景未记录',
          Number.isInteger(row.exit_code) ? '退出码 ' + row.exit_code : '无退出码',
          judges[row.judge_result] || '判定未知'].join(' · ')));
        const command = Array.isArray(row.command) && row.command.map(arg =>
          /[\s"']/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
        section.append(block('small', '执行命令'), block('pre', command || '无命令记录'));
        if (row.reason_code) section.append(block('p', reason(row.reason_code)));
        section.append(block('small', '运行证据'), block('pre', row.log?.text || (row.log ? '日志为空' : '无日志记录')));
        if (row.log?.truncated) section.append(block('small', '日志已截断'));
      }
      el('runs').append(section);
    }
  }
  const exported = {watch, render, paths, sameJob, linkedJob, initialReview};
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.HGPersonalReview = exported;
})(typeof window === 'undefined' ? globalThis : window);
