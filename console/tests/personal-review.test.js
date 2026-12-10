'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {create} = require('../static/personal/personal-proposal.js');
const {watch, paths} = require('../static/personal/personal-review.js');

const job = {profile_id: 'default', project_id: 'project-a', job_id: 'evo-one'};
const {scope, task} = paths(job);
const result = {job_ref: job, snapshot_sha256: 'a'.repeat(64), candidate_sha256: 'b'.repeat(64), diff: '+new'};
function fixture() {
  const view = {job, status: 'retest_passed', candidate_id: 'cand', comparison_ref: 'report'};
  const report = {report_ref: 'report', job, candidate_id: 'cand', comparable: true, verdict: view.status,
    baseline_run_refs: ['r1'], candidate_run_refs: ['r2'], fixture: true};
  const data = new Map([[task, view], [task + '/reports/report', report],
    [task + '/candidates/cand', {job, candidate_id: 'cand', snapshot_ref: 'snap', target_ids: ['project-instructions'],
      snapshot_sha256: result.snapshot_sha256, candidate_sha256: result.candidate_sha256}],
    [scope + '/artifacts/snap?kind=virtual_snapshot', {kind: 'virtual_snapshot', ref: 'snap',
      sha256: result.snapshot_sha256, payload: {files: {'instruction.md': 'before'}}}]]);
  for (const [index, phase] of ['baseline', 'candidate'].entries()) {
    const ref = 'r' + (index + 1), log = 'log' + index;
    data.set(task + '/runs/' + ref, {job, run_ref: ref, phase, scenario_id: 'python-related-tests',
      scenario_sha256: 'c'.repeat(64), snapshot_sha256: result.snapshot_sha256, fixture: true,
      command: ['python', 'check.py'], log_ref: log, prepared_sha256: index ? result.candidate_sha256 : null,
      exit_code: index ? 0 : 1, judge_result: index ? 'met' : 'not_met', status: 'executed'});
    data.set(scope + '/artifacts/' + log + '?kind=run_log', {ref: log, kind: 'run_log', payload: {text: phase}});
  }
  return {view, report, data, api: async (path, value) => {
    assert.equal(value, undefined); assert.ok(data.has(path), path); return data.get(path);
  }};
}
async function read(f, options = {}) {
  const output = [];
  await watch({project: job.project_id, result, api: f.api, signal: new AbortController().signal,
    display: value => output.push(value), wait: async () => {}, ...options});
  return output.at(-1);
}

test('reads the frozen original, both scoped runs and logs before reporting a text-only pass', async () => {
  const value = await read(fixture());
  assert.equal(value.title, '复测通过 · 已验证指令文本');
  assert.equal(value.original, 'before');
  assert.deepEqual(value.runs.map(r => [r.exit_code, r.log.text]), [[1, 'baseline'], [0, 'candidate']]);
  assert.equal(value.adoption, '尚无采用回执');
});

test('a v1 text pass requires every baseline to fail and every candidate to pass', async () => {
  for (const [ref, exit_code, judge_result] of [
    ['r1', 0, 'met'], ['r1', 0, 'not_met'], ['r1', 1, 'unknown'],
    ['r1', null, 'not_met'], ['r2', 1, 'met'], ['r2', null, 'met'],
  ]) {
    const f = fixture();
    const run = f.data.get(task + '/runs/' + ref);
    f.report[run.phase + '_run_refs'].push('retry');
    f.data.set(task + '/runs/retry', {...run, run_ref: 'retry', exit_code, judge_result});
    const value = await read(f);
    assert.equal(value.title, '复测报告暂不可用');
    assert.ok(value.error);
    assert.equal(value.report, undefined);
  }
});

test('two successful v1 runs support not_reproduced but cannot support retest_passed', async () => {
  const f = fixture();
  Object.assign(f.data.get(task + '/runs/r1'), {exit_code: 0, judge_result: 'met'});
  assert.ok((await read(f)).error);
  f.view.status = f.report.verdict = 'not_reproduced';
  f.report.reason_code = 'baseline_passed';
  const value = await read(f);
  assert.equal(value.title, '原版本未复现问题');
  assert.equal(value.reason, '原版本已满足要求');
});

test('the local worker report is tied to the B snapshot and reads both embedded runs', async () => {
  const ref = 'comparison-one', path = 'projects/project-a/evolution/evo-one';
  const local = {evolution_job: job, snapshot_sha256: result.snapshot_sha256, candidate_sha256: result.candidate_sha256};
  const run = {scenario_id: 'python-related-tests', source_unchanged: true, timed_out: false, command: ['python', 'check.py']};
  const report = {comparison_ref: ref, scenario_id: run.scenario_id, candidate_id: 'c', job,
    snapshot_sha256: local.snapshot_sha256, candidate_sha256: local.candidate_sha256, status: 'retest_passed',
    comparable: true, baseline: {...run, phase: 'baseline', run_ref: 'r1', exit_code: 1, stderr: 'rule missing'},
    candidate: {...run, phase: 'candidate', run_ref: 'r2', exit_code: 0, stderr: 'OK'}};
  const api = async (url, value) => {
    assert.equal(value, undefined);
    if (url === path) return {job, candidate_id: 'c', comparison_ref: ref, status: report.status};
    assert.equal(url, path + '/comparisons/' + ref);
    return report;
  };
  const load = () => read({api}, {result: local});
  const success = await load();
  assert.equal(success.title, '复测通过 · 已验证指令文本');
  assert.deepEqual(success.runs.map(row => row.log.text), ['rule missing', 'OK']);
  report.candidate.exit_code = 1;
  assert.ok((await load()).error);
  report.status = 'retest_failed';
  assert.equal((await load()).title, '候选复测失败');
  report.snapshot_sha256 = 'other';
  assert.ok((await load()).error);
});

test('requires matching job, snapshot, candidate, run and artifact identities', async () => {
  for (const change of [
    f => { f.view.job = {...job, project_id: 'b'}; },
    f => { f.data.get(task + '/candidates/cand').candidate_sha256 = 'wrong'; },
    f => { f.report.job = {...job, job_id: 'another'}; },
    f => { f.data.get(task + '/runs/r1').phase = 'candidate'; },
    f => { f.data.get(task + '/runs/r1').snapshot_sha256 = 'wrong'; },
    f => { f.data.get(scope + '/artifacts/log0?kind=run_log').ref = 'other'; },
    f => { f.report.candidate_run_refs = []; },
    f => { f.view.status = 'failed'; },
    f => { f.view.reason_code = 'execution_timeout'; },
    f => { f.data.get(task + '/runs/r2').reason_code = 'execution_timeout'; },
    f => { f.data.get(task + '/runs/r2').command = ['another']; },
  ]) {
    const f = fixture(); change(f);
    const value = await read(f); assert.ok(value.error); assert.equal(value.report, undefined);
  }
  let calls = 0;
  const foreign = await read(fixture(), {project: 'b', api: () => calls++});
  assert.equal(calls, 0); assert.equal(foreign.job, null);
});

test('shows verdicts, the actual reason and the scoped version receipt independently', async () => {
  for (const [status, code, title] of [
    ['not_reproduced', 'baseline_passed', '原版本未复现问题'], ['retest_failed', 'candidate_failed', '候选复测失败'],
    ['not_comparable', 'scenario_mismatch', '两次运行不可比'], ['not_comparable', 'execution_timeout', '运行超时'],
    ['not_comparable', 'future_reason', '两次运行不可比']
  ]) {
    const f = fixture();
    f.report.verdict = f.view.status = status; f.report.reason_code = code;
    const value = await read(f); assert.equal(value.title, title); assert.ok(value.reason);
  }
  const f = fixture();
  f.view.version_receipt_ref = 'v1';
  const receipt = {receipt_ref: 'v1', operation: {job}, candidate_id: 'cand', candidate_sha256: result.candidate_sha256,
    entries: [{target_id: 'project-instructions', status: 'applied'}]};
  f.data.set(task + '/receipts/v1', receipt);
  assert.equal((await read(f)).adoption, '已采用');
  receipt.operation.job = {...job, job_id: 'other'};
  assert.ok((await read(f)).error);
});

test('resumes C pages independently of proposal SSE and re-reads the completed job', async () => {
  const f = fixture(), cursors = [], b = [], seen = [];
  let reads = 0;
  const controller = create({read: async () => ({proposal: ++reads === 1 ? {status: 'checking'} : {status: 'ready', result}}),
    updates: async (_p, _f, after) => { b.push(after); return 'id: 19\n\n'; },
    reviewApi: async (path, value) => {
      if (path === task && cursors.length < 3) return {job, status: 'collecting'};
      if (path.includes('/events?')) {
        cursors.push(path.split('=').pop());
        if (cursors.length === 2) throw Error('disconnected');
        const seq = cursors.length; return {events: [{seq, job}], next_after: seq};
      }
      return f.api(path, value);
    }, render: state => seen.push(state), reviewWait: async () => {}});
  await controller.show(job.project_id, 'feedback');
  assert.deepEqual(b, [0]); assert.deepEqual(cursors, ['0', '1', '1']);
  assert.ok(seen.some(s => s.review?.title === '等待复测报告'));
  assert.equal(seen.at(-1).review.report.report_ref, 'report');
});

test('an open C question sends the scoped reply and retries a lost acknowledgement using the same key', async () => {
  const f = fixture(), writes = [], seen = [];
  const proposal = {status: 'ready', result};
  let answered = false;
  const controller = create({read: async () => ({proposal}), render: state => seen.push(state),
    reviewApi: async (path, value) => {
      if (path === task && !answered) return {job, status: 'needs_input', question_id: 'q'};
      if (path.endsWith('/questions/q')) return {question_id: 'q', prompt: '哪项测试？', open: true};
      if (path.endsWith('/reply')) {
        writes.push(value);
        if (writes.length === 1) throw Error('lost reply');
        answered = true; return f.view;
      }
      return f.api(path, value);
    }});
  await controller.show(job.project_id, 'feedback');
  assert.equal(seen.at(-1).review.question.prompt, '哪项测试？');
  for (let i = 0; i < 2; i++) await controller.answerReview(job.project_id, 'feedback', proposal, 'q', 'pytest');
  assert.deepEqual(writes[0], writes[1]); assert.ok(writes[0].idempotency_key);
  assert.equal(seen.at(-1).review.job.job_id, job.job_id);
});

test('switching projects or closing during a report read suppresses the late response', async () => {
  for (const change of ['switch', 'close']) {
    let release, began;
    const reading = new Promise(resolve => { began = resolve; });
    const seen = [], f = fixture();
    const controller = create({read: async project => ({proposal: project === 'b' ? null : {status: 'ready', result}}),
      render: state => seen.push(state), reviewApi: async (path, value, {signal}) => {
        if (path.endsWith('/reports/report')) {
          began(signal); await new Promise(resolve => { release = resolve; });
        }
        return f.api(path, value);
      }});
    const showing = controller.show(job.project_id, 'feedback'), signal = await reading;
    if (change === 'switch') await controller.show('b', 'feedback-b'); else controller.stop();
    const count = seen.length;
    release(); await showing;
    assert.equal(signal.aborted, true); assert.equal(seen.length, count);
  }
});
